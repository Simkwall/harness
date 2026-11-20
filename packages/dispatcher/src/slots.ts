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
  if (branchExists(opts.repoPath, opts.branch)) {
    // Re-attach an existing task branch (worktree was removed, work is kept on the branch).
    git(opts.repoPath, ['worktree', 'add', path, opts.branch]);
  } else {
    git(opts.repoPath, ['worktree', 'add', '-b', opts.branch, path, opts.base ?? 'main']);
  }
  return { id: opts.slotId, path, branch: opts.branch, repoPath: opts.repoPath };
}

export function branchExists(repoPath: string, branch: string): boolean {
  return tryGit(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) !== null;
}

export function isGitRepo(path: string): boolean {
  return existsSync(path) && tryGit(path, ['rev-parse', '--git-dir']) !== null;
}

/**
 * Merges a task branch into the base branch of the project's main checkout.
 * Refuses when that checkout is on another branch or has uncommitted changes, so the
 * harness never touches work in progress. Aborts cleanly on conflicts.
 */
export function mergeIntoBase(repoPath: string, base: string, branch: string, message: string): string {
  const current = git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (current !== base) {
    throw new Error(`main checkout is on '${current}', expected '${base}': switch it to ${base} and approve again`);
  }
  if (git(repoPath, ['status', '--porcelain', '--untracked-files=no'])) {
    throw new Error(`main checkout ${repoPath} has uncommitted changes: commit or stash them and approve again`);
  }
  try {
    git(repoPath, ['merge', '--no-ff', '-m', message, branch]);
  } catch (err) {
    tryGit(repoPath, ['merge', '--abort']);
    throw new Error(`merge conflict, merge aborted. Retry the task with feedback to rebase onto ${base}.\n${(err as Error).message}`);
  }
  return git(repoPath, ['rev-parse', 'HEAD']);
}

export function deleteBranch(repoPath: string, branch: string, force = false): void {
  tryGit(repoPath, ['branch', force ? '-D' : '-d', branch]);
}

/** Full patch of a task branch against its base, capped for the UI. */
export function branchDiff(repoPath: string, base: string, branch: string, maxBytes = 200_000): string {
  const out = tryGit(repoPath, ['diff', '--stat', '--patch', `${base}...${branch}`]) ?? '';
  return out.length > maxBytes ? `${out.slice(0, maxBytes)}\n… (diff truncated)` : out;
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
