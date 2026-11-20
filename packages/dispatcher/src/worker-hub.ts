// Remote test workers (the laptop): a separate listener that is the only part of the harness
// reachable from the LAN. It speaks the worker protocol over WebSocket and serves two files per
// shard: the git bundle with the commit under test, and the shard's uploaded blob report.
// Every request is authorized by the shared worker token; the dispatcher UI stays on localhost.

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FromWorker, ShardResult, ToWorker, WorkerInfo } from '@harness/core';
import { WORKER_PROTOCOL } from '@harness/core';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Bus } from './bus.ts';
import type { Store } from './db.ts';
import { git } from './git.ts';
import { TEST_RUNS_DIR } from './paths.ts';
import { errorShard, type ShardTask, type TestWorker, type WorkerPool, WorkerLostError } from './test-coordinator.ts';

const HEARTBEAT_MS = 10_000;
/** No message for this long and the worker is considered gone; its shards are reassigned. */
const DEAD_AFTER_MS = 35_000;
const HELLO_TIMEOUT_MS = 5_000;
const MAX_BLOB = 500 * 1024 * 1024;
const CANCEL_GRACE_MS = 15_000;

interface PendingJob {
  task: ShardTask;
  resolve: (r: ShardResult) => void;
  reject: (e: Error) => void;
  onLine: (line: string) => void;
  blobFile: string;
  cancelTimer: NodeJS.Timeout | null;
}

/** Dispatcher-side handle of one connected worker machine. */
export class RemoteWorker implements TestWorker {
  readonly id: string;
  readonly name: string;
  readonly capacity: number;
  readonly platform: string;
  readonly address: string | null;
  private readonly socket: WebSocket;
  private readonly hub: WorkerHub;
  private readonly connectedAt = new Date().toISOString();
  lastSeen = Date.now();
  readonly jobs = new Map<string, PendingJob>();

  constructor(o: { socket: WebSocket; hub: WorkerHub; name: string; capacity: number; platform: string; address: string | null }) {
    this.id = `remote-${randomUUID().slice(0, 8)}`;
    this.socket = o.socket;
    this.hub = o.hub;
    this.name = o.name;
    this.capacity = Math.max(0, Math.min(16, Math.floor(o.capacity)));
    this.platform = o.platform;
    this.address = o.address;
  }

  info(): WorkerInfo {
    return {
      id: this.id,
      name: this.name,
      kind: 'remote',
      capacity: this.capacity,
      active: this.jobs.size,
      address: this.address,
      connectedAt: this.connectedAt,
      lastSeen: new Date(this.lastSeen).toISOString(),
      platform: this.platform,
    };
  }

  send(msg: ToWorker): void {
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(JSON.stringify(msg));
  }

  runShard(task: ShardTask, opts: { signal: AbortSignal; onLine: (line: string) => void }): Promise<ShardResult> {
    const jobId = randomUUID();
    this.hub.offerBundle(task.run.testRunId, task.cwd, task.run.branch);
    mkdirSync(task.outDir, { recursive: true });
    const blobFile = resolve(task.outDir, `report-${task.shard.index}-of-${task.shard.total}.zip`);

    return new Promise<ShardResult>((resolvePromise, rejectPromise) => {
      const job: PendingJob = { task, resolve: resolvePromise, reject: rejectPromise, onLine: opts.onLine, blobFile, cancelTimer: null };
      this.jobs.set(jobId, job);
      const onAbort = () => {
        this.send({ type: 'cancel', jobId });
        // The worker answers with a 'cancelled' result; if it never does, give up on it.
        job.cancelTimer = setTimeout(() => this.settle(jobId, errorShard(task.shard, this.name, 'cancelled')), CANCEL_GRACE_MS);
      };
      if (opts.signal.aborted) {
        this.jobs.delete(jobId);
        return resolvePromise(errorShard(task.shard, this.name, 'cancelled'));
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => opts.signal.removeEventListener('abort', onAbort);
      job.resolve = (r) => (cleanup(), resolvePromise(r));
      job.reject = (e) => (cleanup(), rejectPromise(e));

      this.send({
        type: 'job',
        job: {
          jobId,
          testRunId: task.run.testRunId,
          projectId: task.run.projectId,
          projectName: task.run.projectName,
          branch: task.run.branch,
          commitSha: task.run.commitSha,
          shard: task.shard,
          extraArgs: task.extraArgs,
          basePort: task.basePort,
          installCommand: task.run.installCommand,
          timeoutMs: task.timeoutMs ?? 30 * 60_000,
        },
      });
    });
  }

  handle(msg: FromWorker): void {
    this.lastSeen = Date.now();
    switch (msg.type) {
      case 'log':
        this.jobs.get(msg.jobId)?.onLine(`(${this.name}) ${msg.line}`);
        return;
      case 'result': {
        const job = this.jobs.get(msg.jobId);
        if (!job) return;
        const r = msg.result;
        this.settle(msg.jobId, {
          ...r,
          shard: job.task.shard,
          worker: this.name,
          blobFile: existsSync(job.blobFile) && statSync(job.blobFile).size > 0 ? job.blobFile : null,
        });
        return;
      }
    }
  }

  blobTarget(jobId: string): string | null {
    return this.jobs.get(jobId)?.blobFile ?? null;
  }

  /** The connection is gone: every shard still running here goes back to the coordinator. */
  lost(reason: string): void {
    for (const [id, job] of this.jobs) {
      if (job.cancelTimer) clearTimeout(job.cancelTimer);
      this.jobs.delete(id);
      job.reject(new WorkerLostError(reason));
    }
  }

  close(reason: string): void {
    this.socket.terminate();
    this.lost(reason);
  }

  private settle(jobId: string, result: ShardResult): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    if (job.cancelTimer) clearTimeout(job.cancelTimer);
    this.jobs.delete(jobId);
    job.resolve(result);
  }
}

