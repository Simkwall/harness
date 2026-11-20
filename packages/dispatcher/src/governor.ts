import type { GovernorState, RateLimitInfo } from '@harness/core';
import type { Bus } from './bus.ts';
import type { Store } from './db.ts';

/**
 * Keeps the queue inside the Pro subscription limits.
 *
 * Every `claude -p` run emits a `rate_limit_event` with the utilization of the five-hour and
 * seven-day windows. The governor stores the latest snapshot and refuses to start a new run
 * when a window is above its threshold, until that window resets. A run that actually hits the
 * limit pauses the queue until the reported reset time.
 */
export interface GovernorThresholds {
  /** Window name (as reported by the CLI) -> max utilization 0..1 before new runs stop. */
  [window: string]: number;
}

export const DEFAULT_THRESHOLDS: GovernorThresholds = {
  five_hour: 0.85,
  seven_day: 0.9,
};

/** Used when a limit is hit but the CLI gave no reset time. */
const FALLBACK_PAUSE_MS = 15 * 60_000;

interface PauseRecord {
  manual: boolean;
  reason: string | null;
  until: number | null;
}

const PAUSE_KEY = 'governor.pause';
const LIMITS_KEY = 'governor.limits';

export class Governor {
  private readonly store: Store;
  private readonly bus: Bus;
  private readonly thresholds: GovernorThresholds;

  constructor(store: Store, bus: Bus, thresholds: GovernorThresholds = DEFAULT_THRESHOLDS) {
    this.store = store;
    this.bus = bus;
    this.thresholds = thresholds;
  }

  state(now = Date.now()): GovernorState {
    const pause = this.pause();
    const limits = this.store.getKv<RateLimitInfo>(LIMITS_KEY);
    const active = pause.manual || (pause.until !== null && now < pause.until);
    return {
      paused: active,
      manual: pause.manual,
      reason: active ? pause.reason : null,
      until: active ? pause.until : null,
      limits: limits?.value ?? null,
      limitsAt: limits?.updatedAt ?? null,
    };
  }

  /** Whether a new LLM run may start now. Pauses the queue itself when a window is over its threshold. */
  canStart(now = Date.now()): { ok: true } | { ok: false; reason: string } {
    const s = this.state(now);
    if (s.paused) return { ok: false, reason: s.reason ?? 'paused' };

    for (const [name, w] of Object.entries(s.limits?.unifiedWindows ?? {})) {
      const resetsAtMs = w.resetsAt * 1000;
      if (resetsAtMs <= now) continue; // window already reset, snapshot is stale
      const max = this.thresholds[name] ?? 0.95;
      if (w.status !== 'allowed' || w.utilization >= max) {
        const reason = `${name}: ${(w.utilization * 100).toFixed(0)}% used (limit ${(max * 100).toFixed(0)}%)`;
        this.setPause({ manual: false, reason, until: resetsAtMs });
        return { ok: false, reason };
      }
    }
    return { ok: true };
  }

  recordLimits(info: RateLimitInfo): void {
    this.store.setKv(LIMITS_KEY, info);
    this.publish();
  }

  /** A run was refused by the limit: stop the queue until the window resets. */
  onRateLimited(info: RateLimitInfo | null, now = Date.now()): void {
    if (info) this.store.setKv(LIMITS_KEY, info);
    const resetsAt = info?.resetsAt ? info.resetsAt * 1000 : null;
    const until = resetsAt && resetsAt > now ? resetsAt : now + FALLBACK_PAUSE_MS;
    this.setPause({ manual: false, reason: `limit hit (${info?.rateLimitType ?? 'unknown window'})`, until });
  }

  pauseManually(reason = 'paused by user'): void {
    this.setPause({ manual: true, reason, until: null });
  }

  resume(): void {
    this.setPause({ manual: false, reason: null, until: null });
  }

  private pause(): PauseRecord {
    return this.store.getKv<PauseRecord>(PAUSE_KEY)?.value ?? { manual: false, reason: null, until: null };
  }

  private setPause(p: PauseRecord): void {
    this.store.setKv(PAUSE_KEY, p);
    this.publish();
  }

  private publish(): void {
    this.bus.emit({ kind: 'governor', state: this.state() });
  }
}
