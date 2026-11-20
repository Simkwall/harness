import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  BoardEntry,
  HandoffPayload,
  PipelineRole,
  Project,
  RateLimitInfo,
  ReviewPayload,
  Task,
} from '@harness/core';
import { parseHandoff, parseReview } from '@harness/blackboard';
import { describeEvent, runAgent } from './agent-runner.ts';
import type { Bus } from './bus.ts';
import { AGENT_DEFAULTS, MAX_LLM_SLOTS, ROLE_SETTINGS } from './config.ts';
import type { Store } from './db.ts';
import type { Governor } from './governor.ts';
import { HARNESS_ROOT, MCP_DIR, SLOTS_DIR } from './paths.ts';
import { decideAfterReview, humanFeedbackPrompt, reviewerPrompt } from './pipeline.ts';
import { branchDiff, commitSlot, createSlot, deleteBranch, mergeIntoBase, removeSlot } from './slots.ts';

const TICK_MS = 2_000;
const CONTINUE_PROMPT = 'You were interrupted by a usage limit. Continue the task from where you stopped.';
const BLACKBOARD_SERVER = resolve(HARNESS_ROOT, 'packages', 'blackboard', 'src', 'server.ts');

/** What a run token grants: the agent's own task, as its own role. */
export interface RunGrant {
  taskId: number;
  runId: number;
  role: PipelineRole;
}

/**
 * Queue + slot lifecycle + role pipeline.
 *
 *   queued(implementer) -> running -> queued(reviewer) -> running -> awaiting_review -> merged
 *          ^                                                  |                    \-> rejected
 *          +-------- changes_requested (blocker/major) -------+
 *
 * Without review enabled the implementer goes straight to awaiting_review.
 * One worktree per task, kept between runs until merge or reject.
 * At most MAX_LLM_SLOTS claude processes run at once.
 */
export class Dispatcher {
  private readonly running = new Map<number, AbortController>();
  private readonly grants = new Map<string, RunGrant>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private readonly store: Store;
  private readonly bus: Bus;
  private readonly governor: Governor;
  private readonly apiUrl: string;
  private readonly maxSlots: number;

  constructor(opts: { store: Store; bus: Bus; governor: Governor; apiUrl: string; maxSlots?: number }) {
    this.store = opts.store;
    this.bus = opts.bus;
    this.governor = opts.governor;
    this.apiUrl = opts.apiUrl;
    this.maxSlots = opts.maxSlots ?? MAX_LLM_SLOTS;
  }

  start(): void {
    const recovered = this.store.recoverRunning();
    if (recovered) console.log(`[dispatcher] ${recovered} interrupted task(s) re-queued`);
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    for (const ac of this.running.values()) ac.abort();
  }

  runningCount(): number {
    return this.running.size;
  }

  // ---- commands from the UI ----

  createTask(projectId: number, title: string, prompt: string): Task {
    if (!this.store.getProject(projectId)) throw new Error(`project ${projectId} not found`);
    if (!title.trim() || !prompt.trim()) throw new Error('title and prompt are required');
    const task = this.store.createTask(projectId, title.trim(), prompt.trim());
    this.publish(task);
    this.tick();
    return task;
  }

  /** Human gate: merge the task branch into the project's base branch. */
  approve(id: number): Task {
    const task = this.mustGet(id);
    if (task.status !== 'awaiting_review') throw new Error(`task ${id} is ${task.status}, not awaiting review`);
    const project = this.mustProject(task.projectId);
    const sha = mergeIntoBase(project.repoPath, project.baseBranch, task.branch!, `Merge task #${id}: ${task.title}`);
    this.dropSlot(task, project, false);
    return this.set(id, { status: 'merged', commitSha: sha, worktree: null, error: null });
  }

  reject(id: number): Task {
    const task = this.mustGet(id);
    if (task.status === 'running') throw new Error('cancel the running task first');
    if (task.status === 'merged') throw new Error('task is already merged');
    this.dropSlot(task, this.mustProject(task.projectId), true);
    return this.set(id, { status: 'rejected', worktree: null });
  }

