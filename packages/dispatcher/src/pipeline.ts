// Pipeline rules: pure functions, unit-tested.
//
//   implementer --> tester (E2E shards) --passed--> reviewer --approve--> human gate
//        ^              |                               |
//        +---- failed --+------ changes_requested ------+
//
// Every automatic return to the implementer (failed tests or a blocking review) spends one of
// the project's `maxReviewRounds` automatic returns; when they run out the task goes to the human.
// Tests and review are optional per project.

import type { HandoffPayload, Project, ReviewPayload, Task, TestReportPayload } from '@harness/core';

export type Decision =
  | { next: 'human'; note: string | null }
  | { next: 'implementer'; feedback: string }
  | { next: 'reviewer' };

/** Severities that send the task back to the implementer automatically. The rest is for the human. */
const BLOCKING = new Set(['blocker', 'major']);

/** Step after a successful implementer round. */
export function stepAfterImplementer(project: Project): 'tester' | 'reviewer' | 'human' {
  if (project.testEnabled) return 'tester';
  if (project.reviewEnabled) return 'reviewer';
  return 'human';
}

/**
 * @param returnsSoFar automatic returns to the implementer already spent (task.reviewRounds)
 * @param maxReturns   project.maxReviewRounds
 */
export function decideAfterTests(
  report: TestReportPayload,
  project: Pick<Project, 'reviewEnabled'>,
  returnsSoFar: number,
  maxReturns: number,
): Decision | { next: 'error'; error: string } {
  if (report.status === 'error') return { next: 'error', error: report.error ?? 'test run failed to execute' };
  if (report.status === 'passed') {
    const flaky = report.flaky ? `Tests passed, ${report.flaky} flaky.` : null;
    return project.reviewEnabled ? { next: 'reviewer' } : { next: 'human', note: flaky };
  }
  if (returnsSoFar >= maxReturns) {
    return { next: 'human', note: `${report.failed} test(s) still fail; automatic returns exhausted (${returnsSoFar}/${maxReturns}).` };
  }
  return { next: 'implementer', feedback: testFailurePrompt(report) };
}

export function decideAfterReview(review: ReviewPayload | null, returnsSoFar: number, maxReturns: number): Decision {
  if (!review) return { next: 'human', note: 'Reviewer finished without calling submit_review.' };
  if (review.verdict === 'approve') return { next: 'human', note: null };

  const blocking = review.findings.filter((f) => BLOCKING.has(f.severity));
  if (!blocking.length) {
    return { next: 'human', note: 'Reviewer requested changes, but only minor/nit findings: left for the human.' };
  }
  if (returnsSoFar >= maxReturns) {
    return { next: 'human', note: `Reviewer still requests changes; automatic returns exhausted (${returnsSoFar}/${maxReturns}).` };
  }
  return { next: 'implementer', feedback: reviewFeedbackPrompt(review) };
}

export function reviewFeedbackPrompt(review: ReviewPayload): string {
  return [
    'The reviewer requested changes. Fix the blocker and major findings below, keep the rest of your work,',
    'then call submit_handoff again.',
    '',
    `Reviewer summary: ${review.summary}`,
    ...review.findings.map((f) => `- [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''}: ${f.message}`),
  ].join('\n');
}

export function testFailurePrompt(report: TestReportPayload): string {
  return [
    `The E2E tests failed on your change: ${report.failed} of ${report.total} failed.`,
    'You cannot run the tests yourself; the harness reruns them after your next submit_handoff.',
    'Fix the application code. Change a test only if the task deliberately changes that behaviour,',
    'and say so in the handoff.',
    '',
    ...report.failures.map((f) => `- ${f.title} (${f.file}${f.line ? `:${f.line}` : ''})\n  ${f.error.replace(/\n/g, '\n  ')}`),
  ].join('\n');
}

export function humanFeedbackPrompt(feedback: string): string {
  return ['The human reviewer sent feedback on your work. Address it, then call submit_handoff again.', '', feedback].join('\n');
}

export function testSummaryLine(r: TestReportPayload | null): string {
  if (!r) return 'E2E tests: not run for this project.';
  const base = `E2E tests: ${r.status}, ${r.passed}/${r.total} passed`;
  return `${base}${r.flaky ? `, ${r.flaky} flaky` : ''}${r.skipped ? `, ${r.skipped} skipped` : ''} on ${r.shards.length} shard(s).`;
}

const MAX_DIFF_IN_PROMPT = 60_000;

/** The reviewer starts a fresh session each round: task, handoff, test result and diff come in the prompt. */
export function reviewerPrompt(
  task: Task,
  project: Project,
  handoff: HandoffPayload | null,
  diff: string,
  tests: TestReportPayload | null,
): string {
  const clippedDiff =
    diff.length > MAX_DIFF_IN_PROMPT ? `${diff.slice(0, MAX_DIFF_IN_PROMPT)}\n… (diff truncated, read the files directly)` : diff;
  return [
    `Review task #${task.id}: ${task.title}`,
    `Branch ${task.branch} against ${project.baseBranch}.`,
    testSummaryLine(tests),
    '',
    'Task given to the implementer:',
    task.prompt,
    '',
    'Implementer handoff:',
    handoff
      ? [
          handoff.summary,
          handoff.filesChanged.length ? `Files: ${handoff.filesChanged.join(', ')}` : '',
          ...handoff.openQuestions.map((q) => `Open question: ${q}`),
        ]
          .filter(Boolean)
          .join('\n')
      : '(none: the implementer did not submit a handoff)',
    '',
    'Diff:',
    '```diff',
    clippedDiff || '(empty diff)',
    '```',
    '',
    'Earlier rounds, test reports and human feedback are on the board (read_board). Finish by calling submit_review.',
  ].join('\n');
}
