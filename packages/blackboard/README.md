# @harness/blackboard

MCP server (stdio) that the dispatcher gives to every agent run, so role sessions exchange
structured data instead of a human copying text between Claude windows.

The dispatcher writes a per-run MCP config (`.harness/mcp/run-<id>.json`, deleted after the run)
that starts `src/server.ts` with:

- `HARNESS_API`: dispatcher URL;
- `HARNESS_TOKEN`: random token bound to one run, so the agent can only touch its own task;
- `HARNESS_ROLE`: `implementer` or `reviewer`, which decides the tools.

| Tool | Role | What it does |
|---|---|---|
| `read_board` | both | task prompt + handoffs, reviews, human feedback, notes |
| `submit_handoff` | implementer | summary, files changed, open questions, next steps |
| `submit_review` | reviewer | verdict + findings with severity (`blocker`/`major`/`minor`/`nit`) |

`src/validate.ts` re-validates every payload on the dispatcher side (the API is the trust boundary).
