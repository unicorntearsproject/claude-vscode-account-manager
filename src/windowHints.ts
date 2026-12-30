import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { readJsonObject, writeJsonAtomic } from "./sharedConfig";

/**
 * The account of each folder or workspace, one small file per workspace under the extension's
 * storage, so it can be read while the extension loads (earlyAccount.ts) and read and changed
 * by other windows (the Sessions view).
 *
 * Version 2 files are the truth. Version 1 (2.2.2 and 2.3.0) was a copy of `workspaceState`,
 * which still wins over it; the window's next start turns it into version 2.
 */
export const HINTS_DIR = "window-accounts";
const HINT_VERSION = 2;
const isKnownVersion = (v: unknown): boolean => v === 1 || v === HINT_VERSION;

export interface WindowHint {
  id: string;
  /** When the last window on this workspace ended (epoch ms), to tell a reload from a reopen. */
  exitedAt?: number;
}

export function hintPath(storageDir: string, workspace: string): string {
  const name = crypto.createHash("sha256").update(workspace).digest("hex").slice(0, 32);
  return path.join(storageDir, HINTS_DIR, `${name}.json`);
}

export function readWindowHint(storageDir: string, workspace: string): WindowHint | undefined {
  const raw = readJsonObject(hintPath(storageDir, workspace));
  if (!isKnownVersion(raw?.version) || raw?.workspace !== workspace || typeof raw.id !== "string") {
    return undefined;
  }
  return { id: raw.id, exitedAt: typeof raw.exitedAt === "number" ? raw.exitedAt : undefined };
}

/** The workspace's account when the file is the truth: an id, null (shared login), or undefined. */
export function readAssignment(storageDir: string, workspace: string): string | null | undefined {
  const raw = readJsonObject(hintPath(storageDir, workspace));
  if (raw?.version !== HINT_VERSION || raw.workspace !== workspace) return undefined;
  return typeof raw.id === "string" || raw.id === null ? raw.id : undefined;
}

/**
 * Assigns a folder from any window. Workspaces with several folders that include it follow;
 * a folder without a record gets one.
 */
export function assignFolder(storageDir: string, folderUri: string, id: string | null): void {
  const dir = path.join(storageDir, HINTS_DIR);
  const workspaces = new Set<string>([folderUri]);
  try {
    for (const name of fs.readdirSync(dir)) {
      const raw = name.endsWith(".json") ? readJsonObject(path.join(dir, name)) : undefined;
      if (typeof raw?.workspace === "string" && raw.workspace.split("\n").includes(folderUri)) workspaces.add(raw.workspace);
    }
  } catch {
    /* no folder has a record yet */
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const workspace of workspaces) {
    writeJsonAtomic(hintPath(storageDir, workspace), { version: HINT_VERSION, workspace, id });
  }
}

/** Every recorded folder with its account; null is the shared login. Workspace files are left out. */
export function readFolderAccounts(storageDir: string): Map<string, string | null> {
  const result = new Map<string, string | null>();
  const dir = path.join(storageDir, HINTS_DIR);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return result;
  }
  for (const name of names) {
    const raw = readJsonObject(path.join(dir, name));
    if (!isKnownVersion(raw?.version) || typeof raw?.workspace !== "string") continue;
    if (typeof raw.id !== "string" && raw.id !== null) continue;
    for (const uri of raw.workspace.split("\n")) {
      if (!uri.startsWith("file://") || uri.endsWith(".code-workspace")) continue;
      try {
        result.set(fileURLToPath(uri), raw.id);
      } catch {
        /* not a path of this system */
      }
    }
  }
  return result;
}

/** Records the workspace's account; undefined is the shared login. */
export function writeWindowHint(storageDir: string, workspace: string, hint: WindowHint | undefined): void {
  const file = hintPath(storageDir, workspace);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomic(file, { version: HINT_VERSION, workspace, ...(hint ?? { id: null }) });
  } catch {
    /* without it the account is applied at activation, as before 2.2.2 */
  }
}
