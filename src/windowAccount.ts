import * as path from "path";
import * as vscode from "vscode";
import { CredentialsManager, rememberStartupConfigDirEnv, sharedConfigDir, sharedConfigFile } from "./credentials";
import { linkSharedEntries, mergeBackClaudeJson, seedClaudeJson } from "./sharedConfig";
import { AccountProfile } from "./types";

const ASSIGNED_KEY = "claudeVscodeAccountManager.windowAccountId";
const PREVIOUS_KEY = "claudeVscodeAccountManager.windowPreviousAccountId";
const PENDING_KEY = "claudeVscodeAccountManager.pendingWindowAssignment";
const PENDING_MAX_AGE_MS = 2 * 60_000;
const FLUSH_INTERVAL_MS = 5 * 60_000;

interface PendingAssignment {
  /** The account to use; undefined puts the window back on the shared login. */
  id?: string;
  /** `windowKey()` of the window the assignment is for. */
  key: string;
  at: number;
}

/**
 * Per-window accounts.
 *
 * Every VS Code window has its own extension host process, and Claude Code (the chat
 * panel) shares it with this extension. Claude Code reads `process.env.CLAUDE_CONFIG_DIR`
 * when it starts a session, so setting the variable in this process points exactly this
 * window's Claude Code at an account's own config dir, with no launch option and no
 * setting. The dir shares everything but the login with the shared one (sharedConfig.ts).
 *
 * The extension host restarts when a window reloads and the variable is gone with it, so
 * the choice is remembered per workspace and applied again, first thing, on activation
 * (this extension activates at startup, before Claude Code's `onStartupFinished`).
 * A window with no folder open has no workspace to remember it in; there the choice
 * is handed over once, to the reload that Switch asks for.
 */
export class WindowAccount implements vscode.Disposable {
  private assignedId: string | undefined;
  private configDir: string | undefined;
  private claudeJsonBase: Record<string, unknown> | undefined;
  private timer: NodeJS.Timeout | undefined;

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
   * Applies the remembered assignment. Synchronous on purpose: it has to finish before
   * Claude Code's first session starts.
   */
  start(): void {
    let id = this.context.workspaceState.get<string>(ASSIGNED_KEY) ?? this.takePending();
    if (id && !this.getProfile(id)) {
      id = undefined; // the account was removed
    }
    if (id) {
      this.apply(id);
      this.timer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
    }
    this.warnAboutOverride();
  }

  private apply(id: string): void {
    const dir = this.homeDir(id);
    try {
      linkSharedEntries(sharedConfigDir(), dir);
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
      await this.context.globalState.update(PENDING_KEY, { id, key: "", at: Date.now() } satisfies PendingAssignment);
    }
  }

  /**
   * Hands an assignment to the next window that opens without a folder (a new window
   * started from here). The new window picks it up when it activates.
   */
  async handOverToNewWindow(id: string): Promise<void> {
    await this.context.globalState.update(PENDING_KEY, { id, key: "", at: Date.now() } satisfies PendingAssignment);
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
  }

  private hasWorkspace(): boolean {
    return Boolean(vscode.workspace.workspaceFile) || (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
  }

  private takePending(): string | undefined {
    if (this.hasWorkspace()) {
      return undefined;
    }
    const pending = this.context.globalState.get<PendingAssignment>(PENDING_KEY);
    if (!pending) {
      return undefined;
    }
    void this.context.globalState.update(PENDING_KEY, undefined);
    return Date.now() - pending.at <= PENDING_MAX_AGE_MS && pending.key === "" ? pending.id : undefined;
  }

  /** claudeCode.environmentVariables is applied on top of the process environment. */
  private warnAboutOverride(): void {
    const vars = vscode.workspace
      .getConfiguration("claudeCode")
      .get<Array<{ name?: string }>>("environmentVariables", []);
    if (Array.isArray(vars) && vars.some((v) => v?.name === "CLAUDE_CONFIG_DIR")) {
      void vscode.window.showWarningMessage(
        "claudeCode.environmentVariables sets CLAUDE_CONFIG_DIR, which overrides the account of each window. " +
          "Remove it to use a different account per window."
      );
    }
  }
}
