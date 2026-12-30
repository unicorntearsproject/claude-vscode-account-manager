import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { readJsonObject, writeJsonAtomic } from "./sharedConfig";

/**
 * The account of each folder or workspace, one small file per workspace under the
 * extension's storage. `workspaceState` stays the truth; it can only be read once VS Code
 * hands over the extension context, which is too late for earlyAccount.ts.
 */
const HINTS_DIR = "window-accounts";
const HINT_VERSION = 1;

export interface WindowHint {
  id: string;
  /** When the last window on this workspace ended (epoch ms), to tell a reload from a reopen. */
  exitedAt?: number;
}

function hintPath(storageDir: string, workspace: string): string {
  const name = crypto.createHash("sha256").update(workspace).digest("hex").slice(0, 32);
  return path.join(storageDir, HINTS_DIR, `${name}.json`);
}

export function readWindowHint(storageDir: string, workspace: string): WindowHint | undefined {
  const raw = readJsonObject(hintPath(storageDir, workspace));
  if (raw?.version !== HINT_VERSION || raw.workspace !== workspace || typeof raw.id !== "string") {
    return undefined;
  }
  return { id: raw.id, exitedAt: typeof raw.exitedAt === "number" ? raw.exitedAt : undefined };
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
    if (raw?.version !== HINT_VERSION || typeof raw.workspace !== "string") continue;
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
