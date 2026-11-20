import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  isResultEvent,
  looksRateLimited,
  type AgentRunSummary,
  type RateLimitInfo,
  type ResultEvent,
  type StreamEvent,
} from '@harness/core';

export interface AgentRunOptions {
  runId: number;
  cwd: string;
  prompt: string;
  model?: string;
  maxTurns?: number;
  allowedTools?: string[];
  permissionMode?: 'default' | 'acceptEdits' | 'plan';
  /** Continue an earlier session (gate answers, follow-ups). */
  resumeSessionId?: string;
  /** Extra system prompt for the role. */
  appendSystemPrompt?: string;
  mcpConfigPath?: string;
  /** Load only the servers from mcpConfigPath, not the user's own MCP servers. */
  strictMcpConfig?: boolean;
  timeoutMs?: number;
  /** Aborting kills the claude process; the run ends as 'cancelled'. */
  signal?: AbortSignal;
  onEvent?: (e: StreamEvent) => void;
}

export const CLAUDE_BIN = process.env.HARNESS_CLAUDE_BIN ?? 'claude';

export function buildClaudeArgs(o: AgentRunOptions): string[] {
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (o.model) args.push('--model', o.model);
  if (o.maxTurns) args.push('--max-turns', String(o.maxTurns));
  if (o.permissionMode) args.push('--permission-mode', o.permissionMode);
  if (o.allowedTools?.length) args.push('--allowedTools', o.allowedTools.join(','));
  if (o.resumeSessionId) args.push('--resume', o.resumeSessionId);
  if (o.appendSystemPrompt) args.push('--append-system-prompt', o.appendSystemPrompt);
  if (o.mcpConfigPath) args.push('--mcp-config', o.mcpConfigPath);
  if (o.strictMcpConfig) args.push('--strict-mcp-config');
  return args;
}

/**
 * Child env: drop API-key variables so the CLI uses the claude.ai subscription login
 * and never silently bills an API account; drop the parent-session marker so a nested
 * run behaves like a fresh top-level CLI.
 */
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.CLAUDECODE;
  return env;
}

/** Runs one headless Claude Code session and streams its events. The prompt goes over stdin. */
export function runAgent(o: AgentRunOptions): Promise<AgentRunSummary> {
  return new Promise((resolvePromise) => {
    const child = spawn(CLAUDE_BIN, buildClaudeArgs(o), {
      cwd: o.cwd,
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let sessionId: string | null = null;
    let result: ResultEvent | null = null;
    let sawLimit = false;
    let rateLimit: RateLimitInfo | null = null;
    let stderr = '';

    const timer = setTimeout(() => {
      stderr += `\n[harness] timeout after ${o.timeoutMs} ms, killing claude`;
      child.kill();
    }, o.timeoutMs ?? 10 * 60_000);

    const onAbort = () => child.kill();
    if (o.signal?.aborted) onAbort();
    o.signal?.addEventListener('abort', onAbort, { once: true });

    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let e: StreamEvent;
      try {
        e = JSON.parse(line) as StreamEvent;
      } catch {
        e = { type: 'non_json', text: line };
      }
      if (e.session_id) sessionId = e.session_id;
      if (isResultEvent(e)) result = e;
      // rate_limit_event arrives on every run as a usage snapshot; only a non-"allowed" status is a hit.
      if (e.type === 'rate_limit_event' && e.rate_limit_info) {
        rateLimit = e.rate_limit_info as RateLimitInfo;
        if (rateLimit.status !== 'allowed') sawLimit = true;
      }
      if (looksRateLimited(isResultEvent(e) ? e.result : undefined)) sawLimit = true;
      o.onEvent?.(e);
    });

    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));

    child.on('error', (err) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      resolvePromise(summary('failed', `spawn failed: ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      if (o.signal?.aborted) {
        resolvePromise(summary('cancelled', 'cancelled by user'));
        return;
      }
      const r = result as ResultEvent | null;
      if (looksRateLimited(stderr)) sawLimit = true;
      const failed = code !== 0 || !r || r.is_error === true;
      const status = sawLimit && failed ? 'rate_limited' : failed ? 'failed' : 'succeeded';
      const error = failed ? (stderr.trim() || r?.result || `claude exited with code ${code}`) : null;
      resolvePromise(summary(status, error));
    });

    child.stdin.end(o.prompt);

    function summary(status: AgentRunSummary['status'], error: string | null): AgentRunSummary {
      const r = result as ResultEvent | null;
      return {
        runId: o.runId,
        status,
        sessionId,
        numTurns: r?.num_turns ?? null,
        durationMs: r?.duration_ms ?? null,
        costUsd: r?.total_cost_usd ?? null,
        resultText: r?.result ?? null,
        error,
        rateLimit,
      };
    }
  });
}

/** One-line human summary of a stream event for the console. */
export function describeEvent(e: StreamEvent): string {
  if (e.type === 'system') return `system/${e.subtype ?? ''}`;
  if (e.type === 'assistant' || e.type === 'user') {
    const content = (e.message as { content?: unknown } | undefined)?.content;
    if (Array.isArray(content)) {
      return content
        .map((c: { type?: string; name?: string; text?: string; input?: unknown }) => {
          if (c.type === 'tool_use') return `${e.type}: tool_use ${c.name} ${short(JSON.stringify(c.input))}`;
          if (c.type === 'tool_result') return `${e.type}: tool_result`;
          if (c.type === 'text') return `${e.type}: ${short(c.text ?? '')}`;
          return `${e.type}: ${c.type}`;
        })
        .join(' | ');
    }
  }
  if (isResultEvent(e)) return `result/${e.subtype ?? ''} turns=${e.num_turns ?? '?'}`;
  if (e.type === 'rate_limit_event') {
    const info = e.rate_limit_info as RateLimitInfo | undefined;
    const windows = Object.entries(info?.unifiedWindows ?? {})
      .map(([k, w]) => `${k} ${(w.utilization * 100).toFixed(0)}%`)
      .join(', ');
    return `limits: ${info?.status ?? '?'}${windows ? ` (${windows})` : ''}`;
  }
  return e.type + (e.subtype ? `/${e.subtype}` : '');
}

function short(s: string, n = 100): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}
