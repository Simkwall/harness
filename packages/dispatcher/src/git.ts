import { execFileSync } from 'node:child_process';

/** Identity for commits the harness makes itself, so a missing global git config never breaks a run. */
const IDENTITY = ['-c', 'user.name=harness', '-c', 'user.email=harness@localhost'];

export function git(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', [...IDENTITY, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
    throw new Error(`git ${args.join(' ')} failed in ${cwd}${stderr ? `:\n${stderr}` : ''}`);
  }
}

export function tryGit(cwd: string, args: string[]): string | null {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}