export interface WorkerHubOptions {
  store: Store;
  bus: Bus;
  pool: WorkerPool;
  host: string;
  port: number;
}

export class WorkerHub {
  readonly host: string;
  readonly port: number;
  private readonly store: Store;
  private readonly bus: Bus;
  private readonly pool: WorkerPool;
  private readonly remotes = new Map<string, RemoteWorker>();
  /** testRunId -> where to build its bundle from; bundles are built on first download. */
  private readonly bundleSources = new Map<number, { cwd: string; branch: string }>();
  private readonly bundles = new Map<number, Promise<string>>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  private server: Server | null = null;
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(o: WorkerHubOptions) {
    this.store = o.store;
    this.bus = o.bus;
    this.pool = o.pool;
    this.host = o.host;
    this.port = o.port;
    this.pool.onChange(() => this.bus.emit({ kind: 'workers', workers: this.pool.info() }));
  }

  /** Shared secret for workers, generated once and kept in the state DB. */
  token(): string {
    let t = this.store.getKv<string>('workers.token')?.value;
    if (!t) {
      t = randomBytes(24).toString('base64url');
      this.store.setKv('workers.token', t);
    }
    return t;
  }

  rotateToken(): string {
    this.store.setKv('workers.token', randomBytes(24).toString('base64url'));
    for (const r of this.remotes.values()) r.close('token rotated');
    return this.token();
  }

  /** Addresses the laptop can use to reach this PC. */
  urls(): string[] {
    if (this.host !== '0.0.0.0' && this.host !== '::') return [`http://${this.host}:${this.port}`];
    const out: string[] = [];
    for (const list of Object.values(networkInterfaces())) {
      for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(`http://${a.address}:${this.port}`);
    }
    // Home-network addresses first: VPN adapters (Radmin, Hamachi…) use public-looking ranges.
    const lan = (u: string) => /\/\/(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u);
    out.sort((a, b) => Number(lan(b)) - Number(lan(a)));
    return out.length ? out : [`http://127.0.0.1:${this.port}`];
  }

