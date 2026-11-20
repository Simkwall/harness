import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type {
  AgentRunSummary,
  BoardEntry,
  Project,
  ShardResult,
  StreamEvent,
  Task,
  TestReportPayload,
} from '@harness/core';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL UNIQUE,
  repo_path    TEXT NOT NULL,
  base_branch  TEXT NOT NULL DEFAULT 'main',
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS tasks (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id      INTEGER NOT NULL REFERENCES projects(id),
  title           TEXT NOT NULL,
  prompt          TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'queued',
  branch          TEXT,
  worktree        TEXT,
  session_id      TEXT,
  pending_prompt  TEXT,
  commit_sha      TEXT,
  error           TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status, id);
CREATE TABLE IF NOT EXISTS runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      INTEGER REFERENCES tasks(id),
  slot_id      TEXT NOT NULL,
  branch       TEXT NOT NULL,
  worktree     TEXT NOT NULL,
  role         TEXT NOT NULL DEFAULT 'implementer',
  prompt       TEXT NOT NULL,
  status       TEXT NOT NULL,
  session_id   TEXT,
  num_turns    INTEGER,
  duration_ms  INTEGER,
  cost_usd     REAL,
  result_text  TEXT,
  error        TEXT,
  commit_sha   TEXT,
  started_at   TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at  TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id   INTEGER NOT NULL REFERENCES runs(id),
  ts       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  type     TEXT NOT NULL,
  subtype  TEXT,
  raw      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_run ON events(run_id);
