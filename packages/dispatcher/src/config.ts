// Defaults tuned for a Claude Pro subscription: Sonnet, bounded turns, file tools only.
// Shell access (Bash) is off: agents cannot run installs or tests; the harness runs the tests
// itself (tester step) and posts the results to the board.

import type { PipelineRole } from '@harness/core';

export const AGENT_DEFAULTS = {
  model: 'sonnet',
  maxTurns: 25,
  permissionMode: 'acceptEdits' as const,
  allowedTools: ['Read', 'Write', 'Edit', 'Glob', 'Grep'],
  timeoutMs: 15 * 60_000,
};

export const ROLE_SETTINGS: Record<
  PipelineRole,
  { maxTurns: number; permissionMode: 'acceptEdits' | 'default'; allowedTools: string[] }
> = {
  implementer: {
    maxTurns: AGENT_DEFAULTS.maxTurns,
    permissionMode: 'acceptEdits',
    allowedTools: [...AGENT_DEFAULTS.allowedTools, 'mcp__blackboard__read_board', 'mcp__blackboard__submit_handoff'],
  },
  reviewer: {
    maxTurns: 15,
    permissionMode: 'default', // read-only: tools not listed below are denied in headless mode
    allowedTools: ['Read', 'Glob', 'Grep', 'mcp__blackboard__read_board', 'mcp__blackboard__submit_review'],
  },
};

/** At most this many LLM slots run at once; Pro limits are shared by every session on the account. */
export const MAX_LLM_SLOTS = 1;

/** Test runs at once. Tests cost no tokens, so they run alongside the LLM slot. */
export const MAX_TEST_RUNS = 1;

/** Shards this PC runs in parallel (each starts its own browser and app server). */
export const LOCAL_TEST_CAPACITY = Number(process.env.HARNESS_LOCAL_SHARDS ?? 2);
