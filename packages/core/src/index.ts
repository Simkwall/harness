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
  /** Run a reviewer agent after the implementer (costs a second session per round). */
  reviewEnabled: boolean;
  /** Automatic rounds back to the implementer (failed tests or blocking review) before the human gets it. */
  maxReviewRounds: number;
  /** Run the project's E2E tests after each implementer round. */
  testEnabled: boolean;
  /** Number of Playwright shards. */
  testShards: number;
  /** Shell command that installs dependencies in a fresh worktree; null = npm ci / npm install when node_modules is missing. */
  testInstall: string | null;
  /** Extra arguments for `playwright test`, e.g. a project filter. */
  testArgs: string | null;
  createdAt: string;
}

/** LLM roles. */
export type PipelineRole = 'implementer' | 'reviewer';
/** Pipeline steps: LLM roles plus the test run, which costs no tokens. */
export type TaskStep = PipelineRole | 'tester';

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
  /** Step of the next (or current) run. */
  nextRole: TaskStep;
  /** Automatic rounds (tests or review sent it back) since the last human feedback. */
  reviewRounds: number;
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
  | { kind: 'governor'; state: GovernorState }
  | { kind: 'board'; entry: BoardEntry }
  | { kind: 'workers'; workers: WorkerInfo[] };

// ---- test worker pool: this PC + remote machines (the laptop) ----

export interface WorkerInfo {
  /** Unique per connection. */
  id: string;
  name: string;
  kind: 'local' | 'remote';
  capacity: number;
  /** Shards running right now. */
  active: number;
  address: string | null;
  connectedAt: string;
  lastSeen: string;
  platform?: string;
}

export const WORKER_PROTOCOL = 1;

/** One shard sent to a remote worker. The worker fetches the commit as a git bundle. */
export interface RemoteShardJob {
  jobId: string;
  testRunId: number;
  projectId: number;
  projectName: string;
  /** Branch carried by the bundle, and the commit to test on it. */
  branch: string;
  commitSha: string | null;
  shard: ShardSpec;
  extraArgs: string[];
  basePort: number;
  installCommand: string | null;
  timeoutMs: number;
}

export type ToWorker =
  | { type: 'welcome'; workerId: string; heartbeatMs: number }
  | { type: 'job'; job: RemoteShardJob }
  | { type: 'cancel'; jobId: string }
  | { type: 'ping' };

export type FromWorker =
  | { type: 'hello'; token: string; name: string; capacity: number; protocol: number; platform: string }
  | { type: 'log'; jobId: string; line: string }
  | { type: 'result'; jobId: string; result: ShardResult }
  | { type: 'pong' };

// ---- blackboard: structured handoffs between role sessions instead of copy-paste ----

export type BoardKind = 'handoff' | 'review' | 'feedback' | 'note' | 'test_report';
export type BoardAuthor = TaskStep | 'human' | 'dispatcher';

// ---- tests: shards run by workers (this PC now, the laptop from stage 4) ----

/** 1-based shard index, as in `playwright test --shard=index/total`. */
export interface ShardSpec {
  index: number;
  total: number;
}

export interface TestFailure {
  title: string;
  file: string;
  line?: number;
  error: string;
}

/** Per-test timing, kept for duration-based shard balancing (stage 5). */
export interface TestTiming {
  file: string;
  title: string;
  durationMs: number;
  status: string;
}

export type TestStatus = 'passed' | 'failed' | 'error';

export interface ShardResult {
  shard: ShardSpec;
  worker: string;
  status: TestStatus;
  exitCode: number | null;
  durationMs: number;
  total: number;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  failures: TestFailure[];
  tests: TestTiming[];
  /** Playwright blob report of this shard, merged into one HTML report afterwards. */
  blobFile: string | null;
  error?: string;
}

/** Board payload of a whole test run (all shards merged). */
export interface TestReportPayload {
  status: TestStatus;
  total: number;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  /** Wall-clock time of the run, all shards in parallel. */
  durationMs: number;
  shards: Array<{ index: number; total: number; worker: string; status: TestStatus; durationMs: number; tests: number; error?: string }>;
  failures: TestFailure[];
  reportUrl: string | null;
  commitSha: string | null;
  error?: string;
}

/** Implementer -> reviewer / human. */
export interface HandoffPayload {
  summary: string;
  filesChanged: string[];
  openQuestions: string[];
  nextSteps: string[];
}

export type FindingSeverity = 'blocker' | 'major' | 'minor' | 'nit';

export interface ReviewFinding {
  file: string;
  line?: number;
  severity: FindingSeverity;
  message: string;
}

/** Reviewer -> implementer / human. */
export interface ReviewPayload {
  verdict: 'approve' | 'changes_requested';
  summary: string;
  findings: ReviewFinding[];
}

export interface TextPayload {
  text: string;
}

export interface BoardEntry {
  id: number;
  taskId: number;
  runId: number | null;
  author: BoardAuthor;
  kind: BoardKind;
  payload: HandoffPayload | ReviewPayload | TextPayload | TestReportPayload;
  createdAt: string;
}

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

export function isResultEvent(e: StreamEvent): e is ResultEvent {
  return e.type === 'result';
}

const RATE_LIMIT_PATTERN = /(usage limit|rate limit|limit reached|too many requests|\b429\b)/i;

/** Heuristic until the spike shows the exact shape of a limit message on a Pro plan. */
export function looksRateLimited(text: string | undefined | null): boolean {
  return !!text && RATE_LIMIT_PATTERN.test(text);
}
