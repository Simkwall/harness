import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ShardResult, ShardSpec, TestReportPayload, WorkerInfo } from '@harness/core';
import { mergeHtmlReport, mergeShardResults, prepareWorkspace, runPlaywrightShard, type ShardJob } from '@harness/runners';
import { TEST_RUNS_DIR } from './paths.ts';

/** What a remote worker needs besides the shard itself: which commit to fetch and how to install. */
export interface RunContext {
  testRunId: number;
  projectId: number;
  projectName: string;
  branch: string;
  commitSha: string | null;
  installCommand: string | null;
}

export interface ShardTask extends ShardJob {
  run: RunContext;
}

/** A machine that runs test shards: this PC (LocalWorker) or a connected laptop (RemoteWorker). */
export interface TestWorker {
  /** Unique per connection. */
  readonly id: string;
  readonly name: string;
  /** Shards this worker runs at the same time. */
  readonly capacity: number;
  info(): WorkerInfo;
  /** Throws WorkerLostError if the machine disconnects; the shard is then given to another worker. */
  runShard(job: ShardTask, opts: { signal: AbortSignal; onLine: (line: string) => void }): Promise<ShardResult>;
}

export class WorkerLostError extends Error {}

export class LocalWorker implements TestWorker {
  readonly id = 'local';
  readonly name = 'local';
  readonly capacity: number;
  private active = 0;
  private readonly since = new Date().toISOString();

  constructor(capacity: number) {
    this.capacity = Math.max(0, capacity);
  }

  info(): WorkerInfo {
    const now = new Date().toISOString();
    return { id: this.id, name: 'этот ПК', kind: 'local', capacity: this.capacity, active: this.active, address: null, connectedAt: this.since, lastSeen: now };
  }

  async runShard(job: ShardTask, opts: { signal: AbortSignal; onLine: (line: string) => void }): Promise<ShardResult> {
    this.active++;
    try {
      return await runPlaywrightShard({ ...job, worker: this.name }, opts);
    } finally {
      this.active--;
    }
  }
}

/** The set of workers available right now; remote workers join and leave at any time. */
export class WorkerPool {
  private readonly members = new Map<string, TestWorker>();
  private readonly listeners = new Set<() => void>();

  constructor(initial: TestWorker[] = []) {
    for (const w of initial) this.members.set(w.id, w);
  }

  workers(): TestWorker[] {
    return [...this.members.values()];
  }

  get(id: string): TestWorker | undefined {
    return this.members.get(id);
  }

  add(w: TestWorker): void {
    this.members.set(w.id, w);
    this.changed();
  }

  remove(id: string): void {
    if (this.members.delete(id)) this.changed();
  }

  info(): WorkerInfo[] {
    return this.workers().map((w) => w.info());
  }

