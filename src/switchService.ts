import * as vscode from "vscode";
import { AccountStore } from "./accountStore";
import { CredentialSync } from "./credentialSync";
import { hasUsableOAuthCreds } from "./credentialValidation";
import { CredentialsManager } from "./credentials";
import { defaultProfileLabel } from "./identity";

export interface SwitchResult {
  ok: boolean;
  message: string;
  reauthProfileId?: string;
}

/** What the switch needs from WindowAccount. */
export interface WindowAssigner {
  readonly previousId: string | undefined;
  assign(id: string | undefined): Promise<void>;
}

/**
 * Orchestration: capturing the current account, switching this window to another account
 * (see WindowAccount), reloading the window, and undoing the last switch.
 */
export class SwitchService {
  constructor(
    private readonly store: AccountStore,
    private readonly credentials: CredentialsManager,
    private readonly sync: CredentialSync,
    _isActiveElsewhere: (id: string) => boolean = () => false,
    private readonly windows?: WindowAssigner,
    /** Keeps an account from being taken by another window until this one has reloaded. */
    private readonly reserve?: (id: string) => void
  ) {}

  /**
   * Saves the currently logged-in account (Claude Code's stored login) as a new profile, named
   * after its email (the user can rename it afterwards). `createdId` is set when a
   * new profile was added.
   */
  async captureCurrent(): Promise<{ ok: boolean; message: string; createdId?: string }> {
    const creds = await this.credentials.readCurrent();
    if (!creds) {
      return {
        ok: false,
        message: "No Claude Code login was found. Log in to Claude Code and try again.",
      };
    }
    if (!hasUsableOAuthCreds(creds)) {
      return {
        ok: false,
        message:
          "Current Claude credentials are incomplete. Run Claude: Log in from terminal, finish login, then save the account again.",
      };
    }

    const owner = await this.sync.resolveFileOwner(this.credentials.getConfigDir());
    if (owner.ownerId) {
      const existing = this.store.get(owner.ownerId);
      await this.sync.syncCurrent();
      return {
        ok: true,
        message: `Updated saved profile "${existing?.label ?? owner.ownerId}".`,
      };
    }

    const profile = await this.store.addFromCreds(defaultProfileLabel(owner.identity, creds), creds, {
      identity: owner.identity,
    });
    await this.sync.captureOAuthAccount(profile.id, this.credentials.getConfigDir());
    return { ok: true, message: `Saved profile "${profile.label}".`, createdId: profile.id };
  }

  /** Switches this window to the given profile and reloads it so Claude Code picks it up. */
  async switchTo(id: string): Promise<SwitchResult> {
    const profile = this.store.get(id);
    if (!profile) {
      return { ok: false, message: "Profile not found." };
    }
    const stored = await this.store.getCreds(id);
    if (!stored || !hasUsableOAuthCreds(stored)) {
      return {
        ok: false,
        message:
          `"${profile.label}" needs reauthorization. Its stored credentials are incomplete, so it was not written to Claude Code.`,
        reauthProfileId: id,
      };
    }

    // Capture the outgoing login first: Claude Code may have rotated it since the
    // last poll, and that rotation must reach its profile before the file changes.
    const current = await this.sync.syncCurrent();
    if (current.ownerId === id) {
      return { ok: false, message: `"${profile.label}" is already active.` };
    }
    if (!this.windows) {
      return { ok: false, message: "Per-window accounts are not available." };
    }

    // An account that already owns the shared login (terminals, windows never switched)
    // is used from there. A second copy in this window's own dir would fork its
    // single-use refresh token: whichever Claude Code refreshes first logs the other out.
    if ((await this.sync.sharedLoginOwner()) === id) {
      await this.windows.assign(undefined);
      this.reserve?.(id);
      await this.offerReload(`Switched to "${profile.label}" (the shared Claude Code login).`);
      return { ok: true, message: `Switched to "${profile.label}".` };
    }

    // The window's own config dir gets the newest login of the account (under Claude
    // Code's lock); the shared login that other windows and terminals use is left alone.
    const prepared = await this.sync.prepareHomeDir(id);
    if (!prepared.ok) {
      if (prepared.deferred) {
        return { ok: false, message: "Claude Code is refreshing its login right now. Try again in a few seconds." };
      }
      return {
        ok: false,
        message: `"${profile.label}" needs reauthorization: its saved login was rejected by Claude.`,
        reauthProfileId: id,
      };
    }
    await this.windows.assign(id);
    // Only the reload makes the window use it: the active account is whatever the window's
    // login turns out to be then, not what was merely picked here. Hold it for others meanwhile.
    this.reserve?.(id);

    await this.offerReload(`Switched to "${profile.label}".`);
    return { ok: true, message: `Switched to "${profile.label}".` };
  }

  /** Undoes the last switch of this window: back to its previous account, or the shared login. */
  async undoSwitch(): Promise<{ ok: boolean; message: string }> {
    const previous = this.windows?.previousId;
    if (previous === undefined || !this.windows) {
      return { ok: false, message: "This window has not switched accounts, so there is nothing to undo." };
    }
    if (previous) {
      const res = await this.switchTo(previous);
      return { ok: res.ok, message: res.ok ? "Restored the previous account." : res.message };
    }
    await this.windows.assign(undefined);
    await this.offerReload("Restored the shared Claude Code login.");
    return { ok: true, message: "Restored the shared Claude Code login." };
  }

  /** Puts this window's folder back on the shared login. */
  async useSharedLogin(): Promise<{ ok: boolean; message: string }> {
    if (!this.windows) {
      return { ok: false, message: "Per-window accounts are not available." };
    }
    await this.windows.assign(undefined);
    await this.offerReload("This window now uses the shared Claude Code login.");
    return { ok: true, message: "Switched to the shared login." };
  }

  /** Reload the window automatically or after confirmation (per setting). */
  async offerReload(context: string): Promise<void> {
    const auto = vscode.workspace
      .getConfiguration("claudeVscodeAccountManager")
      .get<boolean>("autoReloadAfterSwitch", false);

    if (auto) {
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
      return;
    }

    const choice = await vscode.window.showInformationMessage(
      `${context} Reload this window so its Claude Code uses the new account.`,
      "Reload now",
      "Later"
    );
    if (choice === "Reload now") {
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
    }
  }
}
