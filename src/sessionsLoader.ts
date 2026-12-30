import * as path from "path";
import * as vscode from "vscode";
import type { GroupAccount } from "./sessions/types";
import { onThemeChange } from "./ui/theme";

/**
 * Keeps the sessions code out of this extension's startup, which has to be fast (see
 * earlyAccount.ts): only types are imported here, and dist/sessions.js is loaded when the
 * Sessions view is shown, or a few seconds after start for the status bar count.
 */
export interface SessionsDeps {
  context: vscode.ExtensionContext;
  /** The shared Claude config folder; its projects/ holds the sessions of every account. */
  configDir: string;
  accounts: () => GroupAccount[];
  /** accountUuid of the shared login, when it is a saved account. */
  sharedUuid: () => string | undefined;
  /** Gives a project's folder another account; undefined is the shared login. */
  assign: (folder: string, accountId: string | undefined) => Promise<void>;
  themeClass: () => string;
  log: (message: string) => void;
}

export interface SessionsFeature extends vscode.Disposable {
  resolve(view: vscode.WebviewView): void;
  refresh(): void;
  renderPage(): void;
}

const VIEW_ID = "claudeVscodeAccountManager.sessionsView";
const BACKGROUND_DELAY_MS = 5_000;

export class SessionsLoader implements vscode.WebviewViewProvider, vscode.Disposable {
  private feature?: SessionsFeature;
  private failed = false;
  private view?: vscode.WebviewView;
  private readonly timer: NodeJS.Timeout;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly deps: SessionsDeps) {
    this.disposables.push(
      vscode.window.registerWebviewViewProvider(VIEW_ID, this),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("claudeVscodeAccountManager.sessions.enabled")) this.enabledChanged();
      }),
      onThemeChange(() => this.feature?.renderPage())
    );
    this.timer = setTimeout(() => {
      if (this.enabled("statusBar")) this.load();
    }, BACKGROUND_DELAY_MS);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.onDidDispose(() => (this.view = undefined));
    this.load()?.resolve(view);
  }

  /** Accounts changed: the list may be grouped differently now. */
  refresh(): void {
    this.feature?.refresh();
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.feature?.dispose();
    for (const d of this.disposables) d.dispose();
  }

  private enabled(also?: string): boolean {
    const config = vscode.workspace.getConfiguration("claudeVscodeAccountManager");
    return config.get<boolean>("sessions.enabled", true) && (!also || config.get<boolean>(`sessions.${also}`, true));
  }

  private enabledChanged(): void {
    if (!this.enabled()) {
      this.feature?.dispose();
      this.feature = undefined;
    } else if (this.view) {
      this.load()?.resolve(this.view);
    }
  }

  private load(): SessionsFeature | undefined {
    if (this.feature || this.failed || !this.enabled()) return this.feature;
    try {
      // A computed path, so the bundler leaves it alone and the code stays in its own file.
      const file = path.join(__dirname, "sessions.js");
      const module = require(file) as { createSessions(deps: SessionsDeps): SessionsFeature };
      this.feature = module.createSessions(this.deps);
    } catch (e) {
      this.failed = true; // accounts keep working without it
      this.deps.log(`The Sessions view could not start: ${(e as Error).stack ?? e}`);
    }
    return this.feature;
  }
}
