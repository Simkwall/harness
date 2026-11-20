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
  Slot,
  Task,
  TestReportPayload,
} from '@harness/core';
import { parseHandoff, parseReview } from '@harness/blackboard';
import { describeEvent, runAgent } from './agent-runner.ts';
import type { Bus } from './bus.ts';
import { AGENT_DEFAULTS, LOCAL_TEST_CAPACITY, MAX_LLM_SLOTS, MAX_TEST_RUNS, ROLE_SETTINGS } from './config.ts';
import type { Store } from './db.ts';
import type { Governor } from './governor.ts';
import { HARNESS_ROOT, MCP_DIR, SLOTS_DIR } from './paths.ts';
import {
  decideAfterReview,
  decideAfterTests,
  humanFeedbackPrompt,
  reviewerPrompt,
  stepAfterImplementer,
  type Decision,
} from './pipeline.ts';
import { branchDiff, commitSlot, createSlot, deleteBranch, mergeIntoBase, removeSlot } from './slots.ts';
import { LocalWorker, TestCoordinator, WorkerPool } from './test-coordinator.ts';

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
  /** LLM runs (implementer / reviewer), limited by MAX_LLM_SLOTS and the governor. */
  private readonly running = new Map<number, AbortController>();
  /** Test runs, limited by MAX_TEST_RUNS; they cost no tokens. */
  private readonly testing = new Map<number, AbortController>();
  private readonly grants = new Map<string, RunGrant>();
  private readonly tests: TestCoordinator;
  readonly pool: WorkerPool;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private readonly store: Store;
  private readonly bus: Bus;
  private readonly governor: Governor;
  private readonly apiUrl: string;
  private readonly maxSlots: number;

  constructor(opts: {
    store: Store;
    bus: Bus;
    governor: Governor;
    apiUrl: string;
    maxSlots?: number;
    /** Test machines; defaults to this PC only. */
    pool?: WorkerPool;
  }) {
    this.store = opts.store;
    this.bus = opts.bus;
    this.governor = opts.governor;
    this.apiUrl = opts.apiUrl;
    this.maxSlots = opts.maxSlots ?? MAX_LLM_SLOTS;
    this.pool = opts.pool ?? new WorkerPool([new LocalWorker(LOCAL_TEST_CAPACITY)]);
    this.tests = new TestCoordinator(this.pool);
  }

  start(): void {
    const recovered = this.store.recoverRunning();
    this.store.recoverTestRuns();
    if (recovered) console.log(`[dispatcher] ${recovered} interrupted task(s) re-queued`);
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    for (const ac of [...this.running.values(), ...this.testing.values()]) ac.abort();
  }

  runningCount(): number {
    return this.running.size + this.testing.size;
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
    const ac = this.running.get(id) ?? this.testing.get(id);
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
        const next = this.store.nextQueued(['implementer', 'reviewer']);
        if (!next) break;
        if (!this.governor.canStart().ok) break;
        this.launch(next, this.running, (ac) => this.execute(next.id, ac));
      }
      while (this.testing.size < MAX_TEST_RUNS) {
        const next = this.store.nextQueued(['tester']);
        if (!next) break;
        this.launch(next, this.testing, (ac) => this.executeTests(next.id, ac));
      }
    } finally {
      this.ticking = false;
    }
  }

  private launch(task: Task, pool: Map<number, AbortController>, run: (ac: AbortController) => Promise<void>): void {
    const ac = new AbortController();
    pool.set(task.id, ac);
    this.set(task.id, { status: 'running', error: null });
    void run(ac).finally(() => {
      pool.delete(task.id);
      this.tick();
    });
  }

  /** Worktree of the task, created on the first run and re-attached if it was removed. */
  private ensureSlot(task: Task, project: Project): Slot {
    const slotId = `p${project.id}-t${task.id}`;
    const branch = task.branch ?? `task/${task.id}-${slug(task.title)}`;
    return task.worktree && existsSync(task.worktree)
      ? { id: slotId, path: task.worktree, branch, repoPath: project.repoPath }
      : createSlot({ repoPath: project.repoPath, slotsDir: SLOTS_DIR, slotId, branch, base: project.baseBranch });
  }

  private async execute(taskId: number, ac: AbortController): Promise<void> {
    let task = this.mustGet(taskId);
    const project = this.mustProject(task.projectId);
    const role = task.nextRole as PipelineRole;
    let token: string | null = null;
    let mcpConfigPath: string | null = null;
    try {
      const slot = this.ensureSlot(task, project);
      const { id: slotId, branch } = slot;
      task = this.set(task.id, { branch, worktree: slot.path });

      const prompt =
        role === 'reviewer'
          ? reviewerPrompt(
              task,
              project,
              this.latestPayload<HandoffPayload>(task.id, 'handoff'),
              branchDiff(project.repoPath, project.baseBranch, branch),
              project.testEnabled ? this.latestPayload<TestReportPayload>(task.id, 'test_report') : null,
            )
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
    slot: Slot,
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
    // On an automatic return (failed tests / blocking review) a round without changes means the
    // implementer is stuck or disagrees: rerunning tests and review would only burn time and tokens.
    if (!sha && task.reviewRounds > 0) {
      this.postBoard({
        taskId: task.id,
        runId,
        author: 'dispatcher',
        kind: 'note',
        payload: { text: 'Implementer made no changes in this round; tests and review were skipped. See its handoff.' },
      });
      this.set(task.id, { status: 'awaiting_review', nextRole: 'implementer', sessionId, pendingPrompt: null, attempts });
      return;
    }
    const step = stepAfterImplementer(project);
    this.set(task.id, {
      status: step === 'human' ? 'awaiting_review' : 'queued',
      nextRole: step === 'human' ? 'implementer' : step,
      sessionId,
      pendingPrompt: null,
      commitSha: sha ?? task.commitSha,
      attempts,
    });
  }

  private afterReviewer(task: Task, project: Project, runId: number, attempts: number): void {
    const review = (this.store.boardEntryForRun(runId, 'review')?.payload as ReviewPayload | undefined) ?? null;
    this.apply(task, runId, decideAfterReview(review, task.reviewRounds, project.maxReviewRounds), { attempts });
  }

  /** Moves the task according to a pipeline decision; a return to the implementer spends one automatic round. */
  private apply(task: Task, runId: number | null, d: Decision, extra: Parameters<Store['updateTask']>[1] = {}): void {
    if (d.next === 'implementer') {
      this.set(task.id, {
        ...extra,
        status: 'queued',
        nextRole: 'implementer',
        pendingPrompt: d.feedback,
        reviewRounds: task.reviewRounds + 1,
      });
      return;
    }
    if (d.next === 'reviewer') {
      this.set(task.id, { ...extra, status: 'queued', nextRole: 'reviewer' });
      return;
    }
    if (d.note) this.postBoard({ taskId: task.id, runId, author: 'dispatcher', kind: 'note', payload: { text: d.note } });
    this.set(task.id, { ...extra, status: 'awaiting_review', nextRole: 'implementer' });
  }

  // ---- tester step: E2E shards, no tokens ----

  private async executeTests(taskId: number, ac: AbortController): Promise<void> {
    let task = this.mustGet(taskId);
    const project = this.mustProject(task.projectId);
    const log = (line: string) => this.bus.emit({ kind: 'run_event', taskId, runId: 0, line: `[tester] ${line}` });
    try {
      const slot = this.ensureSlot(task, project);
      task = this.set(task.id, { branch: slot.branch, worktree: slot.path });
      const testRunId = this.store.startTestRun(task.id, task.commitSha, project.testShards);
      log(`test run ${testRunId}: ${project.testShards} shard(s) on commit ${task.commitSha?.slice(0, 10) ?? '?'}`);

      const { report, results } = await this.tests.run({
        testRunId,
        projectId: project.id,
        projectName: project.name,
        branch: slot.branch,
        cwd: slot.path,
        shards: project.testShards,
        extraArgs: project.testArgs ? project.testArgs.split(/\s+/).filter(Boolean) : [],
        installCommand: project.testInstall,
        commitSha: task.commitSha,
        signal: ac.signal,
        onLine: log,
      });
      this.store.finishTestRun(testRunId, report, results);
      log(`${report.status}: ${report.passed}/${report.total} passed in ${(report.durationMs / 1000).toFixed(1)}s`);

      if (ac.signal.aborted) {
        this.set(task.id, { status: 'cancelled', error: 'cancelled by user' });
        return;
      }
      this.postBoard({ taskId, runId: null, author: 'tester', kind: 'test_report', payload: report });

      const d = decideAfterTests(report, project, task.reviewRounds, project.maxReviewRounds);
      if (d.next === 'error') {
        this.set(task.id, { status: 'failed', error: d.error }); // nextRole stays 'tester': retry reruns the tests
        return;
      }
      this.apply(task, null, d);
    } catch (err) {
      this.set(task.id, { status: 'failed', error: (err as Error).message });
    }
  }

  // ---- helpers ----

  private latestPayload<T>(taskId: number, kind: BoardEntry['kind']): T | null {
    const entries = this.store.boardForTask(taskId).filter((e) => e.kind === kind);
    return (entries.at(-1)?.payload as T | undefined) ?? null;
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
