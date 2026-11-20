// Role pipeline rules: pure functions, unit-tested.
//
//   implementer --(handoff)--> reviewer --approve--------------------> human gate
//        ^                         |
//        +--- changes_requested ---+  (blocker/major only, up to maxReviewRounds)

import type { HandoffPayload, Project, ReviewPayload, Task } from '@harness/core';

export type AfterReview =
  | { next: 'human'; note: string | null }
  | { next: 'implementer'; feedback: string };

/** Severities that send the task back to the implementer automatically. The rest is for the human. */
const BLOCKING = new Set(['blocker', 'major']);

export function decideAfterReview(review: ReviewPayload | null, roundsDone: number, maxRounds: number): AfterReview {
  if (!review) return { next: 'human', note: 'Reviewer finished without calling submit_review.' };
  if (review.verdict === 'approve') return { next: 'human', note: null };

  const blocking = review.findings.filter((f) => BLOCKING.has(f.severity));
  if (!blocking.length) {
    return { next: 'human', note: 'Reviewer requested changes, but only minor/nit findings: left for the human.' };
  }
  if (roundsDone >= maxRounds) {
    return {
      next: 'human',
      note: `Reviewer still requests changes after ${roundsDone} round(s); automatic rounds exhausted.`,
    };
  }
  return { next: 'implementer', feedback: reviewFeedbackPrompt(review) };
}

export function reviewFeedbackPrompt(review: ReviewPayload): string {
  const lines = [
    'The reviewer requested changes. Fix the blocker and major findings below, keep the rest of your work,',
    'then call submit_handoff again.',
    '',
    `Reviewer summary: ${review.summary}`,
    ...review.findings.map((f) => `- [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''}: ${f.message}`),
  ];
  return lines.join('\n');
}

export function humanFeedbackPrompt(feedback: string): string {
  return [
    'The human reviewer sent feedback on your work. Address it, then call submit_handoff again.',
    '',
    feedback,
  ].join('\n');
}

const MAX_DIFF_IN_PROMPT = 60_000;

/** The reviewer starts a fresh session each round: task, handoff and diff come in the prompt. */
export function reviewerPrompt(task: Task, project: Project, handoff: HandoffPayload | null, diff: string): string {
  const clippedDiff =
    diff.length > MAX_DIFF_IN_PROMPT ? `${diff.slice(0, MAX_DIFF_IN_PROMPT)}\n… (diff truncated, read the files directly)` : diff;
  return [
    `Review task #${task.id}: ${task.title}`,
    `Branch ${task.branch} against ${project.baseBranch}. Review round ${task.reviewRounds + 1} of up to ${project.maxReviewRounds}.`,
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
    'Earlier rounds and human feedback are on the board (read_board). Finish by calling submit_review.',
  ].join('\n');
}
