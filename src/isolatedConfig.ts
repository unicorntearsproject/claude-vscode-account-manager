import * as path from "path";
import * as vscode from "vscode";

/** Profile ids are UUIDs; they are used as folder names, so nothing else is accepted. */
const SAFE_ID = /^[0-9a-fA-F][0-9a-fA-F-]{7,63}$/;

export function isSafeProfileId(id: unknown): id is string {
  return typeof id === "string" && SAFE_ID.test(id);
}

export function getAccountConfigDir(context: vscode.ExtensionContext, id: string): string {
  if (!isSafeProfileId(id)) {
    throw new Error("Invalid account id.");
  }
  return path.join(context.globalStorageUri.fsPath, "account-configs", id);
}
