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

## Dispatcher (stage 1)

```bash
npm start           # http://127.0.0.1:4317
npm test
```

- **Queue**: tasks run one at a time (`MAX_LLM_SLOTS = 1`), each in its own worktree
  `.harness/slots/p<project>-t<task>` on branch `task/<id>-<slug>`, kept until merge or reject.
- **Gate**: a finished task waits for review. *Смержить* merges `--no-ff` into the project's base
  branch (refuses if the main checkout is on another branch or dirty, aborts on conflicts).
  *Доработать* re-queues with feedback and resumes the agent's own session. *Отклонить* drops
  the worktree and branch.
- **Governor**: reads the 5-hour / 7-day utilization that every `claude -p` run reports, stops
  starting runs above 85% / 90% until the window resets, and pauses on a real limit hit.
  Manual pause in the top bar. Note: your interactive Claude sessions use the same limits.
- **Projects**: a built-in `sandbox` project; connect real repos in the UI (path + base branch).
- The server listens on localhost only and refuses cross-origin POSTs; there is no auth.

## Role pipeline (stage 2)

```
implementer --submit_handoff--> reviewer --approve----------------------> you (merge / feedback)
     ^                               |
     +-- changes_requested ----------+   only blocker/major findings, up to N rounds per project
```

- Roles talk through the **blackboard** MCP server ([packages/blackboard](packages/blackboard)),
  not through you. Your feedback (*Доработать*) is posted to the same board.
- The implementer keeps one Claude session across rounds (`--resume`), so it does not re-read
  the task. The reviewer starts fresh each round with the task, the handoff and the diff in its
  prompt, and is read-only (Read/Glob/Grep + board tools).
- Minor/nit findings never trigger an automatic round: they are left for you.
- Agent runs load only the blackboard MCP server (`--strict-mcp-config`), not your own servers.
- Per project in the UI: review on/off and the number of automatic rounds. Each review round is
  another Claude session, so turn it off for trivial projects to save Pro limits.
- Role prompts: [roles/implementer.md](roles/implementer.md), [roles/reviewer.md](roles/reviewer.md).
- No shell for agents yet: they cannot install packages or run tests until stage 3.

## E2E tests in the pipeline (stage 3)

```
implementer -> tester (Playwright shards, no tokens) -> reviewer -> you
     ^              | failed                               | blocker/major
     +--------------+--------------------------------------+   (shared budget of automatic returns)
```

```bash
npm run demo:setup   # registers examples/demo-web (counter + 9 Playwright tests) with tests on
```

- Per project in the UI: *E2E-тесты* on/off, number of shards, install command (default `npm ci`
  when `node_modules` is missing in the worktree), extra `playwright test` arguments.
- The coordinator ([test-coordinator.ts](packages/dispatcher/src/test-coordinator.ts)) hands shards
  to workers as capacity frees up. Stage 3 has one worker, this PC (`HARNESS_LOCAL_SHARDS`, default 2);
  stage 4 adds the laptop behind the same `TestWorker` interface.
- Each shard runs `playwright test --shard=i/N --reporter=json,blob` in the task worktree and gets
  its own `HARNESS_PORT`; make the app's `webServer` listen on it so parallel shards do not clash
  (see [examples/demo-web/playwright.config.ts](examples/demo-web/playwright.config.ts)).
- Shard blobs are merged into one HTML report, linked from the board (`/reports/<id>/`).
- Failed tests go back to the implementer with titles, files and error messages; it cannot run
  tests itself. A test run that cannot execute (install failed, web server down) marks the task
  *failed*, not the code: *Доработать* without feedback reruns the tests.
- A return round in which the implementer changed nothing goes straight to you.
- Per-test durations are stored in `test_timings` for duration-based shard balancing (stage 5).
- Playwright version must match the browsers installed on each machine (`npx playwright install`).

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
