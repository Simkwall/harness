import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Project, ReviewPayload, TestReportPayload } from '@harness/core';
import { parseHandoff, parseReview } from '@harness/blackboard';
import { decideAfterReview, decideAfterTests, stepAfterImplementer } from '../src/pipeline.ts';

const review = (verdict: ReviewPayload['verdict'], severities: ReviewPayload['findings'][number]['severity'][]): ReviewPayload => ({
  verdict,
  summary: 's',
  findings: severities.map((severity, i) => ({ file: `f${i}.ts`, severity, message: 'm' })),
});

const report = (status: TestReportPayload['status'], failed = 0): TestReportPayload => ({
  status,
  total: 9,
  passed: 9 - failed,
  failed,
  flaky: 0,
  skipped: 0,
  durationMs: 1000,
  shards: [],
  failures: failed ? [{ title: 'has a title', file: 'tests/page.spec.ts', line: 3, error: 'Expected "A" got "B"' }] : [],
  reportUrl: null,
  commitSha: 'abc',
  ...(status === 'error' ? { error: 'install failed' } : {}),
});

const project = (p: Partial<Project>): Project => ({
  id: 1,
  name: 'p',
  repoPath: '.',
  baseBranch: 'main',
  reviewEnabled: false,
  maxReviewRounds: 2,
  testEnabled: false,
  testShards: 2,
  testInstall: null,
  testArgs: null,
  createdAt: '',
  ...p,
});

// ---- order of steps ----

test('implementer is followed by tests, then review, then the human', () => {
  assert.equal(stepAfterImplementer(project({ testEnabled: true, reviewEnabled: true })), 'tester');
  assert.equal(stepAfterImplementer(project({ reviewEnabled: true })), 'reviewer');
  assert.equal(stepAfterImplementer(project({})), 'human');
});

// ---- tests ----

test('passing tests go to the reviewer when review is on, else to the human', () => {
  assert.deepEqual(decideAfterTests(report('passed'), { reviewEnabled: true }, 0, 2), { next: 'reviewer' });
  assert.equal(decideAfterTests(report('passed'), { reviewEnabled: false }, 0, 2).next, 'human');
});

test('failing tests go back to the implementer with the failures', () => {
  const d = decideAfterTests(report('failed', 1), { reviewEnabled: true }, 0, 2);
  assert.equal(d.next, 'implementer');
  assert.match((d as { feedback: string }).feedback, /has a title \(tests\/page\.spec\.ts:3\)/);
});

test('failing tests go to the human when automatic returns are spent', () => {
  assert.equal(decideAfterTests(report('failed', 1), { reviewEnabled: true }, 2, 2).next, 'human');
});

test('a run that could not execute is an error, not a code failure', () => {
  assert.deepEqual(decideAfterTests(report('error'), { reviewEnabled: true }, 0, 2), { next: 'error', error: 'install failed' });
});

// ---- review ----

test('approve goes to the human without a note', () => {
  assert.deepEqual(decideAfterReview(review('approve', ['nit']), 0, 2), { next: 'human', note: null });
});

test('missing review goes to the human with a note', () => {
  const d = decideAfterReview(null, 0, 2);
  assert.equal(d.next, 'human');
  assert.match((d as { note: string }).note, /submit_review/);
});

test('blocking findings send the task back to the implementer with the findings', () => {
  const d = decideAfterReview(review('changes_requested', ['major', 'nit']), 0, 2);
  assert.equal(d.next, 'implementer');
  assert.match((d as { feedback: string }).feedback, /\[major\] f0\.ts/);
});

test('only minor findings are left for the human even with changes_requested', () => {
  assert.equal(decideAfterReview(review('changes_requested', ['minor', 'nit']), 0, 2).next, 'human');
});

test('automatic returns are capped (shared by tests and review)', () => {
  assert.equal(decideAfterReview(review('changes_requested', ['blocker']), 1, 2).next, 'implementer');
  assert.equal(decideAfterReview(review('changes_requested', ['blocker']), 2, 2).next, 'human');
  assert.equal(decideAfterReview(review('changes_requested', ['blocker']), 0, 0).next, 'human');
});

// ---- board payload validation ----

test('parseReview rejects unknown verdicts and severities', () => {
  assert.throws(() => parseReview({ verdict: 'lgtm', summary: 's' }), /verdict/);
  assert.throws(
    () => parseReview({ verdict: 'approve', summary: 's', findings: [{ file: 'a', severity: 'critical', message: 'm' }] }),
    /severity/,
  );
});

test('parseHandoff requires a summary and defaults lists', () => {
  assert.throws(() => parseHandoff({}), /summary/);
  assert.deepEqual(parseHandoff({ summary: 'done' }), { summary: 'done', filesChanged: [], openQuestions: [], nextSteps: [] });
});
