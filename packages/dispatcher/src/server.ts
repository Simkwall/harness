import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { describeEvent } from './agent-runner.ts';
import type { Bus } from './bus.ts';
import type { Store } from './db.ts';
import type { Dispatcher } from './dispatcher.ts';
import type { Governor } from './governor.ts';
import { HARNESS_ROOT, TEST_RUNS_DIR } from './paths.ts';
import { branchExists, isGitRepo } from './slots.ts';
import type { WorkerHub } from './worker-hub.ts';

const WEB_DIR = resolve(HARNESS_ROOT, 'packages', 'web', 'public');
const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};
const MAX_BODY = 1_000_000;

interface Deps {
  store: Store;
  bus: Bus;
  governor: Governor;
  dispatcher: Dispatcher;
  hub: WorkerHub;
  host: string;
  port: number;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Dispatcher web API. Listens on localhost only and has no auth, so it also rejects
 * cross-origin POSTs (another site in the browser must not be able to drive the queue).
 */
export function startServer(d: Deps): Server {
  const allowedOrigins = new Set([`http://${d.host}:${d.port}`, `http://localhost:${d.port}`, `http://127.0.0.1:${d.port}`]);

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${d.host}:${d.port}`);
      if (req.method === 'POST') {
        const origin = req.headers.origin;
        if (origin && !allowedOrigins.has(origin)) throw new HttpError(403, 'cross-origin request refused');
      }
      await route(d, req, res, url);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 400;
      sendJson(res, status, { error: (err as Error).message });
    }
  });
  server.listen(d.port, d.host);
  return server;
}

async function route(d: Deps, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const { pathname } = url;
  const m = req.method ?? 'GET';

  if (m === 'GET' && STATIC[pathname]) {
    const s = STATIC[pathname];
    const body = await readFile(resolve(WEB_DIR, s.file));
    res.writeHead(200, { 'content-type': s.type, 'cache-control': 'no-store' });
    res.end(body);
    return;
  }

  if (m === 'GET' && pathname === '/api/events') return sse(d, req, res);

  if (m === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, {
      projects: d.store.listProjects(),
      tasks: d.store.listTasks(),
      governor: d.governor.state(),
      running: d.dispatcher.runningCount(),
      workers: d.dispatcher.pool.info(),
    });
  }

  // Connection details for the laptop. The UI is localhost-only, so showing the token here is fine.
  if (m === 'GET' && pathname === '/api/workers') {
    return sendJson(res, 200, { workers: d.dispatcher.pool.info(), token: d.hub.token(), urls: d.hub.urls(), lan: d.hub.host !== '127.0.0.1' });
  }
  if (m === 'POST' && pathname === '/api/workers/rotate-token') {
    d.hub.rotateToken();
    return sendJson(res, 200, { token: d.hub.token() });
  }

  if (m === 'POST' && pathname === '/api/projects') {
    const b = await body(req);
    const name = String(b.name ?? '').trim();
    const repoPath = String(b.repoPath ?? '').trim();
    const baseBranch = String(b.baseBranch ?? 'main').trim() || 'main';
    if (!name || !repoPath) throw new Error('name and repoPath are required');
    if (!isGitRepo(repoPath)) throw new Error(`${repoPath} is not a git repository`);
    if (!branchExists(repoPath, baseBranch)) throw new Error(`branch ${baseBranch} not found in ${repoPath}`);
    return sendJson(res, 201, d.store.ensureProject(name, repoPath, baseBranch));
  }

  const pm = pathname.match(/^\/api\/projects\/(\d+)$/);
  if (m === 'POST' && pm) {
    const b = await body(req);
    const opt = <T>(k: string, f: (v: unknown) => T): T | undefined => (b[k] === undefined ? undefined : f(b[k]));
    return sendJson(
      res,
      200,
      d.store.updateProject(Number(pm[1]), {
        reviewEnabled: opt('reviewEnabled', Boolean),
        maxReviewRounds: opt('maxReviewRounds', Number),
        testEnabled: opt('testEnabled', Boolean),
        testShards: opt('testShards', Number),
        testInstall: opt('testInstall', (v) => (v === null ? null : String(v))),
        testArgs: opt('testArgs', (v) => (v === null ? null : String(v))),
      }),
    );
  }

  const rm = pathname.match(/^\/reports\/(\d+)\/(.*)$/);
  if (m === 'GET' && rm) return serveReport(res, rm[1]!, rm[2] || 'index.html');

  // Agent-facing board API, used by the blackboard MCP server. Authorized by the per-run token.
  if (pathname === '/api/agent/board') {
    let grant;
    try {
      grant = d.dispatcher.grantFor(header(req, 'x-harness-token'));
    } catch (err) {
      throw new HttpError(401, (err as Error).message);
    }
    if (m === 'GET') return sendJson(res, 200, d.dispatcher.boardView(grant));
    if (m === 'POST') {
      const b = await body(req);
      return sendJson(res, 201, d.dispatcher.agentPost(grant, b.kind, b.payload));
    }
  }

  if (m === 'POST' && pathname === '/api/tasks') {
    const b = await body(req);
    return sendJson(res, 201, d.dispatcher.createTask(Number(b.projectId), String(b.title ?? ''), String(b.prompt ?? '')));
  }

  if (m === 'POST' && pathname === '/api/governor/pause') {
    d.governor.pauseManually();
    return sendJson(res, 200, d.governor.state());
  }
  if (m === 'POST' && pathname === '/api/governor/resume') {
    d.governor.resume();
    d.dispatcher.tick();
    return sendJson(res, 200, d.governor.state());
  }

  const tm = pathname.match(/^\/api\/tasks\/(\d+)(?:\/(\w+))?$/);
  if (tm) {
    const id = Number(tm[1]);
    const action = tm[2];
    if (m === 'GET' && !action) {
      const task = d.store.getTask(id);
      if (!task) throw new HttpError(404, `task ${id} not found`);
      const runs = d.store.runsForTask(id).map((r) => ({
        ...r,
        lines: d.store.eventsForRun(r.id).map(describeEvent),
      }));
      return sendJson(res, 200, { task, runs, board: d.store.boardForTask(id) });
    }
    if (m === 'GET' && action === 'diff') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(d.dispatcher.diff(id));
      return;
    }
    if (m === 'POST') {
      const b = await body(req);
      switch (action) {
        case 'approve':
          return sendJson(res, 200, d.dispatcher.approve(id));
        case 'reject':
          return sendJson(res, 200, d.dispatcher.reject(id));
        case 'retry':
          return sendJson(res, 200, d.dispatcher.retry(id, String(b.feedback ?? '')));
        case 'cancel':
          return sendJson(res, 200, d.dispatcher.cancel(id));
      }
    }
  }

  throw new HttpError(404, `no route for ${m} ${pathname}`);
}

function sse(d: Deps, req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  });
  res.write(': connected\n\n');
  const unsubscribe = d.bus.subscribe((msg) => res.write(`data: ${JSON.stringify(msg)}\n\n`));
  const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
  req.on('close', () => {
    clearInterval(ping);
    unsubscribe();
  });
}

const REPORT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.webm': 'video/webm',
  '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

/** Serves a merged Playwright HTML report; paths are confined to that run's html directory. */
async function serveReport(res: ServerResponse, runId: string, rel: string): Promise<void> {
  const root = resolve(TEST_RUNS_DIR, runId, 'html');
  const file = resolve(root, decodeURIComponent(rel));
  if (file !== root && !file.startsWith(root + sep)) throw new HttpError(403, 'outside report directory');
  try {
    const data = await readFile(file);
    res.writeHead(200, {
      'content-type': REPORT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(data);
  } catch {
    throw new HttpError(404, 'report file not found');
  }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new Error('body must be JSON');
  }
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}
