# harness

Headless Claude Code harness for personal projects and web-service test automation:
a dispatcher runs agent sessions in git-worktree slots, passes work between roles through a
blackboard instead of a human copying text between windows, and shards E2E tests across a
worker pool (this PC plus a laptop on the same network).

Runs on a **Claude Pro subscription** through `claude -p` (no API key). Pro limits are shared by
every session on the account, so the dispatcher keeps one LLM slot by default and the laptop
only runs tests, which cost no tokens.

## Layout

| Path | What | Stage |
|---|---|---|
| `packages/core` | shared types, handoff schema | 0 |
| `packages/dispatcher` | slots (worktrees), agent runner (`claude -p` stream-json), SQLite state | 0 |
| `packages/web` | dispatcher web UI | 1 |
| `packages/blackboard` | MCP server for role handoffs | 2 |
| `packages/runners` | Playwright / Vitest / pytest adapters | 3 |
| `packages/worker` | test worker for the pool (PC + laptop) | 3–4 |
| `roles/` | system prompts per role | 2 |
| `.harness/` | runtime state: `state.db`, slots, sandbox repo (git-ignored) | — |

## Requirements

- Node 24+ (uses built-in `node:sqlite` and native TypeScript type stripping, no build step)
- Git, Claude Code CLI logged in with a claude.ai account (`claude auth status`)

## Stage 0 spike

```bash
npm install
npm run typecheck
npm run spike:dry   # shows the command, calls nothing
npm run spike       # real run: sandbox repo -> worktree slot -> claude -p -> SQLite -> commit
```

The spike works in `.harness/sandbox-repo`, never in a real project. API-key variables are
removed from the child environment so the CLI always uses the subscription login.

## Stages

0. Spike: worktree + `claude -p` + SQLite.
1. Queue, one slot, budget governor (pauses on Pro limits), minimal web UI.
2. Blackboard MCP + role pipeline (implementer → reviewer first).
3. Playwright shards locally, merged reports.
4. Worker on the laptop (Windows service, WebSocket, heartbeat, reassignment).
5. Shard balancing by duration history, flaky retries.
6. Vitest / pytest adapters, project templates.

Merges always go through a human.
