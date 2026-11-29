import { AccountStore } from "./accountStore";
import { CredentialSync, CurrentAccountState } from "./credentialSync";
import { profileIdentity, sameIdentity } from "./identity";
import { SharedPolling, jitteredDelay } from "./pollLease";
import { anthropicQueue } from "./requestQueue";
import { OAuthCreds, UsageSnapshot, UsageWindow } from "./types";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const USER_AGENT = "claude-code/2.0.14";
const BACKOFF_429_MS = 300_000; // 5 min after a 429 without a usable Retry-After
const MIN_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 3_600_000;
export const FETCH_TIMEOUT_MS = 15_000;

/** When to retry after a 429: the Retry-After header (seconds or an HTTP date), else 5 min; kept within 30s..1h. */
export function retryAfterFrom(header: string | null | undefined, now = Date.now()): number {
  let ms = BACKOFF_429_MS;
  const value = header?.trim();
  if (value) {
    const seconds = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
    if (Number.isFinite(seconds)) ms = seconds;
  }
  return now + Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, ms));
}

interface RawWindow {
  utilization?: number;
  resets_at?: string | null;
}
interface RawScopePart {
  id?: string | null;
  display_name?: string | null;
}

interface RawLimit {
  kind?: string;
  group?: string;
  percent?: number;
  severity?: string;
  resets_at?: string | null;
  is_active?: boolean;
  /** What a scoped limit applies to, e.g. { model: { display_name: "Fable" } }. */
  scope?: { model?: RawScopePart | null; surface?: RawScopePart | null } | null;
}
interface RawUsage {
  five_hour?: RawWindow | null;
  seven_day?: RawWindow | null;
  /** Scoped weekly windows, e.g. seven_day_opus, seven_day_fable. */
  [scoped: `seven_day_${string}`]: RawWindow | null | undefined;
  limits?: RawLimit[];
}

function labelFor(kind: string, group: string): string {
  switch (kind) {
    case "session":
      return "Session (5h)";
    case "weekly_all":
      return "Weekly (all)";
    case "weekly_opus":
      return "Weekly (Opus)";
    case "weekly_sonnet":
      return "Weekly (Sonnet)";
    default: {
      // Model-specific weekly limits (e.g. weekly_fable) -> "Weekly (Fable)".
      const model = /^weekly_(.+)$/.exec(kind)?.[1];
      if (model) {
        return `Weekly (${model.charAt(0).toUpperCase()}${model.slice(1).replace(/_/g, " ")})`;
      }
      if (group === "session") return "Session (5h)";
      if (group === "weekly") return "Weekly";
      return kind || group || "Limit";
    }
  }
}

/**
 * Kind of a limit. Scoped limits arrive as `weekly_scoped` with the model (or
 * surface) in `scope`; they become `weekly_<name>` (e.g. `weekly_fable`) so each
 * scope is its own limit, like the older per-model kinds.
 */
function kindOf(l: RawLimit): string {
  const kind = l.kind ?? l.group ?? "limit";
  const name = scopeName(l);
  if (name && /_scoped$/.test(kind)) {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    return kind.replace(/_scoped$/, "_" + (slug || "scoped"));
  }
  return kind;
}

function scopeName(l: RawLimit): string | undefined {
  const part = l.scope?.model ?? l.scope?.surface;
  return (part?.display_name || part?.id || undefined) ?? undefined;
}

/** Maps the raw endpoint response to a normalized snapshot. */
export function parseUsage(raw: RawUsage): UsageSnapshot {
  const windows: UsageWindow[] = [];

  if (Array.isArray(raw.limits) && raw.limits.length > 0) {
    for (const l of raw.limits) {
      const percent = typeof l.percent === "number" ? l.percent : 0;
      const kind = kindOf(l);
      const name = scopeName(l);
      windows.push({
        kind,
        label: name && kind !== l.kind ? `${l.group === "session" ? "Session" : "Weekly"} (${name})` : labelFor(kind, l.group ?? ""),
        percent: Math.max(0, Math.min(100, Math.round(percent))),
        severity: l.severity ?? "normal",
        resetsAt: l.resets_at ?? null,
      });
    }
  } else {
    // Fall back to the five_hour / seven_day fields.
    if (raw.five_hour) {
      windows.push({
        kind: "session",
        label: "Session (5h)",
        percent: Math.round(raw.five_hour.utilization ?? 0),
        severity: "normal",
        resetsAt: raw.five_hour.resets_at ?? null,
      });
    }
    if (raw.seven_day) {
      windows.push({
        kind: "weekly_all",
        label: "Weekly (all)",
        percent: Math.round(raw.seven_day.utilization ?? 0),
        severity: "normal",
        resetsAt: raw.seven_day.resets_at ?? null,
      });
    }
    // Each scoped weekly window (a model such as Fable or Opus) gets its own limit.
    for (const [key, value] of Object.entries(raw)) {
      const scope = /^seven_day_(.+)$/.exec(key)?.[1];
      if (!scope || !value || typeof value !== "object" || Array.isArray(value)) {
        continue;
      }
      const w = value as RawWindow;
      if (typeof w.utilization !== "number") {
        continue;
      }
      const kind = `weekly_${scope}`;
      windows.push({
        kind,
        label: labelFor(kind, "weekly"),
        percent: Math.max(0, Math.min(100, Math.round(w.utilization))),
        severity: "normal",
        resetsAt: w.resets_at ?? null,
      });
    }
  }

  const session = windows.find((w) => w.kind === "session");
  // The general weekly limit first: a model's limit (weekly_fable) must not stand in for it.
  const weekly = windows.find((w) => w.kind === "weekly_all") ?? windows.find((w) => w.kind.startsWith("weekly"));

  return {
    fetchedAt: Date.now(),
    windows,
    sessionPercent: session ? session.percent : null,
    weeklyPercent: weekly ? weekly.percent : null,
  };
}

