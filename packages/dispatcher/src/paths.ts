import { resolve } from 'node:path';

/** Root of the harness repo (packages/dispatcher/src -> ../../..). */
export const HARNESS_ROOT = resolve(import.meta.dirname, '..', '..', '..');

/** Runtime state, git-ignored. */
export const STATE_DIR = resolve(HARNESS_ROOT, '.harness');
export const DB_FILE = resolve(STATE_DIR, 'state.db');
export const SLOTS_DIR = resolve(STATE_DIR, 'slots');
export const SANDBOX_REPO = resolve(STATE_DIR, 'sandbox-repo');
/** Per-run MCP configs; they contain run tokens and are deleted when the run ends. */
export const MCP_DIR = resolve(STATE_DIR, 'mcp');
/** Test run artefacts: shard results, blobs, merged HTML reports (served at /reports/<id>/). */
export const TEST_RUNS_DIR = resolve(STATE_DIR, 'test-runs');
