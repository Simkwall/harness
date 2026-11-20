// Shared types for every harness package (dispatcher, worker, blackboard, web).
// Keep this package dependency-free: it is imported everywhere.

export type RunStatus = 'running' | 'succeeded' | 'failed' | 'rate_limited' | 'cancelled';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'awaiting_review'
  | 'failed'
  | 'cancelled'
  | 'merged'
  | 'rejected';

/** A repository the harness works on. Tasks get worktrees cut from `baseBranch`. */
export interface Project {
  id: number;
  name: string;
  repoPath: string;
  baseBranch: string;
  createdAt: string;
}

export interface Task {
  id: number;
  projectId: number;
  title: string;
  prompt: string;
  status: TaskStatus;
  branch: string | null;
  worktree: string | null;
  /** Claude session to resume on the next run (retry with feedback, continue after a limit). */
  sessionId: string | null;
  /** What the next run sends to the agent: the task prompt first, then review feedback. */
  pendingPrompt: string | null;
  commitSha: string | null;
  error: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

export interface GovernorState {
  paused: boolean;
  /** True when a human paused the queue; only a human resumes it. */
  manual: boolean;
  reason: string | null;
  /** Unix ms when an automatic pause ends. */
  until: number | null;
  limits: RateLimitInfo | null;
  limitsAt: string | null;
}

/** Messages pushed to the web UI over SSE. */
export type BusMessage =
  | { kind: 'task'; task: Task }
  | { kind: 'run_event'; taskId: number; runId: number; line: string }
  | { kind: 'governor'; state: GovernorState };

export type AgentRole = 'planner' | 'implementer' | 'tester' | 'reviewer';

/** A git worktree checked out for one task. */
export interface Slot {
  id: string;
  /** Absolute path of the worktree. */
  path: string;
  /** Branch created for the task, e.g. task/spike-20261120-1530. */
  branch: string;
  /** Repository the worktree belongs to. */
  repoPath: string;
}

/** One line of `claude -p --output-format stream-json`. Only the fields we rely on are typed. */
export interface StreamEvent {
  type: string;
  subtype?: string;
  session_id?: string;
  [key: string]: unknown;
}

/** Final `result` event emitted by `claude -p --output-format stream-json`. */
export interface ResultEvent extends StreamEvent {
  type: 'result';
  is_error?: boolean;
  result?: string;
  num_turns?: number;
  duration_ms?: number;
  total_cost_usd?: number;
  usage?: Record<string, unknown>;
}

/** Window usage the CLI reports in `rate_limit_event` (shape observed on a Pro plan, CLI 2.1.x). */
export interface LimitWindow {
  utilization: number;
  /** Unix seconds. */
  resetsAt: number;
  status: string;
}

export interface RateLimitInfo {
  status: string;
  resetsAt?: number;
  rateLimitType?: string;
  unifiedWindows?: Record<string, LimitWindow>;
  [key: string]: unknown;
}

export interface AgentRunSummary {
  runId: number;
  status: RunStatus;
  sessionId: string | null;
  numTurns: number | null;
  durationMs: number | null;
  /** Notional API-equivalent cost reported by the CLI; on a subscription nothing is billed. */
  costUsd: number | null;
  resultText: string | null;
  error: string | null;
  /** Latest limit snapshot seen during the run; feeds the budget governor. */
  rateLimit: RateLimitInfo | null;
}

/**
 * Structured handoff between role sessions (stage 2: blackboard).
 * Replaces copy-pasting between Claude windows.
 */
export interface Handoff {
  taskId: string;
  from: AgentRole;
  to: AgentRole;
  summary: string;
  filesChanged: string[];
  openQuestions: string[];
  nextSteps: string[];
  commit?: string;
}

export function isResultEvent(e: StreamEvent): e is ResultEvent {
  return e.type === 'result';
}

const RATE_LIMIT_PATTERN = /(usage limit|rate limit|limit reached|too many requests|\b429\b)/i;

/** Heuristic until the spike shows the exact shape of a limit message on a Pro plan. */
export function looksRateLimited(text: string | undefined | null): boolean {
  return !!text && RATE_LIMIT_PATTERN.test(text);
}
