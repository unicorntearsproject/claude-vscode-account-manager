import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { CredentialsManager, rememberStartupConfigDirEnv, sharedConfigDir, sharedConfigFile } from "./credentials";
import { linkSharedEntries, mergeBackClaudeJson, readJsonObject, seedClaudeJson } from "./sharedConfig";
import { AccountProfile } from "./types";

const ASSIGNED_KEY = "claudeVscodeAccountManager.windowAccountId";
const PREVIOUS_KEY = "claudeVscodeAccountManager.windowPreviousAccountId";
const PENDING_DIR = "pending-windows";
const ASSIGN_TTL_MS = 10 * 60_000;
const CONTINUE_TTL_MS = 20_000;
const FLUSH_INTERVAL_MS = 5 * 60_000;
const CLAUDE_CODE_EXTENSION = "anthropic.claude-code";
const RESTORE_SETTING = "restoreAccountOnReopen";
/** Marks a host that ended for a reload rather than a close (see {@link isReload}). */
const EXIT_MARKER = "window-exit";
const RELOAD_GAP_MS = 15_000;

/**
 * An account promised to a window that does not exist yet (or is about to reload),
 * kept as one file per promise under the extension's storage. A window claims one by
 * renaming the file, which only one claimant can win, so several windows opened at
 * once each get their own account.
 */
interface PendingAssignment {
  /** The account to use; null puts the window back on the shared login. */
  id: string | null;
  at: number;
  ttlMs: number;
  /** "folderless": only a window with no folder open may take it. "any": any new window. */
  scope: "folderless" | "any";
}

/**
 * Per-window accounts.
 *
 * Every VS Code window has its own extension host process, and Claude Code (the chat
 * panel) shares it with this extension. Claude Code reads `process.env.CLAUDE_CONFIG_DIR`
 * when it starts a session, so setting the variable in this process points exactly this
 * window's Claude Code at an account's own config dir, with no launch option and no
 * setting. The dir shares everything but the login with the shared one (sharedConfig.ts).
 * Integrated terminals are separate processes and get the variable from
 * `environmentVariableCollection`, so `claude` in this window's terminal agrees.
 *
 * The extension host restarts when a window reloads and the variable is gone with it, so
 * the choice is remembered per workspace and applied again, first thing, on activation
 * (this extension activates at startup, before Claude Code's `onStartupFinished`).
 * A window with no folder open has no workspace to remember it in: there the choice
 * travels as a pending assignment that the reloaded (or newly opened) window claims.
 */
