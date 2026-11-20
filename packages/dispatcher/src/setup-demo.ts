// Creates the demo-web project (examples/demo-web) as its own git repo under .harness/ and
// registers it with E2E tests on, so the test pipeline can be tried without a real project.
//
//   npm run demo:setup        (the dispatcher may be running; it reads projects from the DB)

import { cpSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Store } from './db.ts';
import { git } from './git.ts';
import { DB_FILE, HARNESS_ROOT, STATE_DIR } from './paths.ts';

const source = resolve(HARNESS_ROOT, 'examples', 'demo-web');
const target = resolve(STATE_DIR, 'demo-web');

if (!existsSync(resolve(target, '.git'))) {
  cpSync(source, target, {
    recursive: true,
    filter: (src) => !/[\\/](node_modules|test-results|playwright-report|blob-report)([\\/]|$)/.test(src),
  });
  git(target, ['init', '-b', 'main']);
  git(target, ['add', '-A']);
  git(target, ['commit', '-m', 'demo-web: initial import']);
  console.log(`created ${target}`);
} else {
  console.log(`exists  ${target}`);
}

const store = new Store(DB_FILE);
const p = store.ensureProject('demo-web', target, 'main');
const updated = store.updateProject(p.id, { testEnabled: true, testShards: 2, reviewEnabled: true, maxReviewRounds: 2 });
store.close();
console.log(`project #${updated.id} demo-web: tests on (${updated.testShards} shards), review on`);
