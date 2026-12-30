import * as vscode from "vscode";
import { getNonce } from "./nonce";
import { AccountStore } from "../accountStore";
import { AutoProposal } from "../autoSwitch";
import { CurrentAccountState } from "../credentialSync";
import { hasUsableOAuthCreds } from "../credentialValidation";
import { identityLabel } from "../identity";
import { ListingSettings, normalizeListing } from "../listing";
import { normalizeTags } from "../tags";
import { requiresProfileReauthorization } from "../oauth";
import { copyToClipboard } from "./clipboard";
import { onThemeChange, themeClass } from "./theme";

/** The Claude Code login of this window, when it is not one of the saved profiles. */
interface CurrentSessionView {
  status: "unsaved" | "loggedOut";
  label?: string;
  subscriptionType?: string;
  /** Usage limits of the unsaved login, when they could be fetched. */
  windows?: ViewWindow[];
}

/** Links the About sheet may open; anything else from the webview is ignored. */
const ABOUT_LINKS = new Set([
  "https://github.com/unicorntearsproject/claude-vscode-account-manager",
  "https://github.com/KrzysztofZander/claude-account-switcher",
  "https://github.com/tursoft/account-manager-for-claude",
]);

interface ViewWindow {
  kind: string;
  label: string;
  percent: number;
  severity: string;
  resetsAt: string | null;
}

interface ViewAccount {
  id: string;
  label: string;
  subscriptionType?: string;
  isActive: boolean;
  windows: ViewWindow[];
  error?: string;
  fetchedAt?: number;
  retryAfter?: number;
  needsReauthorization: boolean;
  /** Left out of proposals and automatic switches by the user. */
  excludedFromProposals: boolean;
  /** User-defined tags, shown as badges. */
  tags: string[];
  /** Which service the account belongs to; only Claude for now. */
  provider: "claude";
}

