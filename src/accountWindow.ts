import * as vscode from "vscode";
import { AccountStore } from "./accountStore";
import { CredentialSync } from "./credentialSync";
import { hasUsableOAuthCreds } from "./credentialValidation";
import { ProfileActivityRegistry } from "./profileActivity";
import { WindowAccount } from "./windowAccount";

export interface AccountWindowResult {
  ok: boolean;
  message: string;
}

/**
 * Opens a new VS Code window that starts on a chosen account. It is a shortcut for
 * File > New Window followed by Switch: the account is handed to the new window, which
 * applies it when it starts (see WindowAccount).
 */
export class AccountWindowService {
  constructor(
    private readonly store: AccountStore,
    private readonly sync: CredentialSync,
    private readonly windows: WindowAccount,
    private readonly profileActivity?: ProfileActivityRegistry
  ) {}

  async open(id: string): Promise<AccountWindowResult> {
    const profile = this.store.get(id);
    if (!profile) {
      return { ok: false, message: "Profile not found." };
    }
    const creds = await this.store.getCreds(id);
    if (!creds) {
      return { ok: false, message: `No stored credentials for "${profile.label}".` };
    }
    if (!hasUsableOAuthCreds(creds)) {
      return {
        ok: false,
        message:
          `"${profile.label}" needs reauthorization. Use "Claude: Reauthorize account profile" for this profile first.`,
      };
    }
    if (this.profileActivity?.isActive(id, { excludeSelf: true })) {
      return {
        ok: false,
        message:
          `"${profile.label}" is already active in another VS Code window. ` +
          "Close or switch that window before opening another session for the same account.",
      };
    }
    const current = await this.sync.syncCurrent();
    if (current.ownerId === id) {
      return {
        ok: false,
        message:
          `"${profile.label}" is the account of this window. ` +
          "Switch this window to another account first, so two sessions do not share one refresh token.",
      };
    }

    const releasePending = this.profileActivity?.markPending(id);
    const prepared = await this.sync.prepareHomeDir(id);
    if (!prepared.ok) {
      releasePending?.();
      return {
        ok: false,
        message: prepared.deferred
          ? `Token refresh is already running for "${profile.label}". Try again in a few seconds.`
          : `"${profile.label}" needs reauthorization. Use "Claude: Reauthorize account profile" first.`,
      };
    }

    this.windows.handOverToNewWindow(id);
    try {
      await vscode.commands.executeCommand("workbench.action.newWindow");
    } catch (e) {
      releasePending?.(); // the window never opened: do not keep the account blocked
      return { ok: false, message: `Could not open a new window: ${(e as Error).message}` };
    }
    return { ok: true, message: `Opened a new window on "${profile.label}".` };
  }
}
