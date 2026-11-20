// Playwright adapter: one shard per call, JSON + blob reporters, HTML report merged from blobs.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { basename, resolve } from 'node:path';
import type { ShardResult, ShardSpec, TestFailure, TestReportPayload, TestTiming } from '@harness/core';
import { runProcess } from './process.ts';

export interface ShardJob {
  /** Checkout with dependencies installed. */
  cwd: string;
  shard: ShardSpec;
  /** Where this shard writes results.json, its blob and test artefacts. */
  outDir: string;
  /** Extra `playwright test` arguments from the project settings. */
  extraArgs: string[];
  /** Each shard gets basePort + index, exported as HARNESS_PORT for the app's web server. */
  basePort: number;
  worker: string;
  timeoutMs?: number;
}

export function findPlaywrightCli(cwd: string): string {
  for (const rel of ['node_modules/@playwright/test/cli.js', 'node_modules/playwright/cli.js']) {
    const p = resolve(cwd, rel);
    if (existsSync(p)) return p;
  }
  throw new Error(`Playwright is not installed in ${cwd} (no node_modules/@playwright/test)`);
}

export function shardInvocation(job: ShardJob): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const { index, total } = job.shard;
  return {
    command: process.execPath,
    args: [
      findPlaywrightCli(job.cwd),
      'test',
      `--shard=${index}/${total}`,
      '--reporter=json,blob',
      `--output=${resolve(job.outDir, 'test-results')}`,
      ...job.extraArgs,
    ],
    env: {
      PLAYWRIGHT_JSON_OUTPUT_FILE: resolve(job.outDir, 'results.json'),
      PLAYWRIGHT_BLOB_OUTPUT_FILE: resolve(job.outDir, `report-${index}-of-${total}.zip`),
      HARNESS_SHARD_INDEX: String(index),
      HARNESS_SHARD_TOTAL: String(total),
      HARNESS_PORT: String(job.basePort + index),
      CI: '1',
      FORCE_COLOR: '0',
    },
  };
}

export async function runPlaywrightShard(
  job: ShardJob,
  opts: { signal?: AbortSignal; onLine?: (line: string) => void } = {},
): Promise<ShardResult> {
  mkdirSync(job.outDir, { recursive: true });
  // A web server left over from a crashed run would make Playwright refuse to start.
  const basePort = await freeBasePort(job.basePort, job.shard.index);
  if (basePort !== job.basePort) {
    opts.onLine?.(`port ${job.basePort + job.shard.index} is busy, using ${basePort + job.shard.index}`);
    job = { ...job, basePort };
  }
  let inv;
  try {
    inv = shardInvocation(job);
  } catch (err) {
    return errorResult(job, (err as Error).message, null, 0);
  }
  const r = await runProcess({
    ...inv,
    cwd: job.cwd,
    timeoutMs: job.timeoutMs ?? 30 * 60_000,
    signal: opts.signal,
    onLine: opts.onLine,
  });
  if (r.aborted) return errorResult(job, 'cancelled', r.exitCode, r.durationMs);
  if (r.timedOut) return errorResult(job, `shard timed out after ${job.timeoutMs} ms`, r.exitCode, r.durationMs);

  const jsonFile = resolve(job.outDir, 'results.json');
  if (!existsSync(jsonFile)) {
    return errorResult(job, `Playwright wrote no report (exit ${r.exitCode}).\n${r.tail}`, r.exitCode, r.durationMs);
  }
  const blob = inv.env.PLAYWRIGHT_BLOB_OUTPUT_FILE as string;
  return parsePlaywrightJson(JSON.parse(readFileSync(jsonFile, 'utf8')) as PwReport, {
    shard: job.shard,
    worker: job.worker,
    exitCode: r.exitCode,
    durationMs: r.durationMs,
    blobFile: existsSync(blob) ? blob : null,
    outputTail: r.tail,
  });
}

