import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export interface RunProcessOptions {
  command: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Needed for npm/npx (.cmd shims on Windows) and user-provided install commands. */
  shell?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLine?: (line: string) => void;
}

export interface ProcessResult {
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  /** Last lines of combined output, for error messages. */
  tail: string;
}

const TAIL_LINES = 40;

/**
 * Runs a process and streams its output line by line. On Windows, killing a shell or a
 * Playwright runner must take the whole tree with it (browsers, web servers), so abort and
 * timeout use `taskkill /T`.
 */
export function runProcess(o: RunProcessOptions): Promise<ProcessResult> {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const child = spawn(o.command, o.args ?? [], {
      cwd: o.cwd,
      env: { ...process.env, ...o.env },
      shell: o.shell ?? false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tail: string[] = [];
    let timedOut = false;
    let aborted = false;

    const push = (line: string) => {
      tail.push(line);
      if (tail.length > TAIL_LINES) tail.shift();
      o.onLine?.(line);
    };
    createInterface({ input: child.stdout }).on('line', push);
    createInterface({ input: child.stderr }).on('line', push);

    const kill = () => {
      if (child.exitCode !== null || child.pid === undefined) return;
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        child.kill('SIGTERM');
      }
    };
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          kill();
        }, o.timeoutMs)
      : null;
    const onAbort = () => {
      aborted = true;
      kill();
    };
    if (o.signal?.aborted) onAbort();
    o.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (exitCode: number | null) => {
      if (timer) clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      resolvePromise({ exitCode, durationMs: Date.now() - started, timedOut, aborted, tail: tail.join('\n') });
    };
    child.on('error', (err) => {
      push(`[spawn error] ${err.message}`);
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}
