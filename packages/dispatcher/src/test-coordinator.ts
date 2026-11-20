import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ShardResult, ShardSpec, TestReportPayload } from '@harness/core';
import { mergeHtmlReport, mergeShardResults, prepareWorkspace, runPlaywrightShard, type ShardJob } from '@harness/runners';
import { TEST_RUNS_DIR } from './paths.ts';

/**
 * A machine that runs test shards. Stage 3 has only LocalWorker (this PC); stage 4 adds a
 * remote worker for the laptop behind the same interface.
 */
export interface TestWorker {
  readonly id: string;
  /** Shards this worker runs at the same time. */
  readonly capacity: number;
  runShard(job: ShardJob, opts: { signal: AbortSignal; onLine: (line: string) => void }): Promise<ShardResult>;
}

export class LocalWorker implements TestWorker {
  readonly id = 'local';
  readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = Math.max(1, capacity);
  }

  runShard(job: ShardJob, opts: { signal: AbortSignal; onLine: (line: string) => void }): Promise<ShardResult> {
    return runPlaywrightShard({ ...job, worker: this.id }, opts);
  }
}

export interface TestRunRequest {
  testRunId: number;
  /** Checkout of the task branch (the task worktree for local runs). */
  cwd: string;
  shards: number;
  extraArgs: string[];
  installCommand: string | null;
  commitSha: string | null;
  signal: AbortSignal;
  onLine: (line: string) => void;
}

/**
 * Splits a test run into Playwright shards, hands them to workers as capacity frees up,
 * then merges the shard reports into one board payload and one HTML report.
 */
export class TestCoordinator {
  private readonly workers: TestWorker[];
  private readonly basePort: number;

  constructor(workers: TestWorker[], basePort = 4400) {
    if (!workers.length) throw new Error('at least one test worker is required');
    this.workers = workers;
    this.basePort = basePort;
  }

  async run(req: TestRunRequest): Promise<{ report: TestReportPayload; results: ShardResult[] }> {
    const started = Date.now();
    const runDir = resolve(TEST_RUNS_DIR, String(req.testRunId));
    rmSync(runDir, { recursive: true, force: true });
    mkdirSync(runDir, { recursive: true });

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

    const total = Math.max(1, req.shards);
    const pending: ShardSpec[] = Array.from({ length: total }, (_, i) => ({ index: i + 1, total }));
    const results: ShardResult[] = [];

    // Each worker pulls shards while it has free capacity: a simple work queue that keeps
    // a fast machine busy instead of splitting shards up front.
    const lanes = this.workers.flatMap((w) => Array.from({ length: w.capacity }, () => w));
    await Promise.all(
      lanes.map(async (worker) => {
        for (let shard = pending.shift(); shard; shard = pending.shift()) {
          if (req.signal.aborted) return;
          req.onLine(`[shard ${shard.index}/${total}] started on ${worker.id}`);
          const result = await worker.runShard(
            {
              cwd: req.cwd,
              shard,
              outDir: resolve(runDir, `shard-${shard.index}`),
              extraArgs: req.extraArgs,
              basePort: this.basePort,
              worker: worker.id,
            },
            { signal: req.signal, onLine: (l) => req.onLine(`[shard ${shard!.index}] ${l}`) },
          );
          req.onLine(
            `[shard ${shard.index}/${total}] ${result.status}: ${result.passed} passed, ${result.failed} failed, ` +
              `${result.flaky} flaky, ${result.skipped} skipped in ${(result.durationMs / 1000).toFixed(1)}s`,
          );
          results.push(result);
        }
      }),
    );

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

  private failedSetup(req: TestRunRequest, started: number, error: string) {
    const report = mergeShardResults([], { wallMs: Date.now() - started, reportUrl: null, commitSha: req.commitSha });
    report.status = 'error';
    report.error = error;
    return { report, results: [] as ShardResult[] };
  }
}