  /**
   * Re-queue. With feedback: back to the implementer, who resumes its own session and gets the
   * feedback (also posted to the board). Without feedback: repeat the step that failed.
   */
  retry(id: number, feedback: string): Task {
    const task = this.mustGet(id);
    if (!['awaiting_review', 'failed', 'cancelled'].includes(task.status)) {
      throw new Error(`task ${id} is ${task.status}, cannot retry`);
    }
    const text = feedback.trim();
    if (text) {
      this.postBoard({ taskId: id, runId: null, author: 'human', kind: 'feedback', payload: { text } });
      const pendingPrompt = task.sessionId
        ? humanFeedbackPrompt(text)
        : `${task.prompt}\n\nHuman feedback:\n${text}`;
      const updated = this.set(id, { status: 'queued', nextRole: 'implementer', reviewRounds: 0, pendingPrompt, error: null });
      this.tick();
      return updated;
    }
    if (task.status === 'awaiting_review') throw new Error('write feedback to send the task back');
    const pendingPrompt =
      task.nextRole === 'implementer' && task.sessionId
        ? 'Your previous attempt did not finish. Review the state of the worktree, complete the task and call submit_handoff.'
        : task.pendingPrompt;
    const updated = this.set(id, { status: 'queued', pendingPrompt, error: null });
    this.tick();
    return updated;
  }

  cancel(id: number): Task {
    const task = this.mustGet(id);
    const ac = this.running.get(id);
    if (ac) {
      ac.abort();
      return task; // execute() records the cancellation when the process exits
    }
    if (task.status !== 'queued') throw new Error(`task ${id} is ${task.status}, nothing to cancel`);
    return this.set(id, { status: 'cancelled' });
  }

  diff(id: number): string {
    const task = this.mustGet(id);
    if (!task.branch) return '';
    const project = this.mustProject(task.projectId);
    return branchDiff(project.repoPath, project.baseBranch, task.branch);
  }

  // ---- agent-facing board API (called by the blackboard MCP server with a run token) ----

  grantFor(token: string | undefined): RunGrant {
    const g = token ? this.grants.get(token) : undefined;
    if (!g) throw new Error('unknown or expired run token');
    return g;
  }

  boardView(grant: RunGrant) {
    const task = this.mustGet(grant.taskId);
    const project = this.mustProject(task.projectId);
    return {
      task: { id: task.id, title: task.title, prompt: task.prompt, branch: task.branch, baseBranch: project.baseBranch },
      role: grant.role,
      entries: this.store.boardForTask(task.id),
    };
  }

  agentPost(grant: RunGrant, kind: unknown, payload: unknown): BoardEntry {
    const raw = (payload ?? {}) as Record<string, unknown>;
    if (kind === 'handoff' && grant.role === 'implementer') {
      return this.postBoard({ taskId: grant.taskId, runId: grant.runId, author: 'implementer', kind, payload: parseHandoff(raw) });
    }
    if (kind === 'review' && grant.role === 'reviewer') {
      return this.postBoard({ taskId: grant.taskId, runId: grant.runId, author: 'reviewer', kind, payload: parseReview(raw) });
    }
    throw new Error(`${grant.role} cannot post '${String(kind)}'`);
  }

  // ---- scheduling ----

  tick(): void {
    if (this.ticking) return;
    this.ticking = true;
    try {
      while (this.running.size < this.maxSlots) {
        const next = this.store.nextQueued();
        if (!next) break;
        if (!this.governor.canStart().ok) break;
        this.launch(next);
      }
    } finally {
      this.ticking = false;
    }
  }

  private launch(task: Task): void {
    const ac = new AbortController();
    this.running.set(task.id, ac);
    this.set(task.id, { status: 'running', error: null });
    void this.execute(task.id, ac).finally(() => {
      this.running.delete(task.id);
      this.tick();
    });
  }

