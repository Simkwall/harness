// Blackboard MCP server (stdio). The dispatcher writes a per-run MCP config that starts this
// process with HARNESS_API, HARNESS_TOKEN and HARNESS_ROLE. The token is bound to one run, so an
// agent can only read and write the board of its own task.
//
// Tools by role:
//   implementer: read_board, submit_handoff
//   reviewer:    read_board, submit_review

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { BoardEntry, HandoffPayload, ReviewPayload, TestReportPayload, TextPayload } from '@harness/core';

const API = process.env.HARNESS_API;
const TOKEN = process.env.HARNESS_TOKEN;
const ROLE = process.env.HARNESS_ROLE ?? 'implementer';
if (!API || !TOKEN) {
  console.error('[blackboard] HARNESS_API and HARNESS_TOKEN are required');
  process.exit(1);
}

interface BoardView {
  task: { id: number; title: string; prompt: string; branch: string | null; baseBranch: string };
  role: string;
  entries: BoardEntry[];
}

async function call<T>(method: 'GET' | 'POST', body?: unknown): Promise<T> {
  const res = await fetch(`${API}/api/agent/board`, {
    method,
    headers: { 'x-harness-token': TOKEN!, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `dispatcher answered HTTP ${res.status}`);
  return data;
}

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const fail = (err: unknown) => ({ content: [{ type: 'text' as const, text: `Error: ${(err as Error).message}` }], isError: true });

/** Compact text rendering: cheaper in tokens than raw JSON and easy for the model to read. */
function render(v: BoardView): string {
  const out = [
    `Task #${v.task.id}: ${v.task.title}`,
    `Branch: ${v.task.branch ?? '-'} (base ${v.task.baseBranch}). You are the ${v.role}.`,
    '',
    'Task prompt:',
    v.task.prompt,
  ];
  if (!v.entries.length) out.push('', 'Board is empty.');
  for (const e of v.entries) {
    out.push('', `--- #${e.id} ${e.kind} by ${e.author} (${e.createdAt}${e.runId ? `, run ${e.runId}` : ''})`);
    if (e.kind === 'handoff') {
      const p = e.payload as HandoffPayload;
      out.push(p.summary);
      if (p.filesChanged.length) out.push(`Files: ${p.filesChanged.join(', ')}`);
      for (const q of p.openQuestions) out.push(`Open question: ${q}`);
      for (const s of p.nextSteps) out.push(`Next step: ${s}`);
    } else if (e.kind === 'review') {
      const p = e.payload as ReviewPayload;
      out.push(`Verdict: ${p.verdict}. ${p.summary}`);
      for (const f of p.findings) out.push(`- [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''}: ${f.message}`);
    } else if (e.kind === 'test_report') {
      const p = e.payload as TestReportPayload;
      out.push(
        `E2E ${p.status}: ${p.passed}/${p.total} passed, ${p.failed} failed, ${p.flaky} flaky, ${p.skipped} skipped ` +
          `(${p.shards.length} shard(s), commit ${p.commitSha?.slice(0, 10) ?? '?'})`,
      );
      if (p.error) out.push(`Run error: ${p.error}`);
      for (const f of p.failures) out.push(`- FAIL ${f.title} (${f.file}${f.line ? `:${f.line}` : ''}): ${f.error.split('\n')[0]}`);
    } else {
      out.push((e.payload as TextPayload).text);
    }
  }
  return out.join('\n');
}

const server = new McpServer({ name: 'blackboard', version: '0.2.0' });

server.registerTool(
  'read_board',
  {
    description:
      'Read the shared board of your task: the task prompt, implementer handoffs, reviews and human feedback, oldest first.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    try {
      return ok(render(await call<BoardView>('GET')));
    } catch (err) {
      return fail(err);
    }
  },
);

if (ROLE === 'implementer') {
  server.registerTool(
    'submit_handoff',
    {
      description:
        'Call once when your work on the task is done. The reviewer and the human read this instead of your chat output.',
      inputSchema: {
        summary: z.string().min(1).describe('What you changed and why, 1-5 sentences.'),
        filesChanged: z.array(z.string()).default([]).describe('Paths relative to the repo root.'),
        openQuestions: z.array(z.string()).default([]).describe('Decisions you could not make yourself.'),
        nextSteps: z.array(z.string()).default([]).describe('Follow-ups that are out of scope for this task.'),
      },
    },
    async (args) => {
      try {
        const entry = await call<BoardEntry>('POST', { kind: 'handoff', payload: args });
        return ok(`Handoff #${entry.id} saved. You are done: reply with one short line.`);
      } catch (err) {
        return fail(err);
      }
    },
  );
}

if (ROLE === 'reviewer') {
  server.registerTool(
    'submit_review',
    {
      description:
        'Submit your review verdict. Use changes_requested only for blocker/major problems; minor and nit findings go to the human.',
      inputSchema: {
        verdict: z.enum(['approve', 'changes_requested']),
        summary: z.string().min(1).describe('Overall assessment, 1-3 sentences.'),
        findings: z
          .array(
            z.object({
              file: z.string(),
              line: z.number().int().optional(),
              severity: z.enum(['blocker', 'major', 'minor', 'nit']),
              message: z.string().describe('What is wrong and what to do instead.'),
            }),
          )
          .default([]),
      },
    },
    async (args) => {
      try {
        const entry = await call<BoardEntry>('POST', { kind: 'review', payload: args });
        return ok(`Review #${entry.id} saved. You are done: reply with one short line.`);
      } catch (err) {
        return fail(err);
      }
    },
  );
}

await server.connect(new StdioServerTransport());
