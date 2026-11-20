// Test worker for the pool: connects to the dispatcher's worker listener, takes Playwright shards,
// runs them in a local checkout of the commit under test and sends back results and blob reports.
//
//   npm run worker -- --url http://192.168.1.10:4318 --token <token> --name laptop --capacity 2
//
// Settings can also live in .harness-worker/config.json (written by setup.ps1). Runs until stopped
// and reconnects on its own after network drops or dispatcher restarts.

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { FromWorker, RemoteShardJob, ShardResult, ToWorker } from '@harness/core';
import { WORKER_PROTOCOL } from '@harness/core';
import { runPlaywrightShard } from '@harness/runners';
import { Checkouts } from './checkout.ts';

const HARNESS_ROOT = resolve(import.meta.dirname, '..', '..', '..');

interface Config {
  url: string;
  token: string;
  name: string;
  capacity: number;
  dir: string;
  browsers: string[];
}

function loadConfig(): Config {
  const { values } = parseArgs({
    options: {
      url: { type: 'string' },
      token: { type: 'string' },
      name: { type: 'string' },
      capacity: { type: 'string' },
      dir: { type: 'string' },
      browsers: { type: 'string' },
      config: { type: 'string' },
    },
  });
  const dir = resolve(values.dir ?? process.env.HARNESS_WORKER_DIR ?? resolve(HARNESS_ROOT, '.harness-worker'));
  const file = resolve(values.config ?? resolve(dir, 'config.json'));
  // Windows PowerShell 5.1 writes UTF-8 with a BOM, which JSON.parse rejects.
  const fromFile = existsSync(file)
    ? (JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')) as Partial<Record<keyof Config, unknown>>)
    : {};
  const pick = (k: keyof Config, env: string) => values[k as keyof typeof values] ?? process.env[env] ?? (fromFile[k] as string | undefined);

  const url = String(pick('url', 'HARNESS_DISPATCHER') ?? '').replace(/\/+$/, '');
  const token = String(pick('token', 'HARNESS_WORKER_TOKEN') ?? '');
  if (!/^https?:\/\//.test(url) || !token) {
    console.error('worker: --url http://<pc>:4318 and --token are required (or .harness-worker/config.json)');
    process.exit(2);
  }
  const browsers = String(pick('browsers', 'HARNESS_BROWSERS') ?? 'chromium');
  return {
    url,
    token,
    name: String(pick('name', 'HARNESS_WORKER_NAME') ?? hostname()),
    capacity: Math.max(1, Number(pick('capacity', 'HARNESS_WORKER_CAPACITY') ?? 2) || 1),
    dir,
    browsers: browsers === 'none' ? [] : browsers.split(/[,\s]+/).filter(Boolean),
  };
}

const cfg = loadConfig();
const checkouts = new Checkouts({ root: cfg.dir, dispatcherUrl: cfg.url, token: cfg.token, browsers: cfg.browsers });
const jobs = new Map<string, AbortController>();

const log = (s: string) => console.log(`${new Date().toLocaleTimeString()} ${s}`);

function errorResult(job: RemoteShardJob, error: string): ShardResult {
  return {
    shard: job.shard,
    worker: cfg.name,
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

async function runJob(job: RemoteShardJob, send: (m: FromWorker) => void): Promise<void> {
  const ac = new AbortController();
  jobs.set(job.jobId, ac);
  const tag = `[${job.projectName} #${job.testRunId} shard ${job.shard.index}/${job.shard.total}]`;
  const line = (l: string) => {
    log(`${tag} ${l}`);
    send({ type: 'log', jobId: job.jobId, line: l });
  };
  const outDir = resolve(cfg.dir, 'out', job.jobId);
  let result: ShardResult;
  let release = () => {};
  try {
    line('preparing checkout');
    const co = await checkouts.acquire(job, ac.signal, line);
    release = co.release;
    line('running');
    result = await runPlaywrightShard(
      { cwd: co.dir, shard: job.shard, outDir, extraArgs: job.extraArgs, basePort: job.basePort, worker: cfg.name, timeoutMs: job.timeoutMs },
      { signal: ac.signal, onLine: line },
    );
    if (result.blobFile && !ac.signal.aborted) {
      const res = await fetch(`${cfg.url}/worker/blob/${job.jobId}`, {
        method: 'POST',
        headers: { 'x-worker-token': cfg.token, 'content-type': 'application/zip' },
        body: readFileSync(result.blobFile),
        signal: ac.signal,
      });
      if (!res.ok) line(`blob upload failed: ${res.status}`);
    }
  } catch (err) {
    result = errorResult(job, ac.signal.aborted ? 'cancelled' : (err as Error).message);
  } finally {
    release();
    jobs.delete(job.jobId);
  }
  line(`${result.status}: ${result.passed} passed, ${result.failed} failed in ${(result.durationMs / 1000).toFixed(1)}s`);
  send({ type: 'result', jobId: job.jobId, result: { ...result, blobFile: null } });
  rmSync(outDir, { recursive: true, force: true });
}

/** One connection; resolves when it closes. */
function session(): Promise<{ welcomed: boolean; code: number; reason: string }> {
  return new Promise((done) => {
    const wsUrl = `${cfg.url.replace(/^http/, 'ws')}/worker/ws`;
    const ws = new WebSocket(wsUrl);
    let welcomed = false;
    let watchdog: NodeJS.Timeout | null = null;
    const send = (m: FromWorker) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
    };
    const alive = (ms: number) => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => ws.close(4000, 'no heartbeat'), ms);
    };

    ws.addEventListener('open', () => {
      send({ type: 'hello', token: cfg.token, name: cfg.name, capacity: cfg.capacity, protocol: WORKER_PROTOCOL, platform: `${process.platform} node ${process.version}` });
      alive(15_000);
    });
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as ToWorker;
      switch (msg.type) {
        case 'welcome':
          welcomed = true;
          log(`connected to ${cfg.url} as ${cfg.name} (capacity ${cfg.capacity})`);
          alive(msg.heartbeatMs * 3.5);
          return;
        case 'ping':
          send({ type: 'pong' });
          alive(35_000);
          return;
        case 'job':
          void runJob(msg.job, send);
          return;
        case 'cancel':
          jobs.get(msg.jobId)?.abort();
          return;
      }
    });
    ws.addEventListener('close', (ev) => {
      if (watchdog) clearTimeout(watchdog);
      // The dispatcher reassigns these shards; stop them here.
      for (const ac of jobs.values()) ac.abort();
      done({ welcomed, code: ev.code, reason: ev.reason });
    });
    ws.addEventListener('error', () => {
      /* followed by close */
    });
  });
}

async function main(): Promise<void> {
  log(`harness worker ${cfg.name}: dispatcher ${cfg.url}, capacity ${cfg.capacity}, dir ${cfg.dir}`);
  let delay = 1_000;
  let stopping = false;
  const stop = () => {
    stopping = true;
    for (const ac of jobs.values()) ac.abort();
    setTimeout(() => process.exit(0), 1_000);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  while (!stopping) {
    const r = await session();
    if (stopping) break;
    if (r.welcomed) delay = 1_000;
    if (r.code === 4003) {
      log('dispatcher refused the token: update it in .harness-worker/config.json (UI -> Воркеры)');
      delay = 60_000;
    } else if (r.code === 4004) {
      log(`dispatcher: ${r.reason}`);
      delay = 60_000;
    } else {
      log(`disconnected (${r.code}${r.reason ? ` ${r.reason}` : ''}), retrying in ${delay / 1000}s`);
    }
    await new Promise((res) => setTimeout(res, delay));
    delay = Math.min(delay * 2, 30_000);
  }
}

void main();