export interface FetchResult {
  snapshot?: UsageSnapshot;
  status: number;
  retryAfter?: number;
  error?: string;
}

/**
 * A single call to the usage endpoint for the given token. Calls are queued: one at a time,
 * with a pause between them (see requestQueue.ts), so checking many accounts does not hit 429.
 */
export function fetchUsage(creds: OAuthCreds, fetchImpl: typeof fetch = fetch): Promise<FetchResult> {
  return anthropicQueue.run(() => fetchUsageNow(creds, fetchImpl));
}

export async function fetchUsageNow(creds: OAuthCreds, fetchImpl: typeof fetch = fetch): Promise<FetchResult> {
  try {
    // A hung request would block the whole queue (every usage and identity call in this window).
    const res = await fetchImpl(USAGE_URL, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      method: "GET",
      headers: {
        Authorization: "Bearer " + creds.accessToken,
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": USER_AGENT,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
    });

    if (res.status === 429) {
      return { status: 429, retryAfter: retryAfterFrom(res.headers?.get("retry-after")), error: "Rate limit (429)" };
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { status: res.status, error: `HTTP ${res.status}: ${body.slice(0, 160)}` };
    }
    const data = (await res.json()) as RawUsage;
    return { status: 200, snapshot: parseUsage(data) };
  } catch (e) {
    const timedOut = (e as Error).name === "TimeoutError" || (e as Error).name === "AbortError";
    return { status: 0, error: timedOut ? `Request timed out after ${FETCH_TIMEOUT_MS / 1000}s` : (e as Error).message };
  }
}

/**
 * Periodically polls usage limits for all accounts. Tokens come from CredentialSync,
 * which refreshes them only under Claude Code's own locks and writes every rotation
 * back to all local copies, so polling never strands Claude Code with a spent token.
 * Respects a per-account backoff (on 429) and a hard minimum interval. An interval
 * of 0 (or less) disables the periodic check; only the startup poll runs then.
 */
export const MIN_POLL_INTERVAL_SECONDS = 60;

/** The reading to compare a new one with: this window's own last one, else the stored one (first poll after start). */
export function previousReading(seen: UsageSnapshot | undefined, stored: UsageSnapshot | undefined): UsageSnapshot | undefined {
  return seen ?? stored;
}

export class UsagePoller {
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;
  private readonly busyIds = new Set<string>();
  /**
   * The last reading this window evaluated per account. Crossings (auto-switch, reset notices)
   * are judged against it, not against the shared store, which other windows overwrite.
   */
  private readonly seen = new Map<string, UsageSnapshot>();
  private stopped = true;
  /** Called whenever the set of accounts being fetched (or a full poll) starts or stops. */
  onBusyChange?: (ids: string[], all: boolean) => void;

  constructor(
    private readonly store: AccountStore,
    private readonly sync: CredentialSync,
    private readonly getIntervalSeconds: () => number,
    private readonly onUpdate: () => void,
    /** `fetched` is false for a reading another window fetched and shared. */
    private readonly onSnapshot?: (
      id: string,
      previous: UsageSnapshot | undefined,
      next: UsageSnapshot,
      fetched: boolean
    ) => void,
    private readonly onCurrentState?: (state: CurrentAccountState) => void,
    /** Lets one window lead the polling; without it this window polls on its own. */
    private readonly shared?: SharedPolling
  ) {}

  start(): void {
    this.stop();
    this.stopped = false;
    this.scheduleNext();
    void this.pollAll(false);
  }

  /** A timer chain instead of setInterval, so each tick gets its own jitter. */
  private scheduleNext(): void {
    const seconds = this.getIntervalSeconds();
    if (this.stopped || seconds <= 0) {
      return;
    }
    const intervalMs = Math.max(MIN_POLL_INTERVAL_SECONDS, seconds) * 1000;
    this.timer = setTimeout(() => {
      void this.pollAll(false).finally(() => this.scheduleNext());
    }, jitteredDelay(intervalMs));
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.shared?.release();
  }

  /** Restart with the current interval (after a settings change). */
  restart(): void {
    this.start();
  }

