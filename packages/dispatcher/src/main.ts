// Dispatcher entry point: queue + governor + web UI.
//
//   npm start                    # http://127.0.0.1:4317
//   npm start -- --port 5000

import { parseArgs } from 'node:util';
import { Bus } from './bus.ts';
import { Store } from './db.ts';
import { Dispatcher } from './dispatcher.ts';
import { Governor } from './governor.ts';
import { DB_FILE, SANDBOX_REPO } from './paths.ts';
import { startServer } from './server.ts';
import { ensureSandboxRepo } from './slots.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4317' },
    host: { type: 'string', default: '127.0.0.1' },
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

const dispatcher = new Dispatcher({ store, bus, governor, apiUrl: `http://${host}:${port}` });
dispatcher.start();
const server = startServer({ store, bus, governor, dispatcher, host, port });

server.on('listening', () => console.log(`[harness] dispatcher UI: http://${host}:${port}`));
server.on('error', (err) => {
  console.error(`[harness] server error: ${err.message}`);
  process.exit(1);
});

function shutdown(): void {
  console.log('[harness] shutting down, cancelling running agents');
  dispatcher.stop();
  server.close();
  setTimeout(() => process.exit(0), 500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
