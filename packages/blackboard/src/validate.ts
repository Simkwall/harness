// Server-side validation of what agents post to the board. The MCP tool schemas already
// constrain the shape, but the dispatcher API is the trust boundary, so it checks again.

import type { FindingSeverity, HandoffPayload, ReviewFinding, ReviewPayload } from '@harness/core';

const SEVERITIES: FindingSeverity[] = ['blocker', 'major', 'minor', 'nit'];
const MAX_TEXT = 8_000;
const MAX_ITEMS = 50;

function text(v: unknown, field: string, required = true): string {
  if (v === undefined || v === null || v === '') {
    if (required) throw new Error(`${field} is required`);
    return '';
  }
  if (typeof v !== 'string') throw new Error(`${field} must be a string`);
  return v.slice(0, MAX_TEXT);
}

function list(v: unknown, field: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error(`${field} must be an array`);
  return v.slice(0, MAX_ITEMS).map((x, i) => text(x, `${field}[${i}]`));
}

export function parseHandoff(raw: Record<string, unknown>): HandoffPayload {
  return {
    summary: text(raw.summary, 'summary'),
    filesChanged: list(raw.filesChanged, 'filesChanged'),
    openQuestions: list(raw.openQuestions, 'openQuestions'),
    nextSteps: list(raw.nextSteps, 'nextSteps'),
  };
}

export function parseReview(raw: Record<string, unknown>): ReviewPayload {
  const verdict = raw.verdict;
  if (verdict !== 'approve' && verdict !== 'changes_requested') {
    throw new Error(`verdict must be 'approve' or 'changes_requested'`);
  }
  const findingsRaw = raw.findings ?? [];
  if (!Array.isArray(findingsRaw)) throw new Error('findings must be an array');
  const findings: ReviewFinding[] = findingsRaw.slice(0, MAX_ITEMS).map((f: Record<string, unknown>, i) => {
    const severity = f?.severity as FindingSeverity;
    if (!SEVERITIES.includes(severity)) throw new Error(`findings[${i}].severity must be one of ${SEVERITIES.join(', ')}`);
    const line = f.line === undefined || f.line === null ? undefined : Number(f.line);
    return {
      file: text(f.file, `findings[${i}].file`),
      ...(line !== undefined && Number.isFinite(line) ? { line } : {}),
      severity,
      message: text(f.message, `findings[${i}].message`),
    };
  });
  return { verdict, summary: text(raw.summary, 'summary'), findings };
}
