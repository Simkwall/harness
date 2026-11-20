import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentRunSummary, StreamEvent } from '@harness/core';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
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
`;

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
  }

  startRun(r: { slotId: string; branch: string; worktree: string; prompt: string; role?: string }): number {
    const res = this.db
      .prepare(
        `INSERT INTO runs (slot_id, branch, worktree, role, prompt, status) VALUES (?, ?, ?, ?, ?, 'running')`,
      )
      .run(r.slotId, r.branch, r.worktree, r.role ?? 'implementer', r.prompt);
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

  eventCounts(runId: number): Array<{ type: string; n: number }> {
    return this.db
      .prepare(`SELECT type, COUNT(*) AS n FROM events WHERE run_id = ? GROUP BY type ORDER BY n DESC`)
      .all(runId) as Array<{ type: string; n: number }>;
  }
}