export class WindowAccount implements vscode.Disposable {
  private assignedId: string | undefined;
  private configDir: string | undefined;
  private claudeJsonBase: Record<string, unknown> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly hostStartedAt = Date.now() - process.uptime() * 1000;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly credentials: CredentialsManager,
    private readonly getProfile: (id: string) => AccountProfile | undefined,
    private readonly homeDir: (id: string) => string
  ) {
    rememberStartupConfigDirEnv();
  }

  /** The account this window was assigned to, if any. */
  get id(): string | undefined {
    return this.assignedId;
  }

  /** The account the window had before the last assignment: "" is the shared login. */
  get previousId(): string | undefined {
    return this.context.workspaceState.get<string>(PREVIOUS_KEY);
  }

  /**
   * Applies the remembered (or claimed) assignment. Synchronous on purpose: it has to
   * finish before Claude Code's first session starts.
   */
  start(): void {
    const collection = this.context.environmentVariableCollection;
    collection.delete("CLAUDE_CONFIG_DIR"); // collections persist; an unassigned window must not keep an old one

    let id = this.context.workspaceState.get<string>(ASSIGNED_KEY);
    if (id && !this.restoreOnReopen() && !this.isReload()) {
      id = undefined; // reopened, not reloaded: start on the shared login, keep the choice for later
    }
    let claimed = false;
    if (!id) {
      const pending = this.claimPending();
      if (pending !== undefined) {
        id = pending ?? undefined;
        claimed = true;
      }
    }
    if (id && !this.getProfile(id)) {
      id = undefined; // the account was removed
    }
    if (id) {
      this.apply(id);
      if (claimed && this.hasWorkspace()) {
        void this.context.workspaceState.update(ASSIGNED_KEY, id); // survives later reloads
      }
      this.timer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
    } else if (claimed && this.hasWorkspace()) {
      void this.context.workspaceState.update(ASSIGNED_KEY, undefined);
    }
    this.warnAboutOverride();
  }

  private apply(id: string): void {
    const dir = this.homeDir(id);
    try {
      const linked = linkSharedEntries(sharedConfigDir(), dir);
      if (linked.failed.length > 0) {
        void vscode.window.showWarningMessage(
          `Could not link ${linked.failed.join(", ")} from the shared Claude folder into this account's folder, ` +
            "so they are not shared with it. On Windows, links need Developer Mode (or an administrator)."
        );
      }
      this.claudeJsonBase = seedClaudeJson(
        sharedConfigFile(),
        path.join(dir, ".claude.json"),
        this.getProfile(id)?.oauthAccount
      );
    } catch (e) {
      void vscode.window.showWarningMessage(
        `Could not prepare the config folder for this window's account: ${(e as Error).message}`
      );
    }
    this.assignedId = id;
    this.configDir = dir;
    process.env.CLAUDE_CONFIG_DIR = dir;
    this.credentials.setWindowConfigDir(dir);
    this.context.environmentVariableCollection.replace("CLAUDE_CONFIG_DIR", dir);

    // Claude Code also activates for a restored chat panel; if it already ran, it
    // started its sessions without the variable.
    if (vscode.extensions.getExtension(CLAUDE_CODE_EXTENSION)?.isActive) {
      void vscode.window
        .showWarningMessage(
          "Claude Code started before this window's account was applied. Reload the window so it uses the account.",
          "Reload now"
        )
        .then((choice) => {
          if (choice === "Reload now") {
            void vscode.commands.executeCommand("workbench.action.reloadWindow");
          }
        });
    }
  }

  /**
   * Remembers `id` for this window (undefined = the shared login again). The caller
   * reloads the window afterwards; that is when it takes effect.
   */
  async assign(id: string | undefined): Promise<void> {
    this.flush(); // the outgoing account's settings go to the shared file first
    const previous = this.assignedId ?? "";
    await this.context.workspaceState.update(PREVIOUS_KEY, previous);
    if (this.hasWorkspace()) {
      await this.context.workspaceState.update(ASSIGNED_KEY, id);
    } else {
      this.writePending({ id: id ?? null, at: Date.now(), ttlMs: ASSIGN_TTL_MS, scope: "folderless" });
    }
  }

  /** Hands an account to the next window that opens without a folder (see accountWindow.ts). */
  handOverToNewWindow(id: string): void {
    this.writePending({ id, at: Date.now(), ttlMs: ASSIGN_TTL_MS, scope: "folderless" });
  }

  /** Merges this window's `.claude.json` changes into the shared file. Synchronous. */
  flush(): void {
    if (!this.configDir || !this.claudeJsonBase) {
      return;
    }
    try {
      const next = mergeBackClaudeJson(
        sharedConfigFile(),
        path.join(this.configDir, ".claude.json"),
        this.claudeJsonBase
      );
      if (next) {
        this.claudeJsonBase = next;
      }
    } catch {
      /* the next flush tries again */
    }
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
    this.flush();
    this.markExit();
    if (this.assignedId && !this.hasWorkspace()) {
      // An empty window that opens a folder restarts its extension host; the new host
      // (if it starts within seconds) carries on with this window's account.
      this.writePending({ id: this.assignedId, at: Date.now(), ttlMs: CONTINUE_TTL_MS, scope: "any" });
    }
  }

  /** The setting that reapplies a folder's or workspace's last account when it is opened again. */
  private restoreOnReopen(): boolean {
    return vscode.workspace.getConfiguration("claudeVscodeAccountManager").get<boolean>(RESTORE_SETTING, true);
  }

  /**
   * VS Code does not say whether a host starts for a reload or a fresh open. A reload
   * (after a switch, or by hand) follows the old host's exit within seconds, so the old
   * host leaves a marker in the workspace's storage and the new one checks its age.
   */
  private isReload(): boolean {
    const file = this.exitMarkerPath();
    if (!file) {
      return false;
    }
    try {
      const age = Date.now() - fs.statSync(file).mtimeMs;
      fs.rmSync(file, { force: true });
      return age > -1000 && age < RELOAD_GAP_MS; // mtime carries sub-millisecond time, so a fresh file can be "ahead" of Date.now()
    } catch {
      return false; // no marker: the window was closed long ago or never had one
    }
  }

  private markExit(): void {
    const file = this.exitMarkerPath();
    if (!file) {
      return;
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, String(Date.now()));
    } catch {
      /* without it, the next start counts as a reopen and uses the shared login (setting off only) */
    }
  }

  private exitMarkerPath(): string | undefined {
    return this.context.storageUri ? path.join(this.context.storageUri.fsPath, EXIT_MARKER) : undefined;
  }

  private hasWorkspace(): boolean {
    return Boolean(vscode.workspace.workspaceFile) || (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
  }

  private pendingDir(): string {
    return path.join(this.context.globalStorageUri.fsPath, PENDING_DIR);
  }

  private writePending(record: PendingAssignment): void {
    try {
      fs.mkdirSync(this.pendingDir(), { recursive: true });
      const file = path.join(this.pendingDir(), `${crypto.randomUUID()}.json`);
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
  private claimPending(): string | null | undefined {
    const dir = this.pendingDir();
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
        try {
          fs.rmSync(file, { force: true });
        } catch {
          /* best effort */
        }
        continue;
      }
      records.push({ file, record });
    }
    records.sort((a, b) => a.record.at - b.record.at);
    for (const { file, record } of records) {
      if (this.hostStartedAt < record.at - 2000) {
        continue; // this window was there before the record: not meant for it
      }
      if (record.scope === "folderless" && this.hasWorkspace()) {
        continue;
      }
      const claimed = `${file}.claimed-${process.pid}`;
      try {
        fs.renameSync(file, claimed); // only one claimant wins
      } catch {
        continue;
      }
      try {
        fs.rmSync(claimed, { force: true });
      } catch {
        /* best effort */
      }
      return record.id;
    }
    return undefined;
  }

  /**
   * CLAUDE_CONFIG_DIR set by claudeCode.environmentVariables or by Claude Code's own
   * settings.json (`env`, linked into every account dir) is applied on top of the
   * process environment and would send every window to the same place.
   */
  private warnAboutOverride(): void {
    const vars = vscode.workspace
      .getConfiguration("claudeCode")
      .get<Array<{ name?: string }>>("environmentVariables", []);
    let overridden = Array.isArray(vars) && vars.some((v) => v?.name === "CLAUDE_CONFIG_DIR");
    let where = "claudeCode.environmentVariables";
    if (!overridden) {
      const env = readJsonObject(path.join(sharedConfigDir(), "settings.json"))?.env;
      if (env && typeof env === "object" && "CLAUDE_CONFIG_DIR" in (env as Record<string, unknown>)) {
        overridden = true;
        where = `${path.join(sharedConfigDir(), "settings.json")} (env)`;
      }
    }
    if (overridden) {
      void vscode.window.showWarningMessage(
        `${where} sets CLAUDE_CONFIG_DIR, which overrides the account of each window. ` +
          "Remove it to use a different account per window."
      );
    }
  }
}
