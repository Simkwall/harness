import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { Bus } from '../src/bus.ts';
import { Store } from '../src/db.ts';
import { Governor } from '../src/governor.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-gov-'));
let g: Governor;
let store: Store;
let n = 0;

beforeEach(() => {
  store = new Store(join(dir, `state-${n++}.db`));
  g = new Governor(store, new Bus());
});
afterEach(() => store.close());
after(() => rmSync(dir, { recursive: true, force: true }));

const now = Date.UTC(2026, 10, 20, 12, 0, 0);
const reset = Math.floor(now / 1000) + 3600;
const snapshot = (utilization: number, status = 'allowed') => ({
  status,
  unifiedWindows: { five_hour: { utilization, resetsAt: reset, status } },
});

test('allows runs below the threshold', () => {
  g.recordLimits(snapshot(0.5));
  assert.deepEqual(g.canStart(now), { ok: true });
});

test('pauses until the window resets when utilization crosses the threshold', () => {
  g.recordLimits(snapshot(0.9));
  const r = g.canStart(now);
  assert.equal(r.ok, false);
  assert.equal(g.state(now).until, reset * 1000);
  assert.deepEqual(g.canStart(reset * 1000 + 1), { ok: true }, 'stale snapshot after reset is ignored');
});

test('pauses on an actual limit hit', () => {
  g.onRateLimited({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset }, now);
  assert.equal(g.canStart(now).ok, false);
  assert.equal(g.canStart(reset * 1000 + 1).ok, true);
});

test('manual pause holds until resumed', () => {
  g.pauseManually();
  assert.equal(g.canStart(now + 10 * 86_400_000).ok, false);
  g.resume();
  assert.equal(g.canStart(now).ok, true);
});
