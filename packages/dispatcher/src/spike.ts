// Stage 0 spike: worktree slot -> headless `claude -p` -> events in SQLite -> commit on the task branch.
//
//   npm run spike                      # real run on the Pro subscription (small token cost)
//   npm run spike:dry                  # prints what would run, calls nothing
//   npm run spike -- --prompt "..."    # custom task
//   npm run spike -- --cleanup         # remove the worktree afterwards

import { parseArgs } from 'node:util';
import { AGENT_DEFAULTS } from './config.ts';
import { buildClaudeArgs, CLAUDE_BIN, describeEvent, runAgent } from './agent-runner.ts';
import { Store } from './db.ts';
import { DB_FILE, SANDBOX_REPO, SLOTS_DIR } from './paths.ts';
import { commitSlot, createSlot, diffStat, ensureSandboxRepo, removeSlot } from './slots.ts';

const DEFAULT_PROMPT = [
  'Create src/add.ts exporting a typed function add(a: number, b: number): number.',
  'Then create NOTES.md with one sentence describing what you added.',
  'Do not run any shell commands. Reply with one short line when done.',
].join(' ');

const { values } = parseArgs({
  options: {
    prompt: { type: 'string', default: DEFAULT_PROMPT },
    model: { type: 'string', default: AGENT_DEFAULTS.model },
    'dry-run': { type: 'boolean', default: false },
    cleanup: { type: 'boolean', default: false },
  },
});

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const slotId = 'slot-1';
const branch = `task/spike-${stamp}`;

const agentOpts = {
  ...AGENT_DEFAULTS,
  model: values.model,
  prompt: values.prompt,
};

if (values['dry-run']) {
  console.log('[dry-run] sandbox repo :', SANDBOX_REPO);
  console.log('[dry-run] slot         :', `${SLOTS_DIR}\\${slotId}  (branch ${branch})`);
  console.log('[dry-run] command      :', CLAUDE_BIN, buildClaudeArgs({ runId: 0, cwd: '.', ...agentOpts }).join(' '));
  console.log('[dry-run] stdin prompt :', values.prompt);
  process.exit(0);
}

ensureSandboxRepo(SANDBOX_REPO);
const slot = createSlot({ repoPath: SANDBOX_REPO, slotsDir: SLOTS_DIR, slotId, branch });
console.log(`slot ${slot.id} -> ${slot.path} (${slot.branch})`);

const store = new Store(DB_FILE);
const runId = store.startRun({ slotId, branch, worktree: slot.path, prompt: values.prompt });

const summary = await runAgent({
  runId,
  cwd: slot.path,
  ...agentOpts,
  onEvent: (e) => {
    store.addEvent(runId, e);
    console.log('  ·', describeEvent(e));
  },
});
store.finishRun(summary);

const sha = summary.status === 'succeeded' ? commitSlot(slot, `spike: run ${runId}`) : null;
store.setCommit(runId, sha);

console.log('\n=== run', runId, '===');
console.log('status     :', summary.status);
console.log('session    :', summary.sessionId);
console.log('turns      :', summary.numTurns, ' duration:', summary.durationMs, 'ms');
console.log('cost (API-equivalent, not billed on Pro):', summary.costUsd);
console.log('result     :', summary.resultText);
if (summary.error) console.log('error      :', summary.error);
for (const [name, w] of Object.entries(summary.rateLimit?.unifiedWindows ?? {})) {
  const resets = new Date(w.resetsAt * 1000).toLocaleString();
  console.log(`limit      : ${name} ${(w.utilization * 100).toFixed(0)}% used, ${w.status}, resets ${resets}`);
}
console.log('commit     :', sha ?? '(none)');
console.log('diff       :\n' + (diffStat(slot) || '  (empty)'));
console.log('events     :', store.eventCounts(runId));
if (summary.sessionId) {
  console.log(`resume     : claude --resume ${summary.sessionId}   (run inside ${slot.path})`);
}

if (values.cleanup) {
  removeSlot(slot);
  console.log('slot removed (branch kept in sandbox repo)');
}

process.exit(summary.status === 'succeeded' ? 0 : 1);