/** Activity bar panel: list of accounts with usage limits and actions. */
export class AccountsViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "claudeVscodeAccountManager.accountsView";
  private view?: vscode.WebviewView;
  private currentSession?: CurrentSessionView;
  private currentWindows?: ViewWindow[];
  private busy = { ids: [] as string[], all: false, session: false };
  private aboutPending = false;
  /** The proposal the extension opened on its own, while it is open. */
  private autoProposal?: AutoProposal;
  /** What the user did with that proposal in the panel. */
  /** `proposalId` is the proposal the click was made on; undefined when the page did not say. */
  onAutoProposal?: (action: "switchNow" | "stopCountdown" | "close", proposalId?: number) => void;
  /** The user included an account in proposals or left it out (after it was saved). */
  onProposalExclusion?: (id: string, excluded: boolean) => void;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly store: AccountStore,
    private readonly version: string,
    private readonly memento: vscode.Memento
  ) {}

  private static readonly VIEW_SETTINGS_KEY = "claudeVscodeAccountManager.viewSettings";
  /** Bumped when settings change outside the panel (a restore), so the panel adopts them. */
  private viewSettingsRev = 0;
  /** The panel's search text; kept in memory only (it is not a saved setting). */
  private searchText = "";

  /** The panel's sort and filters, including the search text, to start another view from. */
  getListingSeed(): ListingSettings {
    return normalizeListing({ ...this.getViewSettings(), text: this.searchText });
  }

  /** Panel choices (sort and filters), kept here so backups can include them. */
  getViewSettings(): Record<string, unknown> {
    return this.memento.get<Record<string, unknown>>(AccountsViewProvider.VIEW_SETTINGS_KEY) ?? {};
  }

  /** Replaces the panel choices (from a restored backup) and pushes them to the panel. */
  async applyViewSettings(settings: Record<string, unknown>): Promise<void> {
    await this.memento.update(AccountsViewProvider.VIEW_SETTINGS_KEY, settings);
    this.viewSettingsRev++;
    this.refresh();
  }

  /** Records the current Claude Code login so an unsaved one can be offered for saving. */
  setCurrentSession(state: CurrentAccountState): void {
    if (state.loggedIn === false) {
      this.currentSession = { status: "loggedOut" };
    } else if (state.loggedIn && !state.ownerId) {
      this.currentSession = {
        status: "unsaved",
        label: state.unsavedIdentity ? identityLabel(state.unsavedIdentity) : undefined,
        subscriptionType: state.subscriptionType,
      };
    } else {
      this.currentSession = undefined;
    }
    if (this.currentSession?.status !== "unsaved") {
      this.currentWindows = undefined;
    }
    this.refresh();
  }

  /** Which accounts are being refreshed, so the panel can show busy indicators. */
  setBusy(ids: string[], all: boolean): void {
    this.busy = { ...this.busy, ids, all };
    this.postBusy();
  }

  /** Whether the unsaved current login's usage is being fetched. */
  setSessionBusy(session: boolean): void {
    this.busy = { ...this.busy, session };
    this.postBusy();
  }

  private postBusy(): void {
    void this.view?.webview.postMessage({ type: "busy", ...this.busy });
  }

  /**
   * Shows the proposal the extension opened on its own (e.g. when the active account's limit
   * runs low), with its countdown; undefined closes it. It is part of the panel's state, so a
   * panel that was hidden shows it once it opens.
   */
  setAutoProposal(proposal: AutoProposal | undefined): void {
    this.autoProposal = proposal;
    this.refresh();
  }

  /** Brings the panel into view; once it has been shown, without taking the keyboard focus. */
  reveal(): void {
    if (this.view) {
      this.view.show(true);
    } else {
      void vscode.commands.executeCommand(`${AccountsViewProvider.viewType}.focus`);
    }
  }

  /** Usage limits of the unsaved current login, shown like an account's limits. */
  setCurrentUsage(windows: ViewWindow[] | undefined): void {
    this.currentWindows = windows;
    this.refresh();
  }

  /** Opens the About sheet in the panel (once the view is visible). */
  showAbout(): void {
    if (this.view) {
      void this.view.webview.postMessage({ type: "showAbout" });
    } else {
      this.aboutPending = true;
    }
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, "media"),
        vscode.Uri.joinPath(this.extensionUri, "dist", "webview"),
      ],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);
    const theme = onThemeChange(() => (webviewView.webview.html = this.getHtml(webviewView.webview)));
    webviewView.onDidDispose(() => theme.dispose());

    webviewView.webview.onDidReceiveMessage(
      (msg: { type: string; id?: string; ids?: string[]; url?: string; settings?: unknown; text?: unknown; kind?: unknown; action?: unknown; excluded?: unknown; proposalId?: unknown }) => {
      switch (msg.type) {
        case "autoProposal":
          if (msg.action === "switchNow" || msg.action === "stopCountdown" || msg.action === "close") {
            this.onAutoProposal?.(msg.action, typeof msg.proposalId === "number" ? msg.proposalId : undefined);
          }
          break;
        case "copyName": {
          // Double-click on a name: a saved account (by id), or the unsaved current login (no id).
          const name = msg.id ? this.store.get(msg.id)?.label : this.currentSession?.label;
          if (name) {
            void copyToClipboard(name).then((ok) => webviewView.webview.postMessage({ type: "copied", name, ok }));
          }
          break;
        }
        case "loginCurrent":
          void vscode.commands.executeCommand("claudeVscodeAccountManager.login");
          break;
        case "enableTracking":
          void vscode.workspace
            .getConfiguration("claudeVscodeAccountManager")
            .update("usageHistory.enabled", true, vscode.ConfigurationTarget.Global)
            .then(() => this.refresh());
          break;
        case "backup":
          void vscode.commands.executeCommand("claudeVscodeAccountManager.backupAccounts");
          break;
        case "restore":
          void vscode.commands.executeCommand("claudeVscodeAccountManager.restoreAccounts");
          break;
        case "openLink":
          if (msg.url && ABOUT_LINKS.has(msg.url)) {
            void vscode.env.openExternal(vscode.Uri.parse(msg.url));
          }
          break;
        case "viewSettings":
          if (typeof msg.text === "string") {
            this.searchText = msg.text;
          }
          if (
            msg.settings &&
            typeof msg.settings === "object" &&
            !Array.isArray(msg.settings) &&
            JSON.stringify(msg.settings) !== JSON.stringify(this.getViewSettings())
          ) {
            void this.memento.update(AccountsViewProvider.VIEW_SETTINGS_KEY, msg.settings);
          }
          break;
        case "excludeFromProposals": {
          const { id, excluded } = msg;
          if (id && typeof excluded === "boolean" && this.store.get(id)) {
            void this.store.setExcludedFromProposals(id, excluded).then(() => {
              this.refresh();
              this.onProposalExclusion?.(id, excluded);
            });
          }
          break;
        }
        case "reorder":
          if (Array.isArray(msg.ids)) {
            void this.store
              .reorder(msg.ids.filter((id) => typeof id === "string"))
              .then(() => this.refresh());
          }
          break;
        case "ready":
          this.refresh();
          if (this.aboutPending) {
            this.aboutPending = false;
            void webviewView.webview.postMessage({ type: "showAbout" });
          }
          break;
        case "switch":
          if (msg.id) void vscode.commands.executeCommand("claudeVscodeAccountManager.switchAccount", msg.id);
          break;
        case "openWindow":
          if (msg.id) {
            void vscode.commands.executeCommand("claudeVscodeAccountManager.openIndependentWindow", msg.id);
          }
          break;
        case "refresh":
          void vscode.commands.executeCommand("claudeVscodeAccountManager.refreshUsage", msg.id);
          break;
        case "refreshAll":
          void vscode.commands.executeCommand("claudeVscodeAccountManager.refreshAll");
          break;
        case "sayHi":
          if (msg.id) void vscode.commands.executeCommand("claudeVscodeAccountManager.sayHi", msg.id);
          break;
        case "sayHiAll":
          void vscode.commands.executeCommand("claudeVscodeAccountManager.sayHi");
          break;
        case "add":
          void vscode.commands.executeCommand("claudeVscodeAccountManager.addCurrentAccount");
          break;
        case "login":
          void vscode.commands.executeCommand("claudeVscodeAccountManager.addAccount");
          break;
        case "reauthorize":
          if (msg.id) {
            void vscode.commands.executeCommand("claudeVscodeAccountManager.reauthorizeProfile", msg.id);
          }
          break;
        case "remove":
          if (msg.id) void vscode.commands.executeCommand("claudeVscodeAccountManager.removeAccount", msg.id);
          break;
        case "rename":
          if (msg.id) void vscode.commands.executeCommand("claudeVscodeAccountManager.renameAccount", msg.id);
          break;
        case "editTags":
          if (msg.id) void vscode.commands.executeCommand("claudeVscodeAccountManager.editTags", msg.id);
          break;
        case "undo":
          void vscode.commands.executeCommand("claudeVscodeAccountManager.undoSwitch");
          break;
      }
      }
    );

    this.refresh();
  }

  /** Sends the current state to the webview. */
  refresh(): void {
    if (!this.view) {
      return;
    }
    const activeId = this.store.getActiveId();
    const profiles = this.store.list();
    const warnThreshold = vscode.workspace
      .getConfiguration("claudeVscodeAccountManager")
      .get<number>("warnThresholdPercent", 80);

    void Promise.all(
      profiles.map(async (p): Promise<ViewAccount> => {
        const creds = await this.store.getCreds(p.id);
        const error = p.lastUsage?.error;
        const needsReauthorization =
          !hasUsableOAuthCreds(creds) ||
          this.store.isRefreshTokenDead(p.id, creds?.refreshToken) ||
          requiresProfileReauthorization(error);
        return {
          id: p.id,
          label: p.label,
          subscriptionType: p.subscriptionType,
          isActive: p.id === activeId,
          windows: p.lastUsage?.windows ?? [],
          error: displayUsageError(error, needsReauthorization),
          fetchedAt: p.lastUsage?.fetchedAt,
          retryAfter: p.lastUsage?.retryAfter,
          needsReauthorization,
          excludedFromProposals: Boolean(p.excludedFromProposals),
          tags: normalizeTags(p.tags),
          provider: "claude",
        };
      })
    ).then((accounts) => {
      void this.view?.webview.postMessage({
        type: "state",
        accounts,
        warnThreshold,
        currentSession: this.currentSession && {
          ...this.currentSession,
          windows: this.currentWindows,
        },
        version: this.version,
        busy: this.busy,
        viewSettings: this.getViewSettings(),
        trackingEnabled: vscode.workspace
          .getConfiguration("claudeVscodeAccountManager")
          .get<boolean>("usageHistory.enabled", false),
        viewSettingsRev: this.viewSettingsRev,
        autoProposal: this.autoProposal,
      });
    });
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "dist", "webview", "panel.js")
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "panel.css")
    );
    const neonUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "neon.css"));
    const iconUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "icon.png")
    );
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource}`,
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      `font-src ${webview.cspSource}`,
    ].join("; ");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${styleUri}" rel="stylesheet" />
  <link href="${neonUri}" rel="stylesheet" />
  <title>Claude VSCode Account Manager</title>
</head>
<body class="${themeClass()}">
  <div id="filters" class="hidden">
    <label class="search">
      <span id="searchIcon"></span>
      <input id="searchInput" type="text" placeholder="Filter accounts" spellcheck="false" aria-label="Filter accounts" />
    </label>
    <div class="segmented" role="radiogroup" aria-label="Limit filter">
      <button data-filter="all" role="radio" title="All accounts">All</button>
      <button data-filter="available" role="radio" title="Accounts with all limits below 100%">Available</button>
      <button data-filter="limited" role="radio" title="Accounts with at least one limit used up">Limited</button>
    </div>
    <button id="moreFiltersBtn" class="icon-btn" title="Filter by plan or model limit" aria-label="Filter by plan or model limit" aria-haspopup="menu"></button>
    <button id="sortBtn" class="icon-btn" title="Sort accounts" aria-label="Sort accounts" aria-haspopup="menu"></button>
    <button id="clearFilters" class="icon-btn" title="Clear filters" aria-label="Clear filters"></button>
  </div>
  <div id="progress" class="progress" role="progressbar" aria-label="Loading"></div>
  <div id="list">
    <div class="skeleton"></div>
    <div class="skeleton"></div>
  </div>
  <div id="noMatch" class="notice info hidden" data-icon="info">
    <span>No accounts match the filters. <button id="noMatchClear" class="link-btn">Clear filters</button></span>
  </div>
  <div id="session"></div>
  <div id="empty" class="hidden">
    <div class="notice info empty-box" data-icon="info">
      <div class="empty-box-body">
        <b id="emptyTitle" class="empty-title">No saved accounts</b>
        <span id="emptyText"></span>
        <div class="empty-actions">
          <button id="emptyLoginBtn" class="tb-btn">Add account</button>
          <button id="emptyRestoreBtn" class="link-btn">Restore backup…</button>
        </div>
      </div>
    </div>
    <p class="empty-footnote">Never use <code>/logout</code> to change accounts: it revokes that login on Anthropic's side.</p>
  </div>
  <div id="trackingNotice" class="notice info hidden" data-icon="info">
    <span>Usage tracking is off. Turn it on to record every account's limits and get the usage and
    capacity analytics. <button id="enableTrackingBtn" class="link-btn">Turn on tracking</button></span>
  </div>
  <div id="stats" class="hidden" aria-label="Account statistics"></div>
  <div id="toolbar">
    <button id="loginBtn" class="tb-btn" title="Log in to another Claude account in an isolated login (the current account is not touched)">Add account</button>
    <span class="spacer"></span>
    <span id="proposeBar" class="propose-bar hidden">
      <button id="proposeSessionBtn" class="tb-btn" data-propose="session" title="Which other account to switch to for the 5h limit: those whose capacity would be lost soonest come first">Propose</button>
      <button id="proposeFableBtn" class="tb-btn" data-propose="weekly_fable" title="Which other account to switch to for the Fable limit: those whose capacity would be lost soonest come first">Propose for Fable</button>
    </span>
  </div>
  <div id="proposal" class="proposal hidden" role="status" aria-live="polite"></div>
  <div id="menu" class="hidden" role="menu"></div>
  <div id="toast" class="toast" role="status" aria-live="polite"></div>
  <div id="about" class="hidden" role="dialog" aria-modal="true" aria-labelledby="aboutTitle">
    <div class="about-card">
      <button id="aboutClose" class="icon-btn about-close" title="Close" aria-label="Close"></button>
      <img class="about-logo" src="${iconUri}" alt="" />
      <h2 id="aboutTitle">Claude VSCode Account Manager</h2>
      <p class="about-version">Version <span id="aboutVersion"></span></p>
      <p class="about-desc">Quickly switch between Claude accounts in Claude Code, with live usage limits.</p>
      <dl class="about-meta">
        <dt>Author</dt>
        <dd>unicorntearsproject &amp; Claude</dd>
        <dt>Source</dt>
        <dd><a href="#" data-link="https://github.com/unicorntearsproject/claude-vscode-account-manager">unicorntearsproject/claude-vscode-account-manager</a></dd>
      </dl>
      <p class="about-fork">
        Continues
        <a href="#" data-link="https://github.com/tursoft/account-manager-for-claude">tursoft/account-manager-for-claude</a>
        by Muhammet Tur&#351;ak (tursoft), who wrote the redesigned panel, usage analytics, availability
        calendar, account proposals, tags, automatic switching and the settings panel. That project in
        turn started from
        <a href="#" data-link="https://github.com/KrzysztofZander/claude-account-switcher">KrzysztofZander/claude-account-switcher</a>
        by Krzysztof Zander, the original account-switching core. Thanks to both!
      </p>
      <p class="about-license">MIT License</p>
    </div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function displayUsageError(
  error: string | undefined,
  needsReauthorization: boolean
): string | undefined {
  if (needsReauthorization) {
    return "The saved login expired or was revoked, so usage cannot be read. Reauthorize to use this account again.";
  }
  return error;
}
