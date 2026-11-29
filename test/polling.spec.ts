import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { check, section, finish } from "./harness";
import { proposalTrigger } from "../src/autoSwitch";
import { propose, rankAccounts, usable } from "../src/propose";
import { FETCH_TIMEOUT_MS, UsagePoller, fetchUsageNow, parseUsage, retryAfterFrom } from "../src/usage";
import { RequestQueue } from "../src/requestQueue";
import { LimitResetNotifier, retryDelay } from "../src/limitNotifier";
import { SharedPolling, claimMarker, decideLease, jitteredDelay } from "../src/pollLease";
import { UsageHistory } from "../src/usageHistory";
import { usedCapacityIn, usedBetweenReadings } from "../src/utilization";
import { buildTimeline } from "../src/availability";
import { CARRY_MS } from "../src/historySeries";
import { buildSpawnArgs, quoteCmdArg } from "../src/authStatus";
import { AccountProfile, OAuthCreds, UsageSnapshot, UsageWindow } from "../src/types";
import { HistoryPoint } from "../src/historyTypes";

const H = 3_600_000;
const win = (kind: string, percent: number, resetsAt: string | null = null): UsageWindow => ({ kind, label: kind, percent, severity: "normal", resetsAt });
const snap = (windows: UsageWindow[], fetchedAt = 1): UsageSnapshot => ({
  fetchedAt,
  windows,
  sessionPercent: windows.find((w) => w.kind === "session")?.percent ?? null,
  weeklyPercent: windows.find((w) => w.kind === "weekly_all")?.percent ?? null,
});
const on = { enabled: true, thresholdPercent: 95, countdownSeconds: 30 };

