import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ShardResult } from '@harness/core';
import { mergeShardResults, parsePlaywrightJson, pickMergeTestDir, type PwReport } from '../src/playwright.ts';

const meta = { shard: { index: 1, total: 2 }, worker: 'local', exitCode: 1, durationMs: 1200, blobFile: null };

const report: PwReport = {
  suites: [
    {
      title: 'page.spec.ts',
      file: 'page.spec.ts',
      specs: [
        {
          title: 'has a title',
          file: 'page.spec.ts',
          line: 3,
          tests: [
            {
              status: 'unexpected',
              results: [{ duration: 300, status: 'failed', error: { message: '\u001b[31mExpected: "Demo"\u001b[39m' } }],
            },
          ],
        },
      ],
      suites: [
        {
          title: 'group',
          file: 'page.spec.ts',
          specs: [{ title: 'flaky one', file: 'page.spec.ts', line: 9, tests: [{ status: 'flaky', results: [{ duration: 100, status: 'failed' }, { duration: 50, status: 'passed' }] }] }],
        },
      ],
    },
  ],
  errors: [],
  stats: { expected: 0, unexpected: 1, flaky: 1, skipped: 0, duration: 450 },
};

test('parses failures with clean messages, nested titles and summed durations', () => {
  const r = parsePlaywrightJson(report, meta);
  assert.equal(r.status, 'failed');
  assert.equal(r.total, 2);
  assert.equal(r.flaky, 1);
  assert.deepEqual(r.failures, [{ title: 'has a title', file: 'page.spec.ts', line: 3, error: 'Expected: "Demo"' }]);
  assert.deepEqual(
    r.tests.map((t) => [t.title, t.durationMs]),
    [
      ['has a title', 300],
      ['group › flaky one', 150],
    ],
  );
});

test('a shard with no tests is a pass, a config error is an error', () => {
  const empty = parsePlaywrightJson({ suites: [], errors: [{ message: 'Error: No tests found' }], stats: { expected: 0, unexpected: 0, flaky: 0, skipped: 0, duration: 0 } }, meta);
  assert.equal(empty.status, 'passed');
  const broken = parsePlaywrightJson({ suites: [], errors: [{ message: 'webServer timed out' }] }, meta);
  assert.equal(broken.status, 'error');
  assert.match(broken.error ?? '', /webServer/);
});

test('merge: any error wins over failures, counts are summed', () => {
  const base = parsePlaywrightJson(report, meta);
  const ok: ShardResult = { ...base, shard: { index: 2, total: 2 }, status: 'passed', failed: 0, total: 3, passed: 3, flaky: 0, failures: [] };
  const merged = mergeShardResults([base, ok], { wallMs: 2000, reportUrl: null, commitSha: null });
  assert.equal(merged.status, 'failed');
  assert.equal(merged.total, 5);
  assert.deepEqual(merged.shards.map((s) => s.index), [1, 2]);
  const withError = mergeShardResults([base, { ...ok, status: 'error', error: 'boom' }], { wallMs: 1, reportUrl: null, commitSha: null });
  assert.equal(withError.status, 'error');
});

test('merge across machines: picks the test dir of the local checkout', () => {
  const local = String.raw`C:\slop\harness\.harness\slots\p3-t4`;
  const out = [
    'Error: Blob reports contain different root directories:',
    'Found directories:',
    String.raw`C:\Users\me\.harness-worker\checkouts\p3-demo\tests`,
    `${local}\\tests`,
    '    at mergeConfigureEvents (index.js:1:1)',
  ].join('\n');
  assert.equal(pickMergeTestDir(out, local), `${local}\\tests`);
  assert.equal(pickMergeTestDir('some other error', '.'), null);
});
