import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { readJsonObject } from "./sharedConfig";

const PENDING_DIR = "pending-windows";

/**
 * An account promised to a window that does not exist yet (or is about to reload),
 * kept as one file per promise under the extension's storage. A window claims one by
 * renaming the file, which only one claimant can win, so several windows opened at
 * once each get their own account.
 */
export interface PendingAssignment {
  /** The account to use; null puts the window back on the shared login. */
  id: string | null;
  at: number;
  ttlMs: number;
  /** "folderless": only a window with no folder open may take it. "any": any new window. */
  scope: "folderless" | "any";
}

export function writePending(storageDir: string, record: PendingAssignment): void {
  try {
    const dir = path.join(storageDir, PENDING_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${crypto.randomUUID()}.json`);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  } catch {
    /* without it the window just starts on the shared login */
  }
}

/**
 * Takes the oldest pending assignment this window may have. `undefined` when there is
 * none; `null` when the assignment says "shared login". Only a host that started after
 * the record was written can take it, so windows restored at startup never do.
 */
export function claimPending(
  storageDir: string,
  hasWorkspace: boolean,
  hostStartedAt = Date.now() - process.uptime() * 1000
): string | null | undefined {
  const dir = path.join(storageDir, PENDING_DIR);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return undefined;
  }
  const now = Date.now();
  const records: Array<{ file: string; record: PendingAssignment }> = [];
  for (const name of names) {
    const file = path.join(dir, name);
    const record = readJsonObject(file) as unknown as PendingAssignment | undefined;
    if (!record || typeof record.at !== "number" || now - record.at > (record.ttlMs ?? 0)) {
      remove(file);
      continue;
    }
    records.push({ file, record });
  }
  records.sort((a, b) => a.record.at - b.record.at);
  for (const { file, record } of records) {
    if (hostStartedAt < record.at - 2000) {
      continue; // this window was there before the record: not meant for it
    }
    if (record.scope === "folderless" && hasWorkspace) {
      continue;
    }
    const claimed = `${file}.claimed-${process.pid}`;
    try {
      fs.renameSync(file, claimed); // only one claimant wins
    } catch {
      continue;
    }
    remove(claimed);
    return record.id;
  }
  return undefined;
}

function remove(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* best effort */
  }
}
