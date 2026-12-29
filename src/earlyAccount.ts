import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { rememberStartupConfigDirEnv } from "./credentials";
import { isSafeProfileId } from "./isolatedConfig";
import { claimPending } from "./pendingWindows";
import { readWindowHint } from "./windowHints";

/** This extension's storage folder name: its ID (publisher.name). */
export const STORAGE_FOLDER = "unicorntearsproject.claude-vscode-account-manager";
/** A host that starts this soon after the last one ended is a reload, not a reopen. */
export const RELOAD_GAP_MS = 15_000;

let earlyClaim: { id: string | null } | undefined;

/** The pending assignment {@link applyEarlyAccount} took for this window, once. */
export function takeEarlyClaim(): { id: string | null } | undefined {
  const claim = earlyClaim;
  earlyClaim = undefined;
  return claim;
}

/** Identifies the open folder or workspace; undefined in an empty window. */
export function workspaceKey(): string | undefined {
  const { workspaceFile, workspaceFolders } = vscode.workspace;
  if (workspaceFile) {
    return workspaceFile.toString();
  }
  return workspaceFolders?.length ? workspaceFolders.map((f) => String(f.uri)).join("\n") : undefined;
}

/** The setting that reapplies a folder's or workspace's last account when it is opened again. */
export function restoreOnReopen(): boolean {
  return vscode.workspace.getConfiguration("claudeVscodeAccountManager").get<boolean>("restoreAccountOnReopen", true);
}

/**
 * The extension's global storage, worked out from VS Code's code cache path
 * (`<user data>/CachedData/<commit>`), because no extension context exists yet.
 */
export function guessStorageDir(env: NodeJS.ProcessEnv): string | undefined {
  const cache = env.VSCODE_CODE_CACHE_PATH;
  if (!cache || path.basename(path.dirname(cache)) !== "CachedData") {
    return undefined;
  }
  return path.join(path.dirname(path.dirname(cache)), "User", "globalStorage", STORAGE_FOLDER);
}

/**
 * Sets CLAUDE_CONFIG_DIR while this extension's code loads, before any `activate` runs.
 *
 * Claude Code picks the `.claude.json` whose login it watches once, in its `activate`. A
 * restored Claude panel activates it before our `activate`; without the variable it would
 * watch the shared login while its sessions use this window's account, and every tab would
 * re-check the login once a minute. VS Code loads the code of all extensions that wait for
 * the same event before it activates them, so this runs in time (package.json lists Claude
 * Code's early events). {@link WindowAccount.start} then does the full job, and corrects
 * the variable should the two ever disagree.
 */
export function applyEarlyAccount(): void {
  rememberStartupConfigDirEnv(); // the shared login's dir, before it is replaced
  const storageDir = guessStorageDir(process.env);
  if (!storageDir) {
    return;
  }
  const id = earlyAccountId(storageDir);
  if (!isSafeProfileId(id)) {
    return;
  }
  const dir = path.join(storageDir, "account-configs", id);
  if (fs.existsSync(path.join(dir, ".claude.json"))) {
    process.env.CLAUDE_CONFIG_DIR = dir;
  }
}

function earlyAccountId(storageDir: string): string | null | undefined {
  const workspace = workspaceKey();
  if (!workspace) {
    const id = claimPending(storageDir, false);
    if (id !== undefined) {
      earlyClaim = { id };
    }
    return id;
  }
  const hint = readWindowHint(storageDir, workspace);
  const reloaded = hint?.exitedAt !== undefined && Date.now() - hint.exitedAt < RELOAD_GAP_MS;
  return hint && (reloaded || restoreOnReopen()) ? hint.id : undefined;
}
