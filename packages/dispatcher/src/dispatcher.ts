import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Project, RateLimitInfo, Task } from '@harness/core';
import { describeEvent, runAgent } from './agent-runner.ts';
import type { Bus } from './bus.ts';
import { AGENT_DEFAULTS, MAX_LLM_SLOTS } from './config.ts';
import type { Store } from './db.ts';
import type { Governor } from './governor.ts';
import { HARNESS_ROOT, SLOTS_DIR } from './paths.ts';
import { branchDiff, commitSlot, createSlot, deleteBranch, mergeIntoBase, removeSlot } from './slots.ts';

const TICK_MS = 2_000;
const CONTINUE_PROMPT = 'You were interrupted by a usage limit. Continue the task from where you stopped.';

/**
 * Queue + slot lifecycle.
 *
 *   queued -> running -> awaiting_review -> (approve) merged
 *                    \-> failed            (reject)  rejected
 *                    \-> queued again      (retry with feedback, or after a usage limit)
 *
 * One worktree per task, kept between runs until the task is merged or rejected.
 * At most MAX_LLM_SLOTS claude processes run at once.
 */
export class Dispatcher {
  private readonly running = new Map<number, AbortController>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private readonly rolePrompt: string;
  private readonly store: Store;
  private readonly bus: Bus;
  private readonly governor: Governor;
  private readonly maxSlots: number;

  constructor(store: Store, bus: Bus, governor: Governor, maxSlots = MAX_LLM_SLOTS) {
    this.store = store;
    this.bus = bus;
    this.governor = governor;
    this.maxSlots = maxSlots;
    const rolePath = resolve(HARNESS_ROOT, 'roles', 'implementer.md');
    this.rolePrompt = existsSync(rolePath) ? readFileSync(rolePath, 'utf8') : '';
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

  /** Re-queue with review feedback; the agent resumes its own session so it keeps the context. */
  retry(id: number, feedback: string): Task {
    const task = this.mustGet(id);
    if (!['awaiting_review', 'failed', 'cancelled'].includes(task.status)) {
      throw new Error(`task ${id} is ${task.status}, cannot retry`);
    }
    const text = feedback.trim();
    const pendingPrompt = task.sessionId
      ? text || 'Your previous attempt did not finish. Review the state of the worktree and complete the task.'
      : task.prompt + (text ? `\n\nReviewer feedback:\n${text}` : '');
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

  // ---- scheduling ----

  tick(): void {
    if (this.ticking) return;
    this.ticking = true;
    try {
      while (this.running.size < this.maxSlots) {
        const next = this.store.nextQueued();
        if (!next) break;
        const gate = this.governor.canStart();
        if (!gate.ok) break;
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
    try {
      const slotId = `p${project.id}-t${task.id}`;
      const branch = task.branch ?? `task/${task.id}-${slug(task.title)}`;
      const slot =
        task.worktree && existsSync(task.worktree)
          ? { id: slotId, path: task.worktree, branch, repoPath: project.repoPath }
          : createSlot({ repoPath: project.repoPath, slotsDir: SLOTS_DIR, slotId, branch, base: project.baseBranch });
      task = this.set(task.id, { branch, worktree: slot.path });

      const prompt = task.pendingPrompt ?? task.prompt;
      const runId = this.store.startRun({ taskId, slotId, branch, worktree: slot.path, prompt });

      const summary = await runAgent({
        ...AGENT_DEFAULTS,
        runId,
        cwd: slot.path,
        prompt,
        resumeSessionId: task.sessionId ?? undefined,
        appendSystemPrompt: this.rolePrompt || undefined,
        signal: ac.signal,
        onEvent: (e) => {
          this.store.addEvent(runId, e);
          if (e.type === 'rate_limit_event' && e.rate_limit_info) {
            this.governor.recordLimits(e.rate_limit_info as RateLimitInfo);
          }
          this.bus.emit({ kind: 'run_event', taskId, runId, line: describeEvent(e) });
        },
      });
      this.store.finishRun(summary);
      const sessionId = summary.sessionId ?? task.sessionId;
      const attempts = task.attempts + 1;

      switch (summary.status) {
        case 'succeeded': {
          const sha = commitSlot(slot, `task #${task.id}: ${task.title} (run ${runId})`);
          this.store.setCommit(runId, sha);
          this.set(task.id, {
            status: 'awaiting_review',
            sessionId,
            pendingPrompt: null,
            commitSha: sha ?? task.commitSha,
            attempts,
          });
          break;
        }
        case 'rate_limited':
          this.governor.onRateLimited(summary.rateLimit);
          this.set(task.id, {
            status: 'queued',
            sessionId,
            pendingPrompt: sessionId && sessionId !== task.sessionId ? CONTINUE_PROMPT : prompt,
            error: summary.error,
            attempts,
          });
          break;
        case 'cancelled':
          this.set(task.id, { status: 'cancelled', sessionId, error: 'cancelled by user', attempts });
          break;
        default:
          this.set(task.id, { status: 'failed', sessionId, error: summary.error, attempts });
      }
    } catch (err) {
      this.set(task.id, { status: 'failed', error: (err as Error).message });
    }
  }

  // ---- helpers ----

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

function slug(s: string): string {
  const out = s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return out || 'task';
}
