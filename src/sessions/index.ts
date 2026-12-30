import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import type { SessionsDeps, SessionsFeature } from "../sessionsLoader";
import { readFolderAccounts } from "../windowHints";
import { cleanChoices, ColorKind, isHex } from "./color";
import { claimMarker } from "../pollLease";
import { findSessionFile, readDetails } from "./details";
import { claimHandoff, handoffDir } from "./handoff";
import { groupSessions, isLive, needsCount } from "./model";
import { Notifier } from "./notifier";
import { openHere, openInTerminal, openSession, windowFolders } from "./opener";
import { SharedIndex } from "./sharedIndex";
import { SessionEntry } from "./types";
import { sessionsHtml } from "./view";

const COLORS_KEY = "claudeVscodeAccountManager.sessionColors";
const BY_ACCOUNT_KEY = "claudeVscodeAccountManager.sessionsByAccount";

/** Entry point of dist/sessions.js, loaded by sessionsLoader.ts once sessions are needed. */
export function createSessions(deps: SessionsDeps): SessionsFeature {
  return new Sessions(deps);
}

class Sessions implements SessionsFeature {
  private view?: vscode.WebviewView;
  private sessions?: SessionEntry[];
  private readonly storeDir: string;
  private readonly index: SharedIndex;
  private readonly status: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private handoffs?: fs.FSWatcher;
  private readonly notifier: Notifier;