  /**
   * Polls every account. Unless `force`d (a click by the user), only the window that leads the
   * polling fetches; the others take what it shared. `leaseSeconds` is how often the caller ticks.
   */
  pollAll(force: boolean, leaseSeconds?: number): Promise<void> {
    if (this.polling) {
      return this.polling;
    }
    this.polling = this.runPollAll(force, leaseSeconds).finally(() => {
      this.polling = undefined;
      this.emitBusy();
    });
    this.emitBusy();
    return this.polling;
  }

  private async runPollAll(force: boolean, leaseSeconds?: number): Promise<void> {
    try {
      // Each poll also re-detects the login Claude Code uses, so a change made
      // elsewhere (another window, the CLI, /login) shows up in the panel.
      const current = await this.sync.syncCurrent();
      this.onCurrentState?.(current);
    } catch {
      /* polling still works from the vault */
    }
    const ttlMs = 2.5 * 1000 * (leaseSeconds ?? (this.getIntervalSeconds() || 240));
    const leader = force || !this.shared || this.shared.acquire(ttlMs);
    const missing = leader ? undefined : await this.applyShared();
    for (const profile of this.store.list()) {
      if (missing && !missing.has(profile.id)) {
        continue;
      }
      try {
        await this.pollOne(profile.id, force);
      } catch {
        /* one broken profile must not stop the others */
      }
    }
    this.onUpdate();
  }

  /** Takes the snapshots the leading window fetched; returns the accounts it has none for. */
  private async applyShared(): Promise<Set<string>> {
    const missing = new Set<string>();
    const all = this.shared?.readSnapshots() ?? {};
    for (const profile of this.store.list()) {
      const snap = all[profile.id];
      if (!snap || !Array.isArray(snap.windows) || typeof snap.fetchedAt !== "number") {
        missing.add(profile.id);
        continue;
      }
      if (snap.fetchedAt <= (profile.lastUsage?.fetchedAt ?? 0)) {
        continue;
      }
      const previous = this.seen.get(profile.id) ?? profile.lastUsage;
      await this.store.updateUsage(profile.id, snap);
      this.seen.set(profile.id, snap);
      if (!snap.error) {
        this.onSnapshot?.(profile.id, previous, snap, false);
      }
    }
    return missing;
  }

  private emitBusy(): void {
    this.onBusyChange?.([...this.busyIds], this.polling !== undefined);
  }

  async pollOne(id: string, force: boolean): Promise<void> {
    this.busyIds.add(id);
    this.emitBusy();
    try {
      await this.pollOneNow(id, force);
    } finally {
      this.busyIds.delete(id);
      this.emitBusy();
    }
  }

  private async pollOneNow(id: string, force: boolean): Promise<void> {
    const profile = this.store.get(id);
    if (!profile) {
      return;
    }

    // Backoff: if we recently got a 429, do not retry (unless forced).
    if (!force && profile.lastUsage?.retryAfter && profile.lastUsage.retryAfter > Date.now()) {
      return;
    }

    let fresh = await this.sync.getFreshCreds(id);
    if (!fresh.ok || !fresh.creds) {
      if (!fresh.deferred) {
        await this.recordError(id, fresh.error ?? "Failed to read credentials.");
      }
      return;
    }

    let result = await fetchUsage(fresh.creds);
    // Only 401 means a stale token; a 403 would rotate the tokens on every poll without helping.
    if (result.status === 401) {
      fresh = await this.sync.getFreshCreds(id, { rejectedAccessToken: fresh.creds.accessToken });
      if (!fresh.ok || !fresh.creds) {
        if (!fresh.deferred) {
          await this.recordError(id, fresh.error ?? result.error ?? "Unauthorized");
        }
        return;
      }
      result = await fetchUsage(fresh.creds);
    }

    if (result.snapshot) {
      const previous = previousReading(this.seen.get(id), this.store.get(id)?.lastUsage);
      await this.store.updateUsage(id, result.snapshot);
      this.seen.set(id, result.snapshot);
      this.shared?.publish(id, result.snapshot);
      this.onSnapshot?.(id, previous, result.snapshot, true);
      if (!this.store.get(id)?.authAccountUuid) {
        const identity = await this.sync.identify(fresh.creds);
        const saved = this.store.get(id);
        if (identity && saved && (!profileIdentity(saved) || sameIdentity(profileIdentity(saved)!, identity))) {
          await this.store.updateIdentity(id, identity);
        }
      }
    } else {
      await this.recordError(id, result.error ?? "Failed to fetch usage", result.retryAfter);
    }
  }

  private async recordError(id: string, error: string, retryAfter?: number): Promise<void> {
    const prev = this.store.get(id)?.lastUsage;
    const snapshot: UsageSnapshot = {
      fetchedAt: Date.now(),
      windows: prev?.windows ?? [],
      sessionPercent: prev?.sessionPercent ?? null,
      weeklyPercent: prev?.weeklyPercent ?? null,
      error,
      retryAfter,
    };
    await this.store.updateUsage(id, snapshot);
    this.shared?.publish(id, snapshot);
  }
}
