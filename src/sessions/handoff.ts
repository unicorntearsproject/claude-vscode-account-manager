import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { readJsonObject, writeJsonAtomic } from "../sharedConfig";

/** A session to open in the window of its folder: one file per folder, claimed once. */
const TTL_MS = 60_000;

export const handoffDir = (storeDir: string): string => path.join(storeDir, "handoff");

const fileOf = (storeDir: string, folder: string): string =>
  path.join(handoffDir(storeDir), crypto.createHash("sha256").update(folder).digest("hex").slice(0, 32) + ".json");

export function leaveHandoff(storeDir: string, folder: string, sessionId: string, now = Date.now()): void {
  fs.mkdirSync(handoffDir(storeDir), { recursive: true });
  writeJsonAtomic(fileOf(storeDir, folder), { folder, sessionId, at: now });
}

/** Takes the session left for one of `folders`, if any; only one window gets it. */
export function claimHandoff(storeDir: string, folders: string[], now = Date.now()): string | undefined {
  for (const folder of folders) {
    const file = fileOf(storeDir, folder);
    if (!fs.existsSync(file)) continue;
    const mine = `${file}.claimed-${process.pid}`;
    try {
      fs.renameSync(file, mine);
    } catch {
      continue; // another window took it
    }
    const raw = readJsonObject(mine);
    fs.rmSync(mine, { force: true });
    if (raw?.folder === folder && isSessionId(raw.sessionId) && typeof raw.at === "number" && now - raw.at < TTL_MS) {
      return raw.sessionId;
    }
  }
  return undefined;
}

export function isSessionId(id: unknown): id is string {
  return typeof id === "string" && /^[0-9a-fA-F-]{36}$/.test(id);
}