  /** Called on membership changes and whenever a shard starts or ends. */
  changed(): void {
    for (const l of [...this.listeners]) l();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export interface TestRunRequest {
  testRunId: number;
  projectId: number;
  projectName: string;
  branch: string;
  /** Checkout of the task branch (the task worktree); local shards run here and reports merge here. */
  cwd: string;
  shards: number;
  extraArgs: string[];
  installCommand: string | null;
  commitSha: string | null;
  signal: AbortSignal;
  onLine: (line: string) => void;
}

export interface CoordinatorOptions {
  basePort?: number;
  /** A shard whose worker disconnected is reassigned at most this many times. */
  maxReassign?: number;
  /** How long a run waits when no worker has any capacity (e.g. local disabled, laptop offline). */
  noWorkerTimeoutMs?: number;
  shardTimeoutMs?: number;
}

/**
 * Splits a test run into Playwright shards and hands them to whichever worker has free
 * capacity, so a fast machine takes more shards. A shard whose worker drops off the network is
 * put back in the queue. Shard reports are merged into one board payload and one HTML report.
 */
export class TestCoordinator {
  private readonly pool: WorkerPool;
  private readonly basePort: number;
  private readonly maxReassign: number;
  private readonly noWorkerTimeoutMs: number;
  private readonly shardTimeoutMs: number;

  constructor(pool: WorkerPool, opts: CoordinatorOptions = {}) {
    this.pool = pool;
    this.basePort = opts.basePort ?? 4400;
    this.maxReassign = opts.maxReassign ?? 2;
    this.noWorkerTimeoutMs = opts.noWorkerTimeoutMs ?? 2 * 60_000;
    this.shardTimeoutMs = opts.shardTimeoutMs ?? 30 * 60_000;
  }

  async run(req: TestRunRequest): Promise<{ report: TestReportPayload; results: ShardResult[] }> {
    const started = Date.now();
    const runDir = resolve(TEST_RUNS_DIR, String(req.testRunId));
    rmSync(runDir, { recursive: true, force: true });
    mkdirSync(runDir, { recursive: true });

    // Installed locally even when every shard runs remotely: the HTML report is merged here.
    try {
      await prepareWorkspace({
        cwd: req.cwd,
        installCommand: req.installCommand,
        signal: req.signal,
        onLine: (l) => req.onLine(`[install] ${l}`),
      });
    } catch (err) {
      return this.failedSetup(req, started, `dependency install failed: ${(err as Error).message}`);
    }

    const results = await this.runShards(req, runDir);

    let reportUrl: string | null = null;
    if (!req.signal.aborted) {
      const html = await mergeHtmlReport({
        cwd: req.cwd,
        blobFiles: results.map((r) => r.blobFile).filter((f): f is string => !!f),
        workDir: runDir,
        htmlDir: resolve(runDir, 'html'),
        onLine: (l) => req.onLine(`[report] ${l}`),
      }).catch(() => null);
      if (html) reportUrl = `/reports/${req.testRunId}/index.html`;
    }

    const report = mergeShardResults(results, { wallMs: Date.now() - started, reportUrl, commitSha: req.commitSha });
    if (req.signal.aborted) {
      report.status = 'error';
      report.error = 'cancelled';
    }
    return { report, results };
  }

  /** The scheduling loop: start shards on free capacity, react to results and pool changes. */
  runShards(req: TestRunRequest, runDir: string): Promise<ShardResult[]> {
    const total = Math.max(1, req.shards);
    const queue: Array<{ shard: ShardSpec; reassigned: number }> = Array.from({ length: total }, (_, i) => ({
      shard: { index: i + 1, total },
      reassigned: 0,
    }));
    const results: ShardResult[] = [];
    const busy = new Map<string, number>();
    let running = 0;
    const run: RunContext = {
      testRunId: req.testRunId,
      projectId: req.projectId,
      projectName: req.projectName,
      branch: req.branch,
      commitSha: req.commitSha,
      installCommand: req.installCommand,
    };

    return new Promise((done) => {
      let finished = false;
      let idleTimer: NodeJS.Timeout | null = null;
      const clearIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = null;
      };

      const finish = () => {
        if (finished) return;
        finished = true;
        clearIdle();
        unsubscribe();
        req.signal.removeEventListener('abort', pump);
        done(results);
      };

      const start = (w: TestWorker, item: { shard: ShardSpec; reassigned: number }) => {
        running++;
        busy.set(w.id, (busy.get(w.id) ?? 0) + 1);
        const { shard } = item;
        req.onLine(`[shard ${shard.index}/${total}] started on ${w.name}`);
        w.runShard(
          {
            cwd: req.cwd,
            shard,
            outDir: resolve(runDir, `shard-${shard.index}`),
            extraArgs: req.extraArgs,
            // A reassigned shard gets fresh ports: the lost attempt may still hold its web server.
            basePort: this.basePort + item.reassigned * total,
            worker: w.name,
            timeoutMs: this.shardTimeoutMs,
            run,
          },
          { signal: req.signal, onLine: (l) => req.onLine(`[shard ${shard.index}] ${l}`) },
        )
          .then(
            (result) => {
              req.onLine(
                `[shard ${shard.index}/${total}] ${result.status} on ${w.name}: ${result.passed} passed, ${result.failed} failed, ` +
                  `${result.flaky} flaky, ${result.skipped} skipped in ${(result.durationMs / 1000).toFixed(1)}s`,
              );
              results.push(result);
            },
            (err: Error) => {
              if (err instanceof WorkerLostError && item.reassigned < this.maxReassign && !req.signal.aborted) {
                req.onLine(`[shard ${shard.index}/${total}] ${w.name} lost (${err.message}), reassigning`);
                queue.unshift({ shard, reassigned: item.reassigned + 1 });
              } else {
                results.push(errorShard(shard, w.name, err.message));
              }
            },
          )
          .finally(() => {
            running--;
            busy.set(w.id, (busy.get(w.id) ?? 1) - 1);
            this.pool.changed();
          });
        this.pool.changed();
      };

      const pump = (): void => {
        if (finished) return;
        if (req.signal.aborted) queue.length = 0;
        for (const w of this.pool.workers()) {
          while (queue.length && (busy.get(w.id) ?? 0) < w.capacity) start(w, queue.shift()!);
        }
        if (!queue.length && running === 0) return finish();
        if (queue.length && running === 0) {
          // Nothing can run: wait for a worker to connect, but not forever.
          if (!idleTimer) {
            req.onLine(`no test worker has free capacity, waiting up to ${Math.round(this.noWorkerTimeoutMs / 1000)}s`);
            idleTimer = setTimeout(() => {
              for (const item of queue.splice(0)) results.push(errorShard(item.shard, '-', 'no test worker available'));
              finish();
            }, this.noWorkerTimeoutMs);
          }
        } else {
          clearIdle();
        }
      };
      const unsubscribe = this.pool.onChange(() => queueMicrotask(pump));
      req.signal.addEventListener('abort', pump);
      pump();
    });
  }

  private failedSetup(req: TestRunRequest, started: number, error: string) {
    const report = mergeShardResults([], { wallMs: Date.now() - started, reportUrl: null, commitSha: req.commitSha });
    report.status = 'error';
    report.error = error;
    return { report, results: [] as ShardResult[] };
  }
}

export function errorShard(shard: ShardSpec, worker: string, error: string): ShardResult {
  return {
    shard,
    worker,
    status: 'error',
    exitCode: null,
    durationMs: 0,
    total: 0,
    passed: 0,
    failed: 0,
    flaky: 0,
    skipped: 0,
    failures: [],
    tests: [],
    blobFile: null,
    error,
  };
}
