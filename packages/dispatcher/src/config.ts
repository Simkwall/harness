// Defaults tuned for a Claude Pro subscription: cheap model, few turns, file tools only.

export const AGENT_DEFAULTS = {
  model: 'sonnet',
  maxTurns: 8,
  permissionMode: 'acceptEdits' as const,
  allowedTools: ['Read', 'Write', 'Edit', 'Glob', 'Grep'],
  timeoutMs: 10 * 60_000,
};

/** At most this many LLM slots run at once; Pro limits are shared by every session on the account. */
export const MAX_LLM_SLOTS = 1;