CREATE TABLE IF NOT EXISTS board (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     INTEGER NOT NULL REFERENCES tasks(id),
  run_id      INTEGER REFERENCES runs(id),
  author      TEXT NOT NULL,
  kind        TEXT NOT NULL,
  payload     TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS board_task ON board(task_id, id);
CREATE TABLE IF NOT EXISTS test_runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      INTEGER NOT NULL REFERENCES tasks(id),
  commit_sha   TEXT,
  status       TEXT NOT NULL DEFAULT 'running',
  shards       INTEGER NOT NULL,
  report       TEXT,
  started_at   TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at  TEXT
);
-- Per-test durations, kept for duration-based shard balancing (stage 5).
CREATE TABLE IF NOT EXISTS test_timings (
  test_run_id  INTEGER NOT NULL REFERENCES test_runs(id),
  file         TEXT NOT NULL,
  title        TEXT NOT NULL,
  duration_ms  INTEGER NOT NULL,
  status       TEXT NOT NULL,
  worker       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

type Row = Record<string, SQLInputValue>;

const TASK_COLUMNS: Record<string, string> = {
  title: 'title',
  prompt: 'prompt',
  status: 'status',
  branch: 'branch',
  worktree: 'worktree',
  sessionId: 'session_id',
  pendingPrompt: 'pending_prompt',
  commitSha: 'commit_sha',
  error: 'error',
  attempts: 'attempts',
  nextRole: 'next_role',
  reviewRounds: 'review_rounds',
};

function toProject(r: Row): Project {
  return {
    id: Number(r.id),
    name: String(r.name),
    repoPath: String(r.repo_path),
    baseBranch: String(r.base_branch),
    reviewEnabled: Number(r.review_enabled) === 1,
    maxReviewRounds: Number(r.max_review_rounds),
    testEnabled: Number(r.test_enabled) === 1,
    testShards: Number(r.test_shards),
    testInstall: str(r.test_install),
    testArgs: str(r.test_args),
    createdAt: String(r.created_at),
  };
}

function toBoardEntry(r: Row): BoardEntry {
  return {
    id: Number(r.id),
    taskId: Number(r.task_id),
    runId: r.run_id === null ? null : Number(r.run_id),
    author: String(r.author) as BoardEntry['author'],
    kind: String(r.kind) as BoardEntry['kind'],
    payload: JSON.parse(String(r.payload)) as BoardEntry['payload'],
    createdAt: String(r.created_at),
  };
}

function str(v: SQLInputValue | undefined): string | null {
  return v === null || v === undefined ? null : String(v);
}

function toTask(r: Row): Task {
  return {
    id: Number(r.id),
    projectId: Number(r.project_id),
    title: String(r.title),
    prompt: String(r.prompt),
    status: String(r.status) as Task['status'],
    branch: str(r.branch),
    worktree: str(r.worktree),
    sessionId: str(r.session_id),
    pendingPrompt: str(r.pending_prompt),
    commitSha: str(r.commit_sha),
    error: str(r.error),
    attempts: Number(r.attempts),
    nextRole: (str(r.next_role) ?? 'implementer') as Task['nextRole'],
    reviewRounds: Number(r.review_rounds ?? 0),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export interface RunRow {
  id: number;
  role: string;
  status: string;
  sessionId: string | null;
  numTurns: number | null;
  durationMs: number | null;
  resultText: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  /** Adds columns that state.db files from earlier stages lack. */
  private migrate(): void {
    this.addColumn('runs', 'task_id', 'INTEGER REFERENCES tasks(id)');
    this.addColumn('projects', 'review_enabled', 'INTEGER NOT NULL DEFAULT 1');
    this.addColumn('projects', 'max_review_rounds', 'INTEGER NOT NULL DEFAULT 2');
    this.addColumn('tasks', 'next_role', `TEXT NOT NULL DEFAULT 'implementer'`);
    this.addColumn('tasks', 'review_rounds', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('projects', 'test_enabled', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('projects', 'test_shards', 'INTEGER NOT NULL DEFAULT 2');
    this.addColumn('projects', 'test_install', 'TEXT');
    this.addColumn('projects', 'test_args', 'TEXT');
  }

  private addColumn(table: string, column: string, ddl: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
    if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }

  // ---- projects ----

  ensureProject(name: string, repoPath: string, baseBranch: string): Project {
    this.db
      .prepare(`INSERT INTO projects (name, repo_path, base_branch) VALUES (?, ?, ?) ON CONFLICT(name) DO NOTHING`)
      .run(name, repoPath, baseBranch);
    return toProject(this.db.prepare(`SELECT * FROM projects WHERE name = ?`).get(name) as Row);
  }

  updateProject(
    id: number,
    patch: Partial<Pick<Project, 'reviewEnabled' | 'maxReviewRounds' | 'testEnabled' | 'testShards' | 'testInstall' | 'testArgs'>>,
  ): Project {
    const set = (col: string, v: SQLInputValue) => this.db.prepare(`UPDATE projects SET ${col} = ? WHERE id = ?`).run(v, id);
    const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.trunc(n) || lo));
    if (patch.reviewEnabled !== undefined) set('review_enabled', patch.reviewEnabled ? 1 : 0);
    if (patch.maxReviewRounds !== undefined) set('max_review_rounds', clamp(patch.maxReviewRounds, 0, 5));
    if (patch.testEnabled !== undefined) set('test_enabled', patch.testEnabled ? 1 : 0);
    if (patch.testShards !== undefined) set('test_shards', clamp(patch.testShards, 1, 16));
    if (patch.testInstall !== undefined) set('test_install', patch.testInstall?.trim() || null);
    if (patch.testArgs !== undefined) set('test_args', patch.testArgs?.trim() || null);
    const p = this.getProject(id);
    if (!p) throw new Error(`project ${id} not found`);
    return p;
  }

  // ---- blackboard ----

  addBoardEntry(e: Omit<BoardEntry, 'id' | 'createdAt'>): BoardEntry {
    const res = this.db
      .prepare(`INSERT INTO board (task_id, run_id, author, kind, payload) VALUES (?, ?, ?, ?, ?)`)
      .run(e.taskId, e.runId, e.author, e.kind, JSON.stringify(e.payload));
    return toBoardEntry(this.db.prepare(`SELECT * FROM board WHERE id = ?`).get(Number(res.lastInsertRowid)) as Row);
  }

  boardForTask(taskId: number): BoardEntry[] {
    return (this.db.prepare(`SELECT * FROM board WHERE task_id = ? ORDER BY id`).all(taskId) as Row[]).map(toBoardEntry);
  }

  /** Latest entry of a kind written during a given run (e.g. did the reviewer submit a review?). */
  boardEntryForRun(runId: number, kind: BoardEntry['kind']): BoardEntry | null {
    const r = this.db
      .prepare(`SELECT * FROM board WHERE run_id = ? AND kind = ? ORDER BY id DESC LIMIT 1`)
      .get(runId, kind) as Row | undefined;
    return r ? toBoardEntry(r) : null;
  }

  getProject(id: number): Project | null {
    const r = this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) as Row | undefined;
    return r ? toProject(r) : null;
  }

  listProjects(): Project[] {
    return (this.db.prepare(`SELECT * FROM projects ORDER BY id`).all() as Row[]).map(toProject);
  }

  // ---- tasks ----

  createTask(projectId: number, title: string, prompt: string): Task {
    const res = this.db
      .prepare(`INSERT INTO tasks (project_id, title, prompt, pending_prompt) VALUES (?, ?, ?, ?)`)
      .run(projectId, title, prompt, prompt);
    return this.getTask(Number(res.lastInsertRowid))!;
  }

  getTask(id: number): Task | null {
    const r = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as Row | undefined;
    return r ? toTask(r) : null;
  }

  listTasks(limit = 200): Task[] {
    return (this.db.prepare(`SELECT * FROM tasks ORDER BY id DESC LIMIT ?`).all(limit) as Row[]).map(toTask);
  }

  /** Oldest queued task whose next step is one of `steps`, skipping ids in `exclude`. */
  nextQueued(steps: Task['nextRole'][], exclude: number[] = []): Task | null {
    const stepMarks = steps.map(() => '?').join(', ');
    const excl = exclude.length ? `AND id NOT IN (${exclude.map(() => '?').join(', ')})` : '';
    const r = this.db
      .prepare(`SELECT * FROM tasks WHERE status = 'queued' AND next_role IN (${stepMarks}) ${excl} ORDER BY id LIMIT 1`)
      .get(...steps, ...exclude) as Row | undefined;
    return r ? toTask(r) : null;
  }

  updateTask(id: number, patch: Partial<Omit<Task, 'id' | 'projectId' | 'createdAt' | 'updatedAt'>>): Task {
    const sets: string[] = [];
    const vals: SQLInputValue[] = [];
    for (const [k, v] of Object.entries(patch)) {
      const col = TASK_COLUMNS[k];
      if (!col) throw new Error(`unknown task field ${k}`);
      sets.push(`${col} = ?`);
      vals.push((v ?? null) as SQLInputValue);
    }
    sets.push(`updated_at = datetime('now')`);
    this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    return this.getTask(id)!;
  }

  /** Tasks left 'running' by a crashed dispatcher go back to the queue. */
  recoverRunning(): number {
    const res = this.db
      .prepare(`UPDATE tasks SET status = 'queued', updated_at = datetime('now') WHERE status = 'running'`)
      .run();
    this.db.prepare(`UPDATE runs SET status = 'failed', error = 'dispatcher restarted' WHERE status = 'running'`).run();
    return Number(res.changes);
  }

  // ---- runs & events ----

  startRun(r: {
    taskId?: number;
    slotId: string;
    branch: string;
    worktree: string;
    prompt: string;
    role?: string;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO runs (task_id, slot_id, branch, worktree, role, prompt, status) VALUES (?, ?, ?, ?, ?, ?, 'running')`,
      )
      .run(r.taskId ?? null, r.slotId, r.branch, r.worktree, r.role ?? 'implementer', r.prompt);
    return Number(res.lastInsertRowid);
  }

  addEvent(runId: number, e: StreamEvent): void {
    this.db
      .prepare(`INSERT INTO events (run_id, type, subtype, raw) VALUES (?, ?, ?, ?)`)
      .run(runId, e.type, e.subtype ?? null, JSON.stringify(e));
  }

  finishRun(s: AgentRunSummary): void {
    this.db
      .prepare(
        `UPDATE runs SET status = ?, session_id = ?, num_turns = ?, duration_ms = ?, cost_usd = ?,
           result_text = ?, error = ?, finished_at = datetime('now') WHERE id = ?`,
      )
      .run(s.status, s.sessionId, s.numTurns, s.durationMs, s.costUsd, s.resultText, s.error, s.runId);
  }

  setCommit(runId: number, sha: string | null): void {
    this.db.prepare(`UPDATE runs SET commit_sha = ? WHERE id = ?`).run(sha, runId);
  }

  runsForTask(taskId: number): RunRow[] {
    return (this.db.prepare(`SELECT * FROM runs WHERE task_id = ? ORDER BY id`).all(taskId) as Row[]).map((r) => ({
      id: Number(r.id),
      role: String(r.role),
      status: String(r.status),
      sessionId: str(r.session_id),
      numTurns: r.num_turns === null ? null : Number(r.num_turns),
      durationMs: r.duration_ms === null ? null : Number(r.duration_ms),
      resultText: str(r.result_text),
      error: str(r.error),
      startedAt: String(r.started_at),
      finishedAt: str(r.finished_at),
    }));
  }

  eventsForRun(runId: number, limit = 500): StreamEvent[] {
    return (this.db.prepare(`SELECT raw FROM events WHERE run_id = ? ORDER BY id LIMIT ?`).all(runId, limit) as Row[]).map(
      (r) => JSON.parse(String(r.raw)) as StreamEvent,
    );
  }

  eventCounts(runId: number): Array<{ type: string; n: number }> {
    return this.db
      .prepare(`SELECT type, COUNT(*) AS n FROM events WHERE run_id = ? GROUP BY type ORDER BY n DESC`)
      .all(runId) as Array<{ type: string; n: number }>;
  }

  // ---- test runs ----

  startTestRun(taskId: number, commitSha: string | null, shards: number): number {
    const res = this.db
      .prepare(`INSERT INTO test_runs (task_id, commit_sha, shards) VALUES (?, ?, ?)`)
      .run(taskId, commitSha, shards);
    return Number(res.lastInsertRowid);
  }

  finishTestRun(id: number, report: TestReportPayload, results: ShardResult[]): void {
    this.db
      .prepare(`UPDATE test_runs SET status = ?, report = ?, finished_at = datetime('now') WHERE id = ?`)
      .run(report.status, JSON.stringify(report), id);
    const ins = this.db.prepare(
      `INSERT INTO test_timings (test_run_id, file, title, duration_ms, status, worker) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const r of results) for (const t of r.tests) ins.run(id, t.file, t.title, t.durationMs, t.status, r.worker);
  }

  /** Marks test runs left 'running' by a crashed dispatcher. */
  recoverTestRuns(): void {
    this.db.prepare(`UPDATE test_runs SET status = 'error', finished_at = datetime('now') WHERE status = 'running'`).run();
  }

  // ---- key/value (governor state, last limit snapshot) ----

  getKv<T>(key: string): { value: T; updatedAt: string } | null {
    const r = this.db.prepare(`SELECT value, updated_at FROM kv WHERE key = ?`).get(key) as Row | undefined;
    return r ? { value: JSON.parse(String(r.value)) as T, updatedAt: String(r.updated_at) } : null;
  }

  setKv(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO kv (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      )
      .run(key, JSON.stringify(value));
  }
}
