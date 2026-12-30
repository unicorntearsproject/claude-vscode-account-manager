import * as fs from "fs";
import * as path from "path";
import { RunningStatus } from "./transcript";

/**
 * Claude Code keeps `<config dir>/sessions/<pid>.json` for each running session, and leaves it
 * behind when the process dies. The `.key` file beside it is a secret and is never opened.
 */
interface RunningRecord extends RunningStatus {
  pid: number;
  sessionId: string;
  procStart?: string;
  pidDomain?: string;
}

/** gone: the process ended, or its number belongs to another one now. */
export type ProcessCheck = "alive" | "gone" | "unsure";

/** Leftovers younger than this stay, whatever the process check says. */
export const LEFTOVER_AGE_MS = 24 * 3_600_000;

/** Start time of a process in clock ticks (field 22 of /proc/<pid>/stat); Linux only. */
function linuxStart(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

export function checkProcess(pid: number, procStart: string | undefined): ProcessCheck {
  try {
    process.kill(pid, 0);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ESRCH" ? "gone" : code === "EPERM" ? "alive" : "unsure";
  }
  if (process.platform !== "linux" || !procStart) return "alive";
  const start = linuxStart(pid);
  return start === undefined || start === procStart ? "alive" : "gone";
}

function readRecord(file: string): RunningRecord | undefined {
  try {
    const r = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (!Number.isInteger(r.pid) || (r.pid as number) <= 0 || typeof r.sessionId !== "string") return undefined;
    const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined);
    return { pid: r.pid as number, sessionId: r.sessionId, status: str(r.status), name: str(r.name), procStart: str(r.procStart), pidDomain: str(r.pidDomain) };
  } catch {
    return undefined; // being rewritten, or not ours to understand
  }
}

function recordFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return [];
  }
}

/** Session id → status, for sessions whose process is alive. */
export function readRunning(dir: string, check = checkProcess): Map<string, RunningStatus> {
  const running = new Map<string, RunningStatus>();
  for (const name of recordFiles(dir)) {
    const r = readRecord(path.join(dir, name));
    if (r && check(r.pid, r.procStart) === "alive") running.set(r.sessionId, { status: r.status, name: r.name });
  }
  return running;
}

/**
 * Removes the files dead processes left behind; returns how many sessions were cleaned up.
 * A record from another PID domain (a container, or another machine sharing the folder) looks
 * dead from here, so only domains with a live session on this machine count.
 */
export function cleanLeftovers(dir: string, now = Date.now(), check = checkProcess): number {
  const records = recordFiles(dir).map((name) => ({ name, r: readRecord(path.join(dir, name)) }));
  const here = new Set<string | undefined>();
  for (const { r } of records) if (r && check(r.pid, r.procStart) === "alive") here.add(r.pidDomain);
  let removed = 0;
  for (const { name, r } of records) {
    const file = path.join(dir, name);
    if (!r || name !== `${r.pid}.json` || !here.has(r.pidDomain) || check(r.pid, r.procStart) !== "gone") continue;
    try {
      if (now - fs.statSync(file).mtimeMs < LEFTOVER_AGE_MS) continue;
      for (const key of fs.readdirSync(dir)) {
        if (key.startsWith(`${r.pid}.`) && key.endsWith(".key") && now - fs.statSync(path.join(dir, key)).mtimeMs >= LEFTOVER_AGE_MS) {
          fs.unlinkSync(path.join(dir, key));
        }
      }
      fs.unlinkSync(file);
      removed++;
    } catch {
      /* another window or Claude Code itself was faster */
    }
  }
  return removed;
}