  private async execute(taskId: number, ac: AbortController): Promise<void> {
    let task = this.mustGet(taskId);
    const project = this.mustProject(task.projectId);
    const role = task.nextRole;
    let token: string | null = null;
    let mcpConfigPath: string | null = null;
    try {
      const slotId = `p${project.id}-t${task.id}`;
      const branch = task.branch ?? `task/${task.id}-${slug(task.title)}`;
      const slot =
        task.worktree && existsSync(task.worktree)
          ? { id: slotId, path: task.worktree, branch, repoPath: project.repoPath }
          : createSlot({ repoPath: project.repoPath, slotsDir: SLOTS_DIR, slotId, branch, base: project.baseBranch });
      task = this.set(task.id, { branch, worktree: slot.path });

      const prompt =
        role === 'reviewer'
          ? reviewerPrompt(task, project, this.latestHandoff(task.id), branchDiff(project.repoPath, project.baseBranch, branch))
          : (task.pendingPrompt ?? task.prompt);
      const runId = this.store.startRun({ taskId, slotId, branch, worktree: slot.path, prompt, role });

      token = randomUUID();
      this.grants.set(token, { taskId, runId, role });
      mcpConfigPath = this.writeMcpConfig(runId, token, role);

      const settings = ROLE_SETTINGS[role];
      const summary = await runAgent({
        ...AGENT_DEFAULTS,
        ...settings,
        runId,
        cwd: slot.path,
        prompt,
        // The implementer keeps one session across rounds; the reviewer starts fresh each round.
        resumeSessionId: role === 'implementer' ? (task.sessionId ?? undefined) : undefined,
        appendSystemPrompt: rolePrompt(role),
        mcpConfigPath,
        strictMcpConfig: true,
        signal: ac.signal,
        onEvent: (e) => {
          this.store.addEvent(runId, e);
          if (e.type === 'rate_limit_event' && e.rate_limit_info) {
            this.governor.recordLimits(e.rate_limit_info as RateLimitInfo);
          }
          this.bus.emit({ kind: 'run_event', taskId, runId, line: `[${role}] ${describeEvent(e)}` });
        },
      });
      this.store.finishRun(summary);
      const attempts = task.attempts + 1;
      const implementerSession = role === 'implementer' ? (summary.sessionId ?? task.sessionId) : task.sessionId;

      switch (summary.status) {
        case 'succeeded':
          if (role === 'implementer') this.afterImplementer(task, project, runId, summary.resultText, implementerSession, attempts, slot);
          else this.afterReviewer(task, project, runId, attempts);
          break;
        case 'rate_limited':
          this.governor.onRateLimited(summary.rateLimit);
          this.set(task.id, {
            status: 'queued',
            sessionId: implementerSession,
            pendingPrompt:
              role === 'implementer' && summary.sessionId && summary.sessionId !== task.sessionId
                ? CONTINUE_PROMPT
                : task.pendingPrompt,
            error: summary.error,
            attempts,
          });
          break;
        case 'cancelled':
          this.set(task.id, { status: 'cancelled', sessionId: implementerSession, error: 'cancelled by user', attempts });
          break;
        default:
          this.set(task.id, { status: 'failed', sessionId: implementerSession, error: summary.error, attempts });
      }
    } catch (err) {
      this.set(task.id, { status: 'failed', error: (err as Error).message });
    } finally {
      if (token) this.grants.delete(token);
      if (mcpConfigPath) rmSync(mcpConfigPath, { force: true });
    }
  }

