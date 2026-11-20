import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Slot } from '@harness/core';
import { git, tryGit } from './git.ts';

/** Throwaway repo the spike works in, so experiments never touch a real project. */
export function ensureSandboxRepo(repoPath: string): void {
  if (existsSync(resolve(repoPath, '.git'))) return;
  mkdirSync(repoPath, { recursive: true });
  git(repoPath, ['init', '-b', 'main']);
  writeFileSync(
    resolve(repoPath, 'README.md'),
    '# sandbox\n\nScratch repository used by the harness spike. Safe to delete.\n',
  );
  git(repoPath, ['add', '-A']);
  git(repoPath, ['commit', '-m', 'init sandbox']);
}

/** Creates a fresh worktree on a new branch cut from `base`. Replaces a stale slot with the same id. */
export function createSlot(opts: {
  repoPath: string;
  slotsDir: string;
  slotId: string;
  branch: string;
  base?: string;
}): Slot {
  const path = resolve(opts.slotsDir, opts.slotId);
  mkdirSync(opts.slotsDir, { recursive: true });
  if (existsSync(path)) removeSlot({ id: opts.slotId, path, branch: '', repoPath: opts.repoPath });
  tryGit(opts.repoPath, ['worktree', 'prune']);
  git(opts.repoPath, ['worktree', 'add', '-b', opts.branch, path, opts.base ?? 'main']);
  return { id: opts.slotId, path, branch: opts.branch, repoPath: opts.repoPath };
}

/** Commits everything the agent changed in the slot. Returns the commit sha, or null if nothing changed. */
export function commitSlot(slot: Slot, message: string): string | null {
  git(slot.path, ['add', '-A']);
  if (!git(slot.path, ['status', '--porcelain'])) return null;
  git(slot.path, ['commit', '-m', message]);
  return git(slot.path, ['rev-parse', 'HEAD']);
}

export function diffStat(slot: Slot, base = 'main'): string {
  return tryGit(slot.repoPath, ['diff', '--stat', `${base}...${slot.branch}`]) ?? '';
}

export function removeSlot(slot: Slot): void {
  tryGit(slot.repoPath, ['worktree', 'remove', '--force', slot.path]);
  tryGit(slot.repoPath, ['worktree', 'prune']);
}
