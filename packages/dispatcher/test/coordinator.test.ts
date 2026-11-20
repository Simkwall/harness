import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ShardResult, WorkerInfo } from '@harness/core';
import { errorShard, TestCoordinator, type ShardTask, type TestRunRequest, type TestWorker, WorkerLostError, WorkerPool } from '../src/test-coordinator.ts';

class FakeWorker implements TestWorker {
  readonly id: string;
  readonly name: string;
  readonly capacity: number;
  readonly ran: number[] = [];
  private readonly behave: (shard: number) => 'pass' | 'lose';
  private readonly delayMs: number;

  constructor(name: string, capacity: number, behave: (shard: number) => 'pass' | 'lose' = () => 'pass', delayMs = 5) {
    this.id = name;
    this.name = name;
    this.capacity = capacity;
    this.behave = behave;
    this.delayMs = delayMs;
  }

  info(): WorkerInfo {
    return { id: this.id, name: this.name, kind: 'remote', capacity: this.capacity, active: 0, address: null, connectedAt: '', lastSeen: '' };
  }

  async runShard(job: ShardTask): Promise<ShardResult> {
    await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.behave(job.shard.index) === 'lose') throw new WorkerLostError('wifi dropped');
    this.ran.push(job.shard.index);
    return { ...errorShard(job.shard, this.name, ''), status: 'passed', error: undefined, total: 1, passed: 1 };
  }
}

const request = (shards: number, signal = new AbortController().signal): TestRunRequest => ({
  testRunId: 1,
  projectId: 1,
  projectName: 'p',
  branch: 'task/1-x',
  cwd: '.',
  shards,
  extraArgs: [],
  installCommand: null,
  commitSha: 'abc',
  signal,
  onLine: () => {},
});

test('shards are spread over every worker lane', async () => {
  const a = new FakeWorker('pc', 2);
  const b = new FakeWorker('laptop', 2);
  const results = await new TestCoordinator(new WorkerPool([a, b])).runShards(request(4), '.harness/tmp');
  assert.equal(results.length, 4);
  assert.equal(a.ran.length, 2);
  assert.equal(b.ran.length, 2);
});

test('a shard whose worker disconnects is reassigned to another worker', async () => {
  const pool = new WorkerPool();
  const flaky = new FakeWorker('laptop', 1, () => 'lose');
  const pc = new FakeWorker('pc', 1, () => 'pass', 20);
  pool.add(flaky);
  pool.add(pc);
  // The laptop loses every shard it takes; it leaves the pool after the first loss, as the hub does.
  const orig = flaky.runShard.bind(flaky);
  flaky.runShard = async (job) => {
    try {
      return await orig(job);
    } finally {
      pool.remove(flaky.id);
    }
  };
  const results = await new TestCoordinator(pool).runShards(request(3), '.harness/tmp');
  assert.deepEqual(results.map((r) => r.status), ['passed', 'passed', 'passed']);
  assert.deepEqual([...pc.ran].sort(), [1, 2, 3]);
});

test('reassignment is capped: a shard lost too often becomes an error', async () => {
  const pool = new WorkerPool([new FakeWorker('laptop', 1, () => 'lose')]);
  const results = await new TestCoordinator(pool, { maxReassign: 2 }).runShards(request(1), '.harness/tmp');
  assert.equal(results.length, 1);
  assert.equal(results[0]!.status, 'error');
  assert.match(results[0]!.error ?? '', /wifi dropped/);
});

test('with no capacity the run waits for a worker to join', async () => {
  const pool = new WorkerPool();
  const late = new FakeWorker('laptop', 2);
  setTimeout(() => pool.add(late), 30);
  const results = await new TestCoordinator(pool, { noWorkerTimeoutMs: 2_000 }).runShards(request(2), '.harness/tmp');
  assert.equal(results.filter((r) => r.status === 'passed').length, 2);
});

test('with no worker at all the run gives up after the timeout', async () => {
  const results = await new TestCoordinator(new WorkerPool(), { noWorkerTimeoutMs: 30 }).runShards(request(2), '.harness/tmp');
  assert.deepEqual(results.map((r) => r.error), ['no test worker available', 'no test worker available']);
});

test('cancelling stops handing out shards', async () => {
  const ac = new AbortController();
  const w = new FakeWorker('pc', 1, () => 'pass', 20);
  setTimeout(() => ac.abort(), 5);
  const results = await new TestCoordinator(new WorkerPool([w])).runShards(request(5, ac.signal), '.harness/tmp');
  assert.equal(results.length, 1);
});