  start(): Server {
    const server = createServer((req, res) => {
      this.route(req, res).catch((err: Error & { status?: number }) => {
        if (!res.headersSent) res.writeHead(err.status ?? 400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(err.message);
      });
    });
    server.on('upgrade', (req, socket, head) => {
      if (new URL(req.url ?? '/', 'http://x').pathname !== '/worker/ws') return socket.destroy();
      this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, req));
    });
    server.listen(this.port, this.host);
    this.server = server;
    this.heartbeat = setInterval(() => this.beat(), HEARTBEAT_MS);
    return server;
  }

  stop(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const r of this.remotes.values()) r.close('dispatcher stopping');
    this.server?.close();
  }

  offerBundle(testRunId: number, cwd: string, branch: string): void {
    this.bundleSources.set(testRunId, { cwd, branch });
  }

  // ---- WebSocket ----

  private accept(ws: WebSocket, req: IncomingMessage): void {
    const address = req.socket.remoteAddress?.replace(/^::ffff:/, '') ?? null;
    let worker: RemoteWorker | null = null;
    const helloTimer = setTimeout(() => ws.close(4001, 'hello expected'), HELLO_TIMEOUT_MS);

    ws.on('message', (data) => {
      let msg: FromWorker;
      try {
        msg = JSON.parse(String(data)) as FromWorker;
      } catch {
        return ws.close(4002, 'bad message');
      }
      if (!worker) {
        if (msg.type !== 'hello' || !this.tokenOk(msg.token)) return ws.close(4003, 'bad token');
        if (msg.protocol !== WORKER_PROTOCOL) return ws.close(4004, `protocol ${WORKER_PROTOCOL} required, update the worker`);
        clearTimeout(helloTimer);
        const name = String(msg.name || address || 'worker').slice(0, 40);
        // A machine that reconnects (Wi-Fi blip) replaces its old connection.
        for (const old of this.remotes.values()) if (old.name === name) this.drop(old, 'replaced by a new connection');
        worker = new RemoteWorker({ socket: ws, hub: this, name, capacity: Number(msg.capacity) || 1, platform: String(msg.platform ?? ''), address });
        this.remotes.set(worker.id, worker);
        worker.send({ type: 'welcome', workerId: worker.id, heartbeatMs: HEARTBEAT_MS });
        console.log(`[workers] ${name} connected from ${address} (capacity ${worker.capacity})`);
        this.pool.add(worker);
        return;
      }
      worker.handle(msg);
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (worker) this.drop(worker, 'disconnected');
    });
    ws.on('error', () => ws.terminate());
  }

  private drop(w: RemoteWorker, reason: string): void {
    if (!this.remotes.delete(w.id)) return;
    console.log(`[workers] ${w.name}: ${reason}`);
    this.pool.remove(w.id);
    w.close(reason);
  }

  private beat(): void {
    const now = Date.now();
    for (const w of [...this.remotes.values()]) {
      if (now - w.lastSeen > DEAD_AFTER_MS) this.drop(w, `no heartbeat for ${Math.round((now - w.lastSeen) / 1000)}s`);
      else w.send({ type: 'ping' });
    }
    if (this.remotes.size) this.pool.changed(); // refresh "last seen" in the UI
  }

  private tokenOk(given: unknown): boolean {
    if (typeof given !== 'string') return false;
    const a = Buffer.from(given);
    const b = Buffer.from(this.token());
    return a.length === b.length && timingSafeEqual(a, b);
  }

  // ---- HTTP: bundle download, blob upload ----

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname } = new URL(req.url ?? '/', 'http://x');
    const token = req.headers['x-worker-token'];
    if (!this.tokenOk(Array.isArray(token) ? token[0] : token)) throw httpError(401, 'bad worker token');

    if (req.method === 'GET' && pathname === '/worker/ping') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      return;
    }

    const bm = pathname.match(/^\/worker\/bundle\/(\d+)$/);
    if (req.method === 'GET' && bm) {
      const file = await this.bundle(Number(bm[1]));
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': statSync(file).size });
      await pipeline(createReadStream(file), res);
      return;
    }

    const um = pathname.match(/^\/worker\/blob\/([\w-]+)$/);
    if (req.method === 'POST' && um) {
      const target = [...this.remotes.values()].map((r) => r.blobTarget(um[1]!)).find(Boolean);
      if (!target) throw httpError(404, 'no such job');
      const size = Number(req.headers['content-length'] ?? 0);
      if (size > MAX_BLOB) throw httpError(413, 'blob too large');
      mkdirSync(dirname(target), { recursive: true });
      await pipeline(req, createWriteStream(target));
      res.writeHead(204).end();
      return;
    }

    throw httpError(404, 'not found');
  }

  /** git bundle of the task branch, built once per test run and shared by its shards. */
  private bundle(testRunId: number): Promise<string> {
    let p = this.bundles.get(testRunId);
    if (!p) {
      const src = this.bundleSources.get(testRunId);
      if (!src) throw httpError(404, `no bundle for test run ${testRunId}`);
      const file = resolve(TEST_RUNS_DIR, String(testRunId), 'repo.bundle');
      p = Promise.resolve().then(() => {
        mkdirSync(dirname(file), { recursive: true });
        git(src.cwd, ['bundle', 'create', file, src.branch]);
        return file;
      });
      p.catch(() => this.bundles.delete(testRunId));
      this.bundles.set(testRunId, p);
      for (const id of this.bundles.keys()) if (id < testRunId - 10) this.bundles.delete(id);
    }
    return p;
  }
}

function httpError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}
