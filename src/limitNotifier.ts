import { AccountProfile, UsageSnapshot, UsageWindow } from "./types";

/** A limit counts as used up from 100%; below that the account can be used again. */
const EXHAUSTED_PERCENT = 100;
/** Grace period after `resets_at` before re-checking, so the server has rolled over. */
const RESET_RECHECK_DELAY_MS = 30_000;
/** setTimeout cannot wait longer than ~24.8 days. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface LimitReset {
  profileId: string;
  window: UsageWindow;
  /** the reset time the used-up limit had (identifies the cycle that ended) */
  previousResetsAt: string | null;
}

/** Windows that were used up in `previous` and are available again in `next`. */
export function findResetWindows(
  previous: UsageSnapshot | undefined,
  next: UsageSnapshot
): UsageWindow[] {
  if (!previous) {
    return [];
  }
  return next.windows.filter((w) => {
    const before = previous.windows.find((p) => p.kind === w.kind);
    return before !== undefined && before.percent >= EXHAUSTED_PERCENT && w.percent < EXHAUSTED_PERCENT;
  });
}

/** Re-check delays after a failed one: 30s, 1 min, 2 min ... at most 15 min, 12 tries. */
const MAX_RETRY_DELAY_MS = 15 * 60_000;
const MAX_RETRIES = 12;
export function retryDelay(attempt: number): number {
  return Math.min(MAX_RETRY_DELAY_MS, RESET_RECHECK_DELAY_MS * 2 ** attempt);
}

interface RetryState {
  attempts: number;
  /** when the next re-check is due (epoch ms) */
  at: number;
}

/**
 * Notices when a used-up limit (session, weekly, or a model-specific weekly limit)
 * becomes available again. Detection happens on every usage poll; in addition, a
 * one-off re-check is scheduled at each used-up limit's reset time, so the
 * notification arrives on time even with a long (or disabled) polling interval.
 * A re-check that still finds the limit used up (429, network error, server not rolled over
 * yet) is retried with a growing delay.
 */
export class LimitResetNotifier {
  private readonly timers = new Map<string, { at: number; timer: NodeJS.Timeout }>();
  private readonly retries = new Map<string, RetryState>();

  constructor(
    private readonly notify: (reset: LimitReset) => void,
    private readonly recheck: (profileId: string) => void,
    /** Dedupe across windows: true for the first window to claim a key, false for the others. */
    private readonly claim: (key: string) => boolean = () => true
  ) {}

  onSnapshot(profileId: string, previous: UsageSnapshot | undefined, next: UsageSnapshot): void {
    for (const window of findResetWindows(previous, next)) {
      const previousResetsAt = previous?.windows.find((p) => p.kind === window.kind)?.resetsAt ?? null;
      if (this.claim(`${profileId}:${window.kind}:${previousResetsAt ?? ""}`)) {
        this.notify({ profileId, window, previousResetsAt });
      }
    }
  }

  /** (Re)schedules reset re-checks for every used-up limit of the given profiles. */
  schedule(profiles: AccountProfile[], now = Date.now()): void {
    const wanted = new Map<string, { at: number; profileId: string }>();
    const exhausted = new Set<string>();
    for (const profile of profiles) {
      for (const w of profile.lastUsage?.windows ?? []) {
        const resetAt = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
        if (w.percent < EXHAUSTED_PERCENT || !Number.isFinite(resetAt)) {
          continue;
        }
        const key = `${profile.id}:${w.kind}`;
        exhausted.add(key);
        const first = resetAt + RESET_RECHECK_DELAY_MS;
        let at = first;
        if (first <= now) {
          // The reset time passed but the reading still says used up: retry with backoff.
          let retry = this.retries.get(key);
          if (!retry) {
            retry = { attempts: 0, at: now + RESET_RECHECK_DELAY_MS };
            this.retries.set(key, retry);
          }
          if (retry.attempts >= MAX_RETRIES) {
            continue;
          }
          at = retry.at;
        }
        wanted.set(key, { at, profileId: profile.id });
      }
    }
    for (const key of this.retries.keys()) {
      if (!exhausted.has(key)) {
        this.retries.delete(key);
      }
    }

    for (const [key, existing] of this.timers) {
      if (wanted.get(key)?.at !== existing.at) {
        clearTimeout(existing.timer);
        this.timers.delete(key);
      }
    }
    for (const [key, { at, profileId }] of wanted) {
      if (this.timers.has(key)) {
        continue;
      }
      const delay = Math.max(0, at - now);
      if (delay > MAX_TIMER_MS) {
        continue; // picked up by a later schedule() call
      }
      const timer = setTimeout(() => {
        this.timers.delete(key);
        const retry = this.retries.get(key);
        if (retry) {
          retry.attempts++;
          retry.at = Date.now() + retryDelay(retry.attempts);
        }
        this.recheck(profileId);
      }, delay);
      this.timers.set(key, { at, timer });
    }
  }

  /** Keys with a pending re-check (for tests). */
  pending(): string[] {
    return [...this.timers.keys()];
  }

  dispose(): void {
    for (const { timer } of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }
}
