// One checkout per project on the worker machine. The commit under test arrives as a git
// bundle downloaded from the dispatcher, so the laptop needs no GitHub access and no remote.
// node_modules survive between runs and are reinstalled only when the lockfile changes.

import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { RemoteShardJob } from '@harness/core';
import { findPlaywrightCli, prepareWorkspace, runProcess } from '@harness/runners';

export interface CheckoutDeps {
  root: string;
  dispatcherUrl: string;
  token: string;
  /** Browsers to make sure of after an install, e.g. ['chromium']; empty to skip. */
  browsers: string[];
}

type Log = (line: string) => void;

export class Checkouts {
  private readonly deps: CheckoutDeps;
  /** Serializes preparation per checkout directory. */
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Shards running in each checkout, and on which commit. */
  private readonly inUse = new Map<string, { sha: string; count: number }>();

  constructor(deps: CheckoutDeps) {
    this.deps = deps;
    mkdirSync(resolve(deps.root, 'checkouts'), { recursive: true });
    mkdirSync(resolve(deps.root, 'bundles'), { recursive: true });
  }

  /** Checks out the job's commit with dependencies installed; call release() when the shard ends. */
  async acquire(job: RemoteShardJob, signal: AbortSignal, log: Log): Promise<{ dir: string; release: () => void }> {
    const dir = resolve(this.deps.root, 'checkouts', `p${job.projectId}-${slug(job.projectName)}`);
    const sha = await this.locked(dir, async () => {
      // Another commit may still be under test here (a previous run's shard): wait for it.
      while ((this.inUse.get(dir)?.count ?? 0) > 0) {
        const cur = this.inUse.get(dir)!;
        const want = job.commitSha ?? '';
        if (want && cur.sha === want) break;
        if (signal.aborted) throw new Error('cancelled');
        await new Promise((r) => setTimeout(r, 500));
      }
      const head = await this.prepare(dir, job, signal, log);
      const cur = this.inUse.get(dir);
      this.inUse.set(dir, { sha: head, count: (cur?.sha === head ? cur.count : 0) + 1 });
      return head;
    });
    let released = false;
    return {
      dir,
      release: () => {
        if (released) return;
        released = true;
        const cur = this.inUse.get(dir);
        if (cur && cur.sha === sha) cur.count = Math.max(0, cur.count - 1);
      },
    };
  }

  private async prepare(dir: string, job: RemoteShardJob, signal: AbortSignal, log: Log): Promise<string> {
    if (!existsSync(resolve(dir, '.git'))) {
      mkdirSync(dir, { recursive: true });
      await git(dir, ['init', '-q'], signal);
    }

    const haveCommit = job.commitSha ? (await git(dir, ['cat-file', '-e', `${job.commitSha}^{commit}`], signal, true)) !== null : false;
    if (!haveCommit) {
      const bundle = await this.download(job, signal, log);
      log(`fetching ${job.branch} from bundle`);
      await git(dir, ['fetch', '-q', '--force', bundle, `+refs/heads/${job.branch}:refs/harness/task`], signal);
      rmSync(bundle, { force: true });
    }
    const target = job.commitSha ?? 'refs/harness/task';
    const head = await git(dir, ['rev-parse', 'HEAD'], signal, true);
    const want = (await git(dir, ['rev-parse', `${target}^{commit}`], signal))!;
    if (head !== want) {
      log(`checkout ${want.slice(0, 10)}`);
      await git(dir, ['checkout', '-q', '--force', '--detach', want], signal);
      await git(dir, ['clean', '-q', '-fdx', '-e', 'node_modules'], signal);
    }

    await this.install(dir, job, signal, log);
    return want;
  }

  /** Reinstalls dependencies only when the lockfile (or the install command) changed. */
  private async install(dir: string, job: RemoteShardJob, signal: AbortSignal, log: Log): Promise<void> {
    const lockFile = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'package.json'].map((f) => resolve(dir, f)).find((f) => existsSync(f));
    if (!lockFile && !job.installCommand) return;
    const hash = createHash('sha256')
      .update(lockFile ? readFileSync(lockFile) : '')
      .update(job.installCommand ?? '')
      .digest('hex');
    const marker = resolve(dir, 'node_modules', '.harness-install');
    const installed = existsSync(marker) ? readFileSync(marker, 'utf8') : null;
    if (installed !== hash) {
      rmSync(resolve(dir, 'node_modules'), { recursive: true, force: true });
      await prepareWorkspace({ cwd: dir, installCommand: job.installCommand, signal, onLine: (l) => log(`[install] ${l}`) });
      mkdirSync(resolve(dir, 'node_modules'), { recursive: true });
      writeFileSync(marker, hash);
    }
    await this.ensureBrowsers(dir, signal, log);
  }

  /** `playwright install <browsers>` once per Playwright version, so versions always match. */
  private async ensureBrowsers(dir: string, signal: AbortSignal, log: Log): Promise<void> {
    if (!this.deps.browsers.length) return;
    let cli: string;
    try {
      cli = findPlaywrightCli(dir);
    } catch {
      return; // not a Playwright project
    }
    const pkg = resolve(cli, '..', 'package.json');
    const version = existsSync(pkg) ? (JSON.parse(readFileSync(pkg, 'utf8')) as { version?: string }).version : 'unknown';
    const marker = resolve(this.deps.root, `browsers-${version}-${this.deps.browsers.join('+')}.ok`);
    if (existsSync(marker)) return;
    log(`playwright ${version}: installing browsers ${this.deps.browsers.join(', ')}`);
    const r = await runProcess({
      command: process.execPath,
      args: [cli, 'install', ...this.deps.browsers],
      cwd: dir,
      timeoutMs: 20 * 60_000,
      signal,
      onLine: (l) => log(`[browsers] ${l}`),
    });
    if (r.exitCode !== 0) throw new Error(`playwright install failed (exit ${r.exitCode})\n${r.tail}`);
    writeFileSync(marker, new Date().toISOString());
  }

  private async download(job: RemoteShardJob, signal: AbortSignal, log: Log): Promise<string> {
    const file = resolve(this.deps.root, 'bundles', `run-${job.testRunId}-${job.jobId}.bundle`);
    const res = await fetch(`${this.deps.dispatcherUrl}/worker/bundle/${job.testRunId}`, {
      headers: { 'x-worker-token': this.deps.token },
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`bundle download failed: ${res.status} ${await res.text().catch(() => '')}`);
    await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), createWriteStream(file));
    log(`downloaded bundle (${Number(res.headers.get('content-length') ?? 0) >> 10} KiB)`);
    return file;
  }

  private locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.locks.set(key, next);
    return next;
  }
}

/** Async git (the event loop must keep answering heartbeats). Returns null on failure when `soft`. */
async function git(cwd: string, args: string[], signal: AbortSignal, soft = false): Promise<string | null> {
  const out: string[] = [];
  const r = await runProcess({
    command: 'git',
    args: ['-c', 'advice.detachedHead=false', ...args],
    cwd,
    signal,
    timeoutMs: 10 * 60_000,
    onLine: (l) => out.push(l),
  });
  if (r.exitCode === 0) return out.join('\n').trim();
  if (soft) return null;
  throw new Error(`git ${args.join(' ')} failed (exit ${r.exitCode}): ${r.tail}`);
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'project';
}