  constructor(private readonly deps: SessionsDeps) {
    this.storeDir = path.join(deps.context.globalStorageUri.fsPath, "sessions");
    this.status = vscode.window.createStatusBarItem("claudeSessions", vscode.StatusBarAlignment.Right, 99);
    this.status.name = "Claude sessions that need you";
    this.status.command = "claudeVscodeAccountManager.sessionsView.focus";
    this.notifier = new Notifier({
      enabled: () => this.setting("notify", false),
      focused: () => vscode.window.state.focused,
      claim: (key) => claimMarker(path.join(this.storeDir, "notices"), key),
      show: (session) => void this.notify(session),
    });
    this.index = new SharedIndex({
      configDir: deps.configDir,
      storeDir: this.storeDir,
      cleanLeftovers: () => this.setting("cleanLeftovers", true),
      log: deps.log,
      onChange: (sessions) => {
        this.sessions = sessions;
        this.notifier.update(sessions);
        this.refresh();
      },
    });
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("claudeVscodeAccountManager.sessions")) this.refresh();
      })
    );
    this.index.start();
    this.watchHandoffs();
  }

  dispose(): void {
    this.index.dispose();
    this.notifier.dispose();
    this.handoffs?.close();
    this.status.dispose();
    for (const d of this.disposables) d.dispose();
  }

  resolve(view: vscode.WebviewView): void {
    this.view = view;
    const { extensionUri } = this.deps.context;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, "media"), vscode.Uri.joinPath(extensionUri, "dist", "webview")],
    };
    view.webview.onDidReceiveMessage((m: Record<string, unknown>) => {
      this.onMessage(m).catch((e) => {
        this.deps.log(`Session action "${String(m.type)}" failed: ${(e as Error).stack ?? e}`);
        void vscode.window.showErrorMessage(`Could not do that: ${(e as Error).message}`);
      });
    });
    view.onDidChangeVisibility(() => this.refresh());
    view.onDidDispose(() => {
      if (this.view === view) this.view = undefined;
    });
    this.renderPage();
  }

  /** Loads the page again, e.g. after the theme setting changed. */
  renderPage(): void {
    if (this.view) this.view.webview.html = sessionsHtml(this.view.webview, this.deps.context.extensionUri, this.deps.themeClass());
  }

  refresh(): void {
    const needs = needsCount(this.sessions ?? []);
    if (needs > 0 && this.setting("statusBar", true)) {
      this.status.text = `$(bell-dot) ${needs}`;
      this.status.tooltip = needs === 1 ? "1 Claude session needs you" : `${needs} Claude sessions need you`;
      this.status.show();
    } else {
      this.status.hide();
    }
    if (!this.view?.visible) return;
    this.view.badge = needs > 0 ? { value: needs, tooltip: `${needs} need you` } : undefined;
    const byAccount = this.byAccount();
    const assignments = readFolderAccounts(this.deps.context.globalStorageUri.fsPath);
    void this.view.webview.postMessage({
      type: "state",
      loading: this.sessions === undefined,
      byAccount,
      colors: cleanChoices(this.deps.context.globalState.get(COLORS_KEY)),
      fill: this.setting("fillRows", false),
      groups: groupSessions({
        sessions: this.sessions ?? [],
        accounts: this.deps.accounts(),
        assignments,
        sharedUuid: this.deps.sharedUuid(),
        here: windowFolders(),
        byAccount,
      }),
    });
  }

  private byAccount(): boolean {
    return this.deps.context.globalState.get<boolean>(BY_ACCOUNT_KEY, true);
  }

  private setting<T>(key: string, fallback: T): T {
    return vscode.workspace.getConfiguration("claudeVscodeAccountManager").get<T>(`sessions.${key}`, fallback);
  }

  private claudeCommand(): string {
    return vscode.workspace.getConfiguration("claudeVscodeAccountManager").get<string>("claudeCommand", "claude") || "claude";
  }

  private async onMessage(m: Record<string, unknown>): Promise<void> {
    if (m.type === "ready") return this.refresh();
    if (m.type === "groupBy") {
      await this.deps.context.globalState.update(BY_ACCOUNT_KEY, m.byAccount === true);
      return this.refresh();
    }
    if (m.type === "newSession") {
      await vscode.commands.executeCommand("claude-vscode.editor.open");
      return;
    }
    if (m.type === "color") return this.setColor(m.kind, m.key, m.color);
    if (m.type === "assign" || m.type === "pickAccount") {
      const project = this.projectPaths().find((p) => p === m.project);
      if (!project) return;
      const target = m.type === "assign" ? m.account : await this.pickAccount(project);
      if (target === "shared" || this.deps.accounts().some((a) => a.id === target)) {
        await this.deps.assign(project, target === "shared" ? undefined : (target as string));
        this.refresh();
      }
      return;
    }
    // Everything else names a session; only ones in the list count, so the page cannot pass in a path.
    const session = this.sessions?.find((s) => s.id === m.id);
    if (!session) return;
    switch (m.type) {
      case "open":
        await this.open(session);
        break;
      case "details": {
        const file = findSessionFile(path.join(this.deps.configDir, "projects"), session.id);
        const details = file ? await readDetails(file, isLive(session.state)) : { tools: [], agents: [], moreAgents: 0 };
        void this.view?.webview.postMessage({ type: "details", id: session.id, details });
        break;
      }
      case "terminal":
        openInTerminal(session.id, session.cwd, this.claudeCommand());
        break;
      case "copyId":
        await vscode.env.clipboard.writeText(session.id);
        vscode.window.setStatusBarMessage("Session ID copied", 2000);
        break;
    }
  }

  private open(session: SessionEntry): Promise<void> {
    return openSession({
      sessionId: session.id,
      cwd: session.cwd,
      project: this.projectOf(session),
      storeDir: this.storeDir,
      newWindow: this.setting("openInNewWindow", true),
      claudeCommand: this.claudeCommand(),
    });
  }

  private async notify(session: SessionEntry): Promise<void> {
    const what = session.detail === "plan to approve" ? "has a plan for you to approve" : "asked you something";
    const project = path.basename(this.projectOf(session));
    const choice = await vscode.window.showInformationMessage(`"${session.title}" (${project}) ${what}.`, "Open");
    if (choice === "Open") {
      await this.open(session).catch((e) => this.deps.log(`Could not open the session: ${e}`));
    }
  }

  private async setColor(kind: unknown, key: unknown, color: unknown): Promise<void> {
    if ((kind !== "account" && kind !== "project" && kind !== "session") || typeof key !== "string") return;
    const choices = cleanChoices(this.deps.context.globalState.get(COLORS_KEY));
    if (isHex(color)) choices[kind as ColorKind][key] = color;
    else delete choices[kind as ColorKind][key];
    await this.deps.context.globalState.update(COLORS_KEY, choices);
    this.refresh();
  }

  /** The keyboard's way to do what dragging a project does. */
  private async pickAccount(project: string): Promise<string | undefined> {
    const items = [
      ...this.deps.accounts().map((a) => ({ label: a.label, id: a.id })),
      { label: "Shared login", description: "the normal Claude Code login", id: "shared" },
    ];
    return (await vscode.window.showQuickPick(items, { title: `Account for ${path.basename(project)}` }))?.id;
  }

  private projectPaths(): string[] {
    return [...new Set((this.sessions ?? []).map((s) => this.projectOf(s)))];
  }

  private projectOf(session: SessionEntry): string {
    const assignments = readFolderAccounts(this.deps.context.globalStorageUri.fsPath);
    const groups = groupSessions({ sessions: [session], accounts: [], assignments, here: windowFolders(), byAccount: false });
    return groups[0]?.projects[0]?.path ?? session.cwd;
  }

  /** Sessions another window sent here: at start, and while this window is open. */
  private watchHandoffs(): void {
    const claim = () => {
      const id = claimHandoff(this.storeDir, windowFolders());
      if (id) {
        openHere(id, windowFolders()[0], this.claudeCommand()).catch((e) => this.deps.log(`Could not open the session: ${e}`));
      }
    };
    try {
      fs.mkdirSync(handoffDir(this.storeDir), { recursive: true });
      this.handoffs = fs.watch(handoffDir(this.storeDir), (_event, name) => {
        if (name?.endsWith(".json")) claim();
      });
      this.handoffs.on("error", () => undefined);
    } catch (e) {
      this.deps.log(`Cannot watch for sessions from other windows: ${(e as Error).message}`);
    }
    claim();
  }
}
