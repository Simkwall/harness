// Dispatcher entry point: queue + governor + web UI.
//
//   npm start                    # http://127.0.0.1:4317
//   npm start -- --port 5000
//   npm start -- --lan           # let test workers on the LAN (the laptop) connect on port 4318

import { parseArgs } from 'node:util';
import { Bus } from './bus.ts';
import { Store } from './db.ts';
import { Dispatcher } from './dispatcher.ts';
import { Governor } from './governor.ts';
import { DB_FILE, SANDBOX_REPO } from './paths.ts';
import { startServer } from './server.ts';
import { ensureSandboxRepo } from './slots.ts';
import { LOCAL_TEST_CAPACITY } from './config.ts';
import { LocalWorker, WorkerPool } from './test-coordinator.ts';
import { WorkerHub } from './worker-hub.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4317' },
    host: { type: 'string', default: '127.0.0.1' },
    'workers-port': { type: 'string', default: '4318' },
    lan: { type: 'boolean', default: process.env.HARNESS_LAN === '1' },
  },
});
const port = Number(values.port);
const host = values.host;

const store = new Store(DB_FILE);
const bus = new Bus();
const governor = new Governor(store, bus);

// A built-in throwaway project so the harness can be tried without touching a real repo.
ensureSandboxRepo(SANDBOX_REPO);
store.ensureProject('sandbox', SANDBOX_REPO, 'main');

// Test machines: this PC plus any worker that connects to the hub (the laptop).
const pool = new WorkerPool(LOCAL_TEST_CAPACITY > 0 ? [new LocalWorker(LOCAL_TEST_CAPACITY)] : []);
const hub = new WorkerHub({ store, bus, pool, host: values.lan ? '0.0.0.0' : '127.0.0.1', port: Number(values['workers-port']) });
const hubServer = hub.start();
hubServer.on('listening', () => console.log(`[harness] test workers: ${hub.urls().join(', ')}${values.lan ? '' : ' (localhost only, start with --lan for the laptop)'}`));
hubServer.on('error', (err) => console.error(`[harness] worker listener error: ${err.message}`));

const dispatcher = new Dispatcher({ store, bus, governor, pool, apiUrl: `http://${host}:${port}` });
dispatcher.start();
const server = startServer({ store, bus, governor, dispatcher, hub, host, port });

server.on('listening', () => console.log(`[harness] dispatcher UI: http://${host}:${port}`));
server.on('error', (err) => {
  console.error(`[harness] server error: ${err.message}`);
  process.exit(1);
});

function shutdown(): void {
  console.log('[harness] shutting down, cancelling running agents');
  dispatcher.stop();
  hub.stop();
  server.close();
  setTimeout(() => process.exit(0), 500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