function portInUse(port: number): Promise<boolean> {
  return new Promise((done) => {
    const s = connect({ port, host: '127.0.0.1' });
    const end = (busy: boolean) => {
      s.destroy();
      done(busy);
    };
    s.once('connect', () => end(true));
    s.once('error', () => end(false));
    s.setTimeout(500, () => end(false));
  });
}

/** basePort, or basePort + k*100 for the first k whose shard port nobody listens on. */
export async function freeBasePort(basePort: number, index: number): Promise<number> {
  for (let k = 0; k < 20; k++) {
    const base = basePort + k * 100;
    if (!(await portInUse(base + index))) return base;
  }
  return basePort;
}

// ---- JSON report parsing ----

interface PwError {
  message?: string;
  stack?: string;
  location?: { file: string; line: number };
}
interface PwTest {
  status: 'expected' | 'unexpected' | 'flaky' | 'skipped';
  results: Array<{ duration: number; status: string; error?: PwError; errors?: PwError[] }>;
}
interface PwSpec {
  title: string;
  file: string;
  line: number;
  tests: PwTest[];
}
interface PwSuite {
  title: string;
  file: string;
  specs?: PwSpec[];
  suites?: PwSuite[];
}
export interface PwReport {
  suites?: PwSuite[];
  errors?: PwError[];
  stats?: { expected: number; unexpected: number; flaky: number; skipped: number; duration: number };
}

