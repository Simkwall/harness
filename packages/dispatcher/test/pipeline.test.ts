import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ReviewPayload } from '@harness/core';
import { parseHandoff, parseReview } from '@harness/blackboard';
import { decideAfterReview } from '../src/pipeline.ts';

const review = (verdict: ReviewPayload['verdict'], severities: ReviewPayload['findings'][number]['severity'][]): ReviewPayload => ({
  verdict,
  summary: 's',
  findings: severities.map((severity, i) => ({ file: `f${i}.ts`, severity, message: 'm' })),
});

test('approve goes to the human without a note', () => {
  assert.deepEqual(decideAfterReview(review('approve', ['nit']), 1, 2), { next: 'human', note: null });
});

test('missing review goes to the human with a note', () => {
  const d = decideAfterReview(null, 1, 2);
  assert.equal(d.next, 'human');
  assert.match((d as { note: string }).note, /submit_review/);
});

test('blocking findings send the task back to the implementer with the findings', () => {
  const d = decideAfterReview(review('changes_requested', ['major', 'nit']), 1, 2);
  assert.equal(d.next, 'implementer');
  assert.match((d as { feedback: string }).feedback, /\[major\] f0\.ts/);
});

test('only minor findings are left for the human even with changes_requested', () => {
  assert.equal(decideAfterReview(review('changes_requested', ['minor', 'nit']), 1, 2).next, 'human');
});

test('rounds are capped', () => {
  assert.equal(decideAfterReview(review('changes_requested', ['blocker']), 2, 2).next, 'human');
});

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