async function main(): Promise<void> {
  section("autoSwitch crossings");
  const r1 = "2026-01-01T05:00:00.000Z";
  const r2 = "2026-01-01T10:00:00.000Z";
  check("no previous reading: nothing", proposalTrigger(undefined, snap([win("session", 99, r1)]), on) === undefined);
  check("crossing the threshold counts down", proposalTrigger(snap([win("session", 90, r1)]), snap([win("session", 96, r1)]), on)?.countdown === true);
  check("staying above does not trigger again", proposalTrigger(snap([win("session", 96, r1)]), snap([win("session", 97, r1)]), on) === undefined);
  check("100% proposes without countdown when switching is off", proposalTrigger(snap([win("session", 90, r1)]), snap([win("session", 100, r1)]), { ...on, enabled: false })?.countdown === false);
  check("a new 5h cycle at 96% after a 97% one is a new crossing", proposalTrigger(snap([win("session", 97, r1)]), snap([win("session", 96, r2)]), on)?.kind === "session");
  check("reset-time jitter within a cycle is not a new cycle", proposalTrigger(snap([win("session", 97, r1)]), snap([win("session", 98, "2026-01-01T05:00:00.600Z")]), on) === undefined);
  check("weekly model limit ran out proposes without countdown", proposalTrigger(snap([win("weekly_fable", 90)]), snap([win("weekly_fable", 100)]), on)?.kind === "weekly_fable");

  section("propose usable()");
  const acc = (id: string, windows: UsageWindow[]) => ({ id, label: id, windows });
  const modelOut = acc("m", [win("session", 10), win("weekly_all", 10), win("weekly_fable", 100)]);
  const weeklyOut = acc("w", [win("session", 10), win("weekly_all", 100)]);
  check("model-only limit used up: usable for the 5h limit", usable(modelOut, "session"));
  check("model-only limit used up: usable for weekly_all", usable(modelOut, "weekly_all"));
  check("model-only limit used up: not usable for that model", !usable(modelOut, "weekly_fable"));
  check("used-up weekly_all blocks every proposal", !usable(weeklyOut, "session"));
  check("ranking includes the model-limited account for session", rankAccounts([modelOut, weeklyOut], "session").map((a) => a.id).join() === "m");
  check("propose picks it", propose([modelOut], "session")?.account.id === "m");

  section("usage parsing");
  const parsed = parseUsage({
    limits: [
      { kind: "weekly_scoped", group: "weekly", percent: 70, scope: { model: { display_name: "Fable" } } },
      { kind: "weekly_all", group: "weekly", percent: 20 },
      { kind: "session", group: "session", percent: 5 },
    ],
  });
  check("weekly percent is weekly_all even when a model limit comes first", parsed.weeklyPercent === 20 && parsed.sessionPercent === 5);
  check("weekly falls back to a model limit when there is no weekly_all", parseUsage({ limits: [{ kind: "weekly_opus", group: "weekly", percent: 33 }] }).weeklyPercent === 33);

  section("retry-after and timeouts");
  const now = 1_000_000;
  check("Retry-After seconds", retryAfterFrom("120", now) === now + 120_000);
  check("Retry-After http date", retryAfterFrom(new Date(now + 90_000).toUTCString(), now) <= now + 90_000 + 1000);
  check("missing header: 5 minutes", retryAfterFrom(null, now) === now + 300_000);
  check("tiny value is raised to 30s", retryAfterFrom("1", now) === now + 30_000);
  check("huge value is capped at 1h", retryAfterFrom("999999", now) === now + 3_600_000);
  const creds: OAuthCreds = { accessToken: "a", refreshToken: "r", expiresAt: 0, scopes: [] };
  const r429 = await fetchUsageNow(creds, (async () => new Response("", { status: 429, headers: { "retry-after": "60" } })) as typeof fetch);
  check("429 honours Retry-After", r429.status === 429 && r429.retryAfter !== undefined && r429.retryAfter - Date.now() <= 60_000 && r429.retryAfter - Date.now() > 50_000);
  let signal: AbortSignal | undefined;
  await fetchUsageNow(creds, (async (_u: unknown, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return new Response("{}", { status: 200 });
  }) as typeof fetch);
  check("usage fetch passes a timeout signal", signal instanceof AbortSignal && FETCH_TIMEOUT_MS === 15_000);
  const timedOut = await fetchUsageNow(creds, (async () => {
    const e = new Error("The operation was aborted due to timeout");
    e.name = "TimeoutError";
    throw e;
  }) as typeof fetch);
  check("a timed-out fetch is a clean error, not a hang", timedOut.status === 0 && /timed out/.test(timedOut.error ?? ""));

  section("request queue jitter");
  const q = new RequestQueue(100, 0.5, () => 1);
  const t0 = Date.now();
  await q.run(async () => 1);
  await q.run(async () => 2);
  check("gap includes jitter (150ms with random=1)", Date.now() - t0 >= 140);

  section("cmd.exe quoting");
  check("quotes a plain path", quoteCmdArg("C:\\Program Files\\claude.cmd") === '"C:\\Program Files\\claude.cmd"');
  check("refuses %VAR%", (() => { try { quoteCmdArg("%COMSPEC%"); return false; } catch { return true; } })());
  check("refuses a double quote", (() => { try { quoteCmdArg('x" & calc & "'); return false; } catch { return true; } })());
  const [exe, args] = buildSpawnArgs("C:\\x\\claude.cmd", ["auth", "status"], "win32");
  check("win32 .cmd goes through cmd.exe /d /s /c", exe === "cmd.exe" && args.slice(0, 3).join(" ") === "/d /s /c" && args[3] === '"call "C:\\x\\claude.cmd" "auth" "status""');
  check("other platforms spawn directly", buildSpawnArgs("claude", ["a"], "linux")[0] === "claude");

  section("history: reset detection by resetsAt");
  const pt = (t: number, v: number, r?: string): HistoryPoint => ({ t, id: "a", w: { session: v }, r: r ? { session: r } : undefined });
  check("same cycle, lower value = noise, not a reset", usedBetweenReadings(pt(0, 60, r1), pt(1, 58, r1), "session") === 0);
  check("moved reset time = new cycle, counts the new level", usedBetweenReadings(pt(0, 90, r1), pt(1, 4, r2), "session") === 4);
  check("without reset times a drop is a reset", usedBetweenReadings(pt(0, 90), pt(1, 4), "session") === 4);
  check("a small dip in the same cycle adds no utilization spike (was +48)", usedCapacityIn([pt(0, 50, r1), pt(60_000, 48, r1), pt(120_000, 50, r1)], "session", 0, 200_000) === 2);
  check("CARRY_MS covers a 30 minute interval", CARRY_MS > 1800 * 1000);

  section("history: dedupe, order and retention by day");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hist-"));
  const history = new UsageHistory(dir);
  const t1 = Date.UTC(2026, 5, 20, 12);
  check("first reading written", await history.record("a", snap([win("session", 10, r1)]), {}, t1));
  check("late (older) reading is skipped", !(await history.record("a", snap([win("session", 5, r1)]), {}, t1 - 1000)));
  await history.record("a", snap([win("session", 20, r1)]), {}, t1 + 2 * 86_400_000);
  await history.record("a", snap([win("session", 30, r1)]), {}, t1 + 3 * 86_400_000);
  await history.prune(1, t1 + 3 * 86_400_000 + H);
  const left = await history.query(0, Date.UTC(2027, 0, 1));
  check("retention 1 day inside one month file keeps only the last day", left.length === 1 && left[0].w.session === 30);
  const old = new UsageHistory(fs.mkdtempSync(path.join(os.tmpdir(), "hist-")));
  await old.record("a", snap([win("session", 1)]), {}, Date.UTC(2026, 0, 5));
  await old.prune(90, Date.UTC(2026, 5, 1));
  check("whole old month removed", (await old.query(0, Date.UTC(2027, 0, 1))).length === 0);

  section("availability after a reset");
  const nowT = Date.UTC(2026, 5, 20, 12);
  const stale = { id: "a", windows: [{ kind: "session", label: "5h", percent: 100, resetsAt: new Date(nowT - H).toISOString() }] };
  const tl = buildTimeline(stale, [], nowT - 2 * H, nowT + 6 * H, nowT);
  const future = tl.overall.filter((s) => s.projected);
  check("a passed reset is projected free, not limited", future.length > 0 && future.every((s) => s.state === "free") && tl.nextAvailableAt === nowT);
  const live = { id: "a", windows: [{ kind: "session", label: "5h", percent: 100, resetsAt: new Date(nowT + H).toISOString() }] };
  const tl2 = buildTimeline(live, [], nowT, nowT + 4 * H, nowT);
  check("a future reset stays limited until then", tl2.overall[0].state === "limited" && tl2.overall[0].end === nowT + H);

  section("limit-reset notifier: retries and shared claim");
  const prof = (windows: UsageWindow[]): AccountProfile => ({ id: "p", label: "P", addedAt: 0, order: 0, lastUsage: snap(windows) });
  let rechecks = 0;
  const n = new LimitResetNotifier(() => undefined, () => { rechecks++; });
  const reset = nowT - 10 * 60_000; // already passed
  n.schedule([prof([win("session", 100, new Date(reset).toISOString())])], nowT);
  check("a passed reset that still reads 100% gets a retry scheduled", n.pending().length === 1);
  n.schedule([prof([win("session", 100, new Date(reset).toISOString())])], nowT + 1000);
  check("scheduling again does not stack timers", n.pending().length === 1);
  n.schedule([prof([win("session", 40, new Date(reset).toISOString())])], nowT + 2000);
  check("no retry once the limit is below 100%", n.pending().length === 0);
  n.dispose();
  check("retry delay grows and is capped", retryDelay(0) === 30_000 && retryDelay(1) === 60_000 && retryDelay(20) === 15 * 60_000);
  const claimed = new Set<string>();
  let toasts = 0;
  const claim = (k: string) => (claimed.has(k) ? false : (claimed.add(k), true));
  const a = new LimitResetNotifier(() => toasts++, () => undefined, claim);
  const b = new LimitResetNotifier(() => toasts++, () => undefined, claim);
  const before = snap([win("session", 100, r1)]);
  const after = snap([win("session", 3, r2)]);
  a.onSnapshot("p", before, after);
  b.onSnapshot("p", before, after);
  check("two windows, one toast", toasts === 1);
  const mdir = fs.mkdtempSync(path.join(os.tmpdir(), "mark-"));
  check("file marker: first claim wins, second loses", claimMarker(mdir, "k") && !claimMarker(mdir, "k") && claimMarker(mdir, "k2"));

  section("polling lease");
  const alive = () => true;
  check("no lease: take", decideLease(null, "me", 10, alive) === "take");
  check("own live lease: keep", decideLease({ owner: "me", pid: 1, expiresAt: 20 }, "me", 10, alive) === "keep");
  check("other live lease: follow", decideLease({ owner: "x", pid: 1, expiresAt: 20 }, "me", 10, alive) === "follow");
  check("expired lease: take", decideLease({ owner: "x", pid: 1, expiresAt: 5 }, "me", 10, alive) === "take");
  check("dead holder: take", decideLease({ owner: "x", pid: 1, expiresAt: 20 }, "me", 10, () => false) === "take");
  check("jitter stays within +-10%", jitteredDelay(1000, 0) === 900 && jitteredDelay(1000, 1) === 1100);
  const ldir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-"));
  const w1 = new SharedPolling(ldir);
  const w2 = new SharedPolling(ldir);
  check("first window leads, second follows", w1.acquire(60_000) && !w2.acquire(60_000));
  w1.publish("p", snap([win("session", 12)], 5));
  check("followers read the leader's snapshot", w2.readSnapshots().p?.sessionPercent === 12);
  w1.release();
  check("after release another window leads", w2.acquire(60_000));

  section("poller: leader/follower and per-window previous reading (H7)");
  const fakeStore = (initial: UsageSnapshot | undefined) => {
    const p: AccountProfile = { id: "p", label: "P", addedAt: 0, order: 0, lastUsage: initial };
    return {
      list: () => [p],
      get: () => p,
      updateUsage: async (_id: string, s: UsageSnapshot) => { p.lastUsage = s; },
      updateIdentity: async () => undefined,
      getActiveId: () => "p",
    };
  };
  const fakeSync = { syncCurrent: async () => ({}), getFreshCreds: async () => ({ ok: true, creds }), identify: async () => undefined };
  const seenPrev: (number | undefined)[] = [];
  const store = fakeStore(snap([win("session", 96)], 1));
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ limits: [{ kind: "session", group: "session", percent: 97 }] }), { status: 200 })) as typeof fetch;
  try {
    const poller = new UsagePoller(store as never, fakeSync as never, () => 0, () => undefined, (_id, prev) => { seenPrev.push(prev?.sessionPercent ?? undefined); });
    // another window already wrote 96% to the shared store: the previous reading must still be this window's own
    await poller.pollOne("p", true);
    store.get().lastUsage = snap([win("session", 96)], 2); // another window overwrote the store
    await poller.pollOne("p", true);
    check("previous = this window's last reading, not what another window stored", seenPrev[1] === 97);
    const leaderPoller = new UsagePoller(store as never, fakeSync as never, () => 240, () => undefined, undefined, undefined, new SharedPolling(fs.mkdtempSync(path.join(os.tmpdir(), "p-"))));
    await leaderPoller.pollAll(false);
    check("leader fetches and publishes", store.get().lastUsage?.sessionPercent === 97);
    leaderPoller.stop();
  } finally {
    globalThis.fetch = origFetch;
  }
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-"));
  const lead = new SharedPolling(sdir);
  lead.acquire(60_000);
  lead.publish("p", snap([win("session", 55)], 100));
  let fetches = 0;
  globalThis.fetch = (async () => { fetches++; return new Response("{}", { status: 200 }); }) as typeof fetch;
  try {
    const fstore = fakeStore(snap([win("session", 10)], 1));
    const got: boolean[] = [];
    const follower = new UsagePoller(fstore as never, fakeSync as never, () => 240, () => undefined, (_i, _p, _n, fetched) => { got.push(fetched); }, undefined, new SharedPolling(sdir));
    await follower.pollAll(false);
    check("follower does not fetch, takes the shared snapshot", fetches === 0 && fstore.get().lastUsage?.sessionPercent === 55 && got[0] === false);
  } finally {
    globalThis.fetch = origFetch;
  }

  finish();
}

void main();
