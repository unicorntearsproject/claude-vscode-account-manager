import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { UsageSnapshot } from "./types";

/**
 * One VS Code window leads the usage polling; the others read what it fetched. Every window
 * polling every account made 429s likely. The lead is a lease file (like profileActivity.ts):
 * the holder renews it on each poll tick and it expires when the holder stops or dies.
 */

export interface LeaseRecord {
  owner: string;
  pid: number;
  expiresAt: number;
}

export type LeaseDecision = "keep" | "take" | "follow";

/** What a window should do given the lease currently on disk. Pure, so it can be tested. */
export function decideLease(
  current: LeaseRecord | null,
  me: string,
  now: number,
  pidAlive: (pid: number) => boolean
): LeaseDecision {
  if (current && current.owner === me && current.expiresAt > now) return "keep";
  if (!current || current.expiresAt <= now || !pidAlive(current.pid)) return "take";
  return "follow";
}

/** Next tick delay: the interval with up to +-10% jitter, so windows do not poll in step. */
export function jitteredDelay(intervalMs: number, random = Math.random()): number {
  return Math.round(intervalMs * (0.9 + 0.2 * random));
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${crypto.randomUUID()}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      if (!["EEXIST", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      fs.unlinkSync(file);
      fs.renameSync(tmp, file);
    }
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* already absent */
    }
    throw e;
  }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** The polling lease plus the usage snapshots the leader shares, both under one directory. */
export class SharedPolling {
  private readonly leaseFile: string;
  private readonly snapshotFile: string;
  private readonly me = crypto.randomUUID();

  constructor(dir: string, private readonly now: () => number = Date.now) {
    this.leaseFile = path.join(dir, "poll-lease.json");
    this.snapshotFile = path.join(dir, "shared-usage.json");
  }

  /** Takes or renews the lead for `ttlMs`; false when another live window holds it. */
  acquire(ttlMs: number): boolean {
    try {
      const now = this.now();
      const decision = decideLease(readJson<LeaseRecord>(this.leaseFile), this.me, now, pidAlive);
      if (decision === "follow") return false;
      const record: LeaseRecord = { owner: this.me, pid: process.pid, expiresAt: now + ttlMs };
      writeAtomic(this.leaseFile, JSON.stringify(record));
      // Two windows taking an expired lease at once: the last writer wins, the other sees it here.
      return readJson<LeaseRecord>(this.leaseFile)?.owner === this.me;
    } catch {
      return true; // no usable storage: poll on our own, as before
    }
  }

  /** Gives the lead up (window closing), so another window takes over at its next tick. */
  release(): void {
    if (readJson<LeaseRecord>(this.leaseFile)?.owner !== this.me) return;
    try {
      fs.unlinkSync(this.leaseFile);
    } catch {
      /* already absent */
    }
  }

  /** Merges one fetched snapshot into the shared file. */
  publish(id: string, snapshot: UsageSnapshot): void {
    try {
      const all = readJson<Record<string, UsageSnapshot>>(this.snapshotFile) ?? {};
      all[id] = snapshot;
      writeAtomic(this.snapshotFile, JSON.stringify(all));
    } catch {
      /* sharing is an optimization */
    }
  }

  readSnapshots(): Record<string, UsageSnapshot> {
    const all = readJson<Record<string, UsageSnapshot>>(this.snapshotFile);
    return all && typeof all === "object" ? all : {};
  }
}

/**
 * Claims a one-time marker (e.g. "limit X of account Y reset at T") across windows: true for
 * the first window that asks, false for the others. Old markers are removed.
 */
export function claimMarker(dir: string, key: string, now = Date.now(), keepMs = 7 * 86_400_000): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const name of fs.readdirSync(dir)) {
      try {
        if (now - fs.statSync(path.join(dir, name)).mtimeMs > keepMs) fs.unlinkSync(path.join(dir, name));
      } catch {
        /* raced with another window */
      }
    }
    const file = path.join(dir, crypto.createHash("sha256").update(key).digest("hex").slice(0, 32) + ".marker");
    fs.writeFileSync(file, key, { flag: "wx", mode: 0o600 });
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EEXIST" ? false : true; // unknown: better a duplicate toast than none
  }
}
