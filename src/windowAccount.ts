import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import {
  CredentialsManager,
  rememberStartupConfigDirEnv,
  restoreStartupConfigDirEnv,
  sharedConfigDir,
  sharedConfigFile,
} from "./credentials";
import { RELOAD_GAP_MS, restoreOnReopen, takeEarlyClaim, workspaceKey } from "./earlyAccount";
import { claimPending, writePending } from "./pendingWindows";
import { linkSharedEntries, mergeBackClaudeJson, readJsonObject, seedClaudeJson } from "./sharedConfig";
import { AccountProfile } from "./types";
import { HINTS_DIR, hintPath, readAssignment, writeWindowHint } from "./windowHints";

const ASSIGNED_KEY = "claudeVscodeAccountManager.windowAccountId";
const PREVIOUS_KEY = "claudeVscodeAccountManager.windowPreviousAccountId";
const ASSIGN_TTL_MS = 10 * 60_000;
const CONTINUE_TTL_MS = 20_000;
const FLUSH_INTERVAL_MS = 5 * 60_000;
/** Marks a host that ended for a reload rather than a close (see {@link isReload}). */
const EXIT_MARKER = "window-exit";

/** Whether Claude Code's code is loaded in this extension host (extensions share the module cache). */
function claudeCodeLoaded(): boolean {
  return Object.keys(require.cache).some((file) => /[\\/]anthropic\.claude-code-/i.test(file));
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
 * the choice is remembered per workspace and applied again: the variable while this
 * extension's code loads (earlyAccount.ts), everything else first thing on activation.
 * A window with no folder open has no workspace to remember it in: there the choice
 * travels as a pending assignment that the reloaded (or newly opened) window claims.
 */
export class WindowAccount implements vscode.Disposable {
  private assignedId: string | undefined;
  private configDir: string | undefined;
  private claudeJsonBase: Record<string, unknown> | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** The account this window's folder is known to have; a different one came from another window. */
  private knownId: string | undefined;
  private watcher: fs.FSWatcher | undefined;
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

    let id = this.rememberedId();
    this.writeHint(id); // brings in accounts assigned before the files were the truth
    if (id && !restoreOnReopen() && !this.isReload()) {
      id = undefined; // reopened, not reloaded: start on the shared login, keep the choice for later
    }
    let claimed = false;
    if (!id) {
      const early = takeEarlyClaim();
      const pending = early ? early.id : claimPending(this.storageDir(), this.hasWorkspace(), this.hostStartedAt);
      if (pending !== undefined) {
        id = pending ?? undefined;
        claimed = true;
      }
    }
    if (id && !this.getProfile(id)) {
      id = undefined; // the account was removed
    }
    if (id) {
      // Not set at load (the folder's first start since accounts are recorded, see windowHints.ts)
      // and Claude Code is here already: it watches the shared login until the next reload.
      const tooLate = process.env.CLAUDE_CONFIG_DIR !== this.homeDir(id) && claudeCodeLoaded();
      this.apply(id);
      if (tooLate) {
        this.offerReload();
      }
      if (claimed && this.hasWorkspace()) {
        void this.context.workspaceState.update(ASSIGNED_KEY, id);
        this.writeHint(id);
      }
      this.timer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
    } else {
      restoreStartupConfigDirEnv(); // in case the account was set early but does not apply after all
      if (claimed && this.hasWorkspace()) {
        void this.context.workspaceState.update(ASSIGNED_KEY, undefined);
        this.writeHint(undefined);
      }
    }
    this.warnAboutOverride();
  }

  private offerReload(): void {
    void vscode.window
      .showInformationMessage(
        "Reload this window once so Claude Code follows this folder's account from the start. This is needed only the first time.",
        "Reload Window"
      )
      .then((choice) => choice === "Reload Window" && vscode.commands.executeCommand("workbench.action.reloadWindow"));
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
      this.writeHint(id);
    } else {
      writePending(this.storageDir(), { id: id ?? null, at: Date.now(), ttlMs: ASSIGN_TTL_MS, scope: "folderless" });
    }
  }

  /** Hands an account to the next window that opens without a folder (see accountWindow.ts). */
  handOverToNewWindow(id: string): void {
    writePending(this.storageDir(), { id, at: Date.now(), ttlMs: ASSIGN_TTL_MS, scope: "folderless" });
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
    this.watcher?.close();
    this.flush();
    this.markExit();
    if (this.assignedId && !this.hasWorkspace()) {
      // An empty window that opens a folder restarts its extension host; the new host
      // (if it starts within seconds) carries on with this window's account.
      writePending(this.storageDir(), { id: this.assignedId, at: Date.now(), ttlMs: CONTINUE_TTL_MS, scope: "any" });
    }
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
    this.writeHint(this.rememberedId(), Date.now()); // read again: another window may have changed it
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
    return workspaceKey() !== undefined;
  }

  private storageDir(): string {
    return this.context.globalStorageUri.fsPath;
  }

  /** This workspace's account: its file, or `workspaceState` while the file is missing or older. */
  private rememberedId(): string | undefined {
    const workspace = workspaceKey();
    const recorded = workspace ? readAssignment(this.storageDir(), workspace) : undefined;
    const own = this.context.workspaceState.get<string>(ASSIGNED_KEY);
    if (recorded === undefined) {
      return own;
    }
    const id = recorded ?? undefined;
    if (id !== own) {
      void this.context.workspaceState.update(ASSIGNED_KEY, id);
    }
    return id;
  }

  /** Calls `onMoved` when another window gives this window's folder another account. */
  watchAssignment(onMoved: (id: string | undefined) => void): void {
    const workspace = workspaceKey();
    if (!workspace) {
      return;
    }
    const dir = path.join(this.storageDir(), HINTS_DIR);
    const file = path.basename(hintPath(this.storageDir(), workspace));
    try {
      fs.mkdirSync(dir, { recursive: true });
      this.watcher = fs.watch(dir, (_event, name) => {
        const recorded = name === file ? readAssignment(this.storageDir(), workspace) : undefined;
        if (recorded === undefined || (recorded ?? undefined) === this.knownId) {
          return;
        }
        this.knownId = recorded ?? undefined;
        onMoved(this.knownId);
      });
      this.watcher.on("error", () => undefined); // the next start reads the file anyway
    } catch {
      /* same */
    }
  }

  private writeHint(id: string | undefined, exitedAt?: number): void {
    this.knownId = id;
    const workspace = workspaceKey();
    if (workspace) {
      writeWindowHint(this.storageDir(), workspace, id ? { id, exitedAt } : undefined);
    }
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