  private afterImplementer(
    task: Task,
    project: Project,
    runId: number,
    resultText: string | null,
    sessionId: string | null,
    attempts: number,
    slot: { id: string; path: string; branch: string; repoPath: string },
  ): void {
    const sha = commitSlot(slot, `task #${task.id}: ${task.title} (run ${runId})`);
    this.store.setCommit(runId, sha);
    if (!this.store.boardEntryForRun(runId, 'handoff')) {
      this.postBoard({
        taskId: task.id,
        runId,
        author: 'dispatcher',
        kind: 'note',
        payload: { text: `Implementer finished without submit_handoff. Final message: ${resultText ?? '(none)'}` },
      });
    }
    const review = project.reviewEnabled && project.maxReviewRounds > 0;
    this.set(task.id, {
      status: review ? 'queued' : 'awaiting_review',
      nextRole: review ? 'reviewer' : 'implementer',
      sessionId,
      pendingPrompt: null,
      commitSha: sha ?? task.commitSha,
      attempts,
    });
  }

  private afterReviewer(task: Task, project: Project, runId: number, attempts: number): void {
    const review = (this.store.boardEntryForRun(runId, 'review')?.payload as ReviewPayload | undefined) ?? null;
    const rounds = task.reviewRounds + 1;
    const decision = decideAfterReview(review, rounds, project.maxReviewRounds);
    if (decision.next === 'implementer') {
      this.set(task.id, {
        status: 'queued',
        nextRole: 'implementer',
        pendingPrompt: decision.feedback,
        reviewRounds: rounds,
        attempts,
      });
      return;
    }
    if (decision.note) {
      this.postBoard({ taskId: task.id, runId, author: 'dispatcher', kind: 'note', payload: { text: decision.note } });
    }
    this.set(task.id, { status: 'awaiting_review', nextRole: 'implementer', reviewRounds: rounds, attempts });
  }

  // ---- helpers ----

  private latestHandoff(taskId: number): HandoffPayload | null {
    const handoffs = this.store.boardForTask(taskId).filter((e) => e.kind === 'handoff');
    return (handoffs.at(-1)?.payload as HandoffPayload | undefined) ?? null;
  }

  /** Per-run MCP config: only the blackboard server, bound to this run by its token. */
  private writeMcpConfig(runId: number, token: string, role: PipelineRole): string {
    mkdirSync(MCP_DIR, { recursive: true });
    const path = resolve(MCP_DIR, `run-${runId}.json`);
    const config = {
      mcpServers: {
        blackboard: {
          type: 'stdio',
          command: process.execPath,
          args: [BLACKBOARD_SERVER],
          env: { HARNESS_API: this.apiUrl, HARNESS_TOKEN: token, HARNESS_ROLE: role },
        },
      },
    };
    writeFileSync(path, JSON.stringify(config, null, 2));
    return path;
  }

  private postBoard(e: Omit<BoardEntry, 'id' | 'createdAt'>): BoardEntry {
    const entry = this.store.addBoardEntry(e);
    this.bus.emit({ kind: 'board', entry });
    return entry;
  }

  private dropSlot(task: Task, project: Project, forceDeleteBranch: boolean): void {
    if (task.worktree) removeSlot({ id: '', path: task.worktree, branch: task.branch ?? '', repoPath: project.repoPath });
    if (task.branch) deleteBranch(project.repoPath, task.branch, forceDeleteBranch);
  }

  private set(id: number, patch: Parameters<Store['updateTask']>[1]): Task {
    const task = this.store.updateTask(id, patch);
    this.publish(task);
    return task;
  }

  private publish(task: Task): void {
    this.bus.emit({ kind: 'task', task });
  }

  private mustGet(id: number): Task {
    const t = this.store.getTask(id);
    if (!t) throw new Error(`task ${id} not found`);
    return t;
  }

  private mustProject(id: number): Project {
    const p = this.store.getProject(id);
    if (!p) throw new Error(`project ${id} not found`);
    return p;
  }
}

const rolePrompts = new Map<PipelineRole, string>();
function rolePrompt(role: PipelineRole): string | undefined {
  if (!rolePrompts.has(role)) {
    const path = resolve(HARNESS_ROOT, 'roles', `${role}.md`);
    rolePrompts.set(role, existsSync(path) ? readFileSync(path, 'utf8') : '');
  }
  return rolePrompts.get(role) || undefined;
}

function slug(s: string): string {
  const out = s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return out || 'task';
}
