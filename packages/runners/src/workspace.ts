import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { runProcess } from './process.ts';

/**
 * Makes a fresh checkout runnable: installs dependencies when node_modules is missing.
 * A project-specific command (e.g. "pnpm install --frozen-lockfile") overrides the default.
 * Worktrees persist across rounds of a task, so this normally runs once per task.
 */
export async function prepareWorkspace(opts: {
  cwd: string;
  installCommand: string | null;
  signal?: AbortSignal;
  onLine?: (line: string) => void;
}): Promise<void> {
  const { cwd } = opts;
  let command = opts.installCommand?.trim() || null;
  if (!command) {
    if (!existsSync(resolve(cwd, 'package.json')) || existsSync(resolve(cwd, 'node_modules'))) return;
    command = existsSync(resolve(cwd, 'package-lock.json'))
      ? 'npm ci --no-audit --no-fund --prefer-offline'
      : 'npm install --no-audit --no-fund --prefer-offline';
  }
  opts.onLine?.(`$ ${command}`);
  const r = await runProcess({
    command,
    cwd,
    shell: true,
    timeoutMs: 15 * 60_000,
    signal: opts.signal,
    onLine: opts.onLine,
  });
  if (r.aborted) throw new Error('install cancelled');
  if (r.timedOut) throw new Error(`install timed out: ${command}`);
  if (r.exitCode !== 0) throw new Error(`install failed (exit ${r.exitCode}): ${command}\n${r.tail}`);
}
