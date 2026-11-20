import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { AgentRunSummary, Project, StreamEvent, Task } from '@harness/core';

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
};

function toProject(r: Row): Project {
  return {
    id: Number(r.id),
    name: String(r.name),
    repoPath: String(r.repo_path),
    baseBranch: String(r.base_branch),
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
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export interface RunRow {
  id: number;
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

  /** Adds columns that older state.db files (stage 0) lack. */
  private migrate(): void {
    const cols = this.db.prepare(`PRAGMA table_info(runs)`).all() as Row[];
    if (!cols.some((c) => c.name === 'task_id')) {
      this.db.exec(`ALTER TABLE runs ADD COLUMN task_id INTEGER REFERENCES tasks(id)`);
    }
  }

  // ---- projects ----

  ensureProject(name: string, repoPath: string, baseBranch: string): Project {
    this.db
      .prepare(`INSERT INTO projects (name, repo_path, base_branch) VALUES (?, ?, ?) ON CONFLICT(name) DO NOTHING`)
      .run(name, repoPath, baseBranch);
    return toProject(this.db.prepare(`SELECT * FROM projects WHERE name = ?`).get(name) as Row);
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

  nextQueued(): Task | null {
    const r = this.db.prepare(`SELECT * FROM tasks WHERE status = 'queued' ORDER BY id LIMIT 1`).get() as
      | Row
      | undefined;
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