const ANSI = /\u001b\[[0-9;]*m/g;
const MAX_ERROR = 1_500;

function clean(s: string | undefined): string {
  const t = (s ?? '').replace(ANSI, '').trim();
  return t.length > MAX_ERROR ? `${t.slice(0, MAX_ERROR)}…` : t;
}

export function parsePlaywrightJson(
  report: PwReport,
  meta: { shard: ShardSpec; worker: string; exitCode: number | null; durationMs: number; blobFile: string | null; outputTail?: string },
): ShardResult {
  const failures: TestFailure[] = [];
  const tests: TestTiming[] = [];

  // Top-level suites are files (title = file name) and stay out of test titles;
  // nested suites are describe() blocks and become title prefixes.
  const walk = (suite: PwSuite, parents: string[], isFile: boolean) => {
    const here = isFile || !suite.title ? parents : [...parents, suite.title];
    for (const spec of suite.specs ?? []) {
      const title = [...here, spec.title].join(' › ');
      for (const t of spec.tests) {
        const last = t.results.at(-1);
        tests.push({
          file: spec.file,
          title,
          durationMs: t.results.reduce((sum, r) => sum + (r.duration ?? 0), 0),
          status: t.status,
        });
        if (t.status === 'unexpected') {
          const err = last?.error ?? last?.errors?.[0];
          failures.push({ title, file: spec.file, line: spec.line, error: clean(err?.message ?? err?.stack ?? last?.status) });
        }
      }
    }
    for (const child of suite.suites ?? []) walk(child, here, false);
  };
  for (const s of report.suites ?? []) walk(s, [], true);

  const stats = report.stats ?? { expected: 0, unexpected: failures.length, flaky: 0, skipped: 0, duration: 0 };
  const total = stats.expected + stats.unexpected + stats.flaky + stats.skipped;
  const globalErrors = (report.errors ?? []).map((e) => clean(e.message ?? e.stack));
  const noTests = globalErrors.length > 0 && globalErrors.every((e) => /no tests found/i.test(e));

  let status: ShardResult['status'] = 'passed';
  let error: string | undefined;
  if (stats.unexpected > 0) status = 'failed';
  else if (globalErrors.length && !noTests) {
    status = 'error';
    error = globalErrors.join('\n');
  } else if (meta.exitCode !== 0 && !noTests && total === 0) {
    status = 'error';
    error = `Playwright exited with ${meta.exitCode} and ran no tests.\n${meta.outputTail ?? ''}`.trim();
  }

  return {
    shard: meta.shard,
    worker: meta.worker,
    status,
    exitCode: meta.exitCode,
    durationMs: meta.durationMs,
    total,
    passed: stats.expected,
    failed: stats.unexpected,
    flaky: stats.flaky,
    skipped: stats.skipped,
    failures,
    tests,
    blobFile: meta.blobFile,
    ...(error ? { error } : {}),
  };
}

function errorResult(job: ShardJob, error: string, exitCode: number | null, durationMs: number): ShardResult {
  return {
    shard: job.shard,
    worker: job.worker,
    status: 'error',
    exitCode,
    durationMs,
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

// ---- merging ----

export function mergeShardResults(
  results: ShardResult[],
  meta: { wallMs: number; reportUrl: string | null; commitSha: string | null },
): TestReportPayload {
  const sum = (k: 'total' | 'passed' | 'failed' | 'flaky' | 'skipped') => results.reduce((n, r) => n + r[k], 0);
  const errors = results.filter((r) => r.status === 'error');
  const status: TestReportPayload['status'] = errors.length ? 'error' : results.some((r) => r.status === 'failed') ? 'failed' : 'passed';
  return {
    status,
    total: sum('total'),
    passed: sum('passed'),
    failed: sum('failed'),
    flaky: sum('flaky'),
    skipped: sum('skipped'),
    durationMs: meta.wallMs,
    shards: results
      .map((r) => ({
        index: r.shard.index,
        total: r.shard.total,
        worker: r.worker,
        status: r.status,
        durationMs: r.durationMs,
        tests: r.total,
        ...(r.error ? { error: r.error.slice(0, 2_000) } : {}),
      }))
      .sort((a, b) => a.index - b.index),
    failures: results.flatMap((r) => r.failures).slice(0, 50),
    reportUrl: meta.reportUrl,
    commitSha: meta.commitSha,
    ...(errors.length ? { error: errors.map((r) => `shard ${r.shard.index}: ${r.error}`).join('\n').slice(0, 4_000) } : {}),
  };
}

/** Merges shard blobs into one HTML report. Returns the report directory, or null if nothing to merge. */
export async function mergeHtmlReport(opts: {
  cwd: string;
  blobFiles: string[];
  workDir: string;
  htmlDir: string;
  onLine?: (line: string) => void;
}): Promise<string | null> {
  const blobs = opts.blobFiles.filter((f) => existsSync(f));
  if (!blobs.length) return null;
  const blobDir = resolve(opts.workDir, 'all-blobs');
  mkdirSync(blobDir, { recursive: true });
  for (const f of blobs) copyFileSync(f, resolve(blobDir, basename(f)));
  const merge = (extra: string[]) =>
    runProcess({
      command: process.execPath,
      args: [findPlaywrightCli(opts.cwd), 'merge-reports', '--reporter=html', ...extra, blobDir],
      cwd: opts.cwd,
      env: { PLAYWRIGHT_HTML_OUTPUT_DIR: opts.htmlDir, PLAYWRIGHT_HTML_OPEN: 'never', FORCE_COLOR: '0' },
      timeoutMs: 5 * 60_000,
      onLine: opts.onLine,
    });
  let r = await merge([]);
  if (r.exitCode !== 0) {
    // Shards from different machines carry different absolute test dirs; Playwright refuses to
    // merge them unless a merge config names one testDir. Use the one inside this checkout.
    const testDir = pickMergeTestDir(r.tail, opts.cwd);
    if (testDir) {
      const config = resolve(opts.workDir, 'merge.config.mjs');
      writeFileSync(config, `export default { testDir: ${JSON.stringify(testDir)} };\n`);
      r = await merge([`--config=${config}`]);
    }
  }
  return r.exitCode === 0 && existsSync(resolve(opts.htmlDir, 'index.html')) ? opts.htmlDir : null;
}

/** From Playwright's "Found directories:" error, the test dir that belongs to the local checkout. */
export function pickMergeTestDir(output: string, cwd: string): string | null {
  const at = output.indexOf('Found directories:');
  if (at < 0) return null;
  const dirs = output
    .slice(at)
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => /^([a-zA-Z]:[\\/]|\/)/.test(l));
  const root = resolve(cwd).toLowerCase();
  return dirs.find((d) => resolve(d).toLowerCase().startsWith(root)) ?? dirs[0] ?? null;
}
