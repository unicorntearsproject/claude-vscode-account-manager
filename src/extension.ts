import "./bootstrap"; // must stay first: sets this window's account before Claude Code activates
import * as crypto from "crypto";
import { spawn } from "child_process";
import { cleanEnvFor, snapEnvOverrides } from "./cleanEnv";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { AccountStore } from "./accountStore";
import { AccountWindowService } from "./accountWindow";
import {
  AutoProposals,
  AutoSwitchSettings,
  autoSwitchTargets,
  PendingSwitch,
  ProposalTrigger,
  proposalTrigger,
} from "./autoSwitch";
import { BrowserOAuthLogin } from "./browserOAuth";
import {
  getConfiguredClaudeCommand,
  missingClaudeCliMessage,
  quoteForTerminal,
  getConfiguredBrowserCommand,
  resolveClaudeCommand,
} from "./cli";
import { CredentialSync, CurrentAccountState } from "./credentialSync";
import { hasUsableOAuthCreds, sameNonEmptyToken } from "./credentialValidation";
import { CredentialsManager, sharedConfigDir, sharedConfigFile } from "./credentials";
import { SessionsLoader } from "./sessionsLoader";
import { assignFolder } from "./windowHints";
import { readJsonObject } from "./sharedConfig";
import { themeClass, watchTheme } from "./ui/theme";
import {
  BackupError,
  BackupSettings,
  createBackupZip,
  MIN_BACKUP_PASSWORD_LENGTH,
  readBackupZip,
  writeBackupFile,
} from "./backup";
import { defaultProfileLabel, identityLabel, profileIdentity, sameIdentity } from "./identity";
import { cleanAccountDir } from "./configCleanup";
import { getAccountConfigDir, isSafeProfileId } from "./isolatedConfig";
import { LimitResetNotifier } from "./limitNotifier";
import { SharedPolling, claimMarker } from "./pollLease";
import { UsageHistory } from "./usageHistory";
import { requiresProfileReauthorization, TokenRefresher } from "./oauth";
import { ProfileActivityRegistry } from "./profileActivity";
import { ProposeAccount, ProposeFor } from "./propose";
import { SwitchService } from "./switchService";
import { WindowAccount } from "./windowAccount";
import { allTags, formatTags, normalizeTags, parseTags } from "./tags";
import { AccountsViewProvider } from "./ui/accountsView";
import { AnalyticsPanel } from "./ui/analyticsPanel";
import { AvailabilityPanel } from "./ui/availabilityPanel";
import { SettingsPanel } from "./ui/settingsPanel";
import { StatusBarController } from "./ui/statusBar";
import { fetchUsage, MIN_POLL_INTERVAL_SECONDS, UsagePoller } from "./usage";
import { anthropicQueue, DEFAULT_REQUEST_DELAY_SECONDS } from "./requestQueue";
import { AccountProfile, ClaudeAuthIdentity, OAuthCreds, UsageSnapshot } from "./types";
import { WarmupService } from "./warmup";

const LOGIN_WATCH_TIMEOUT_MS = 15 * 60_000;
const LOGIN_POLL_INTERVAL_MS = 3_000;
const CREDENTIALS_WATCH_INTERVAL_MS = 2_000;

let windowAccount: WindowAccount | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const store = new AccountStore(context);
  const credentials = new CredentialsManager();
  const refresher = new TokenRefresher();
  const browserOAuth = new BrowserOAuthLogin();
  const profileActivity = new ProfileActivityRegistry(context);
  const homeDir = (id: string) => getAccountConfigDir(context, id);
  // First of all, and synchronously: this window's account must be in the environment
  // before Claude Code starts its first session.
  const windows = new WindowAccount(
    context,
    credentials,
    (id) => store.get(id),
    homeDir
  );
  windows.start();
  windowAccount = windows;
  context.subscriptions.push(windows);
  const sync = new CredentialSync(store, credentials, refresher, homeDir);
  let warnedAboutWriteBack = false;
  sync.onProblem = (message) => {
    if (!warnedAboutWriteBack) {
      warnedAboutWriteBack = true;
      void vscode.window.showWarningMessage(message);
    }
  };
  // The window's dir may hold a login that rotated elsewhere since it was last here.
  if (windows.id) {
    void sync.prepareHomeDir(windows.id);
  }
  const switchService = new SwitchService(
    store,
    credentials,
    sync,
    (id) => profileActivity.isActive(id, { excludeSelf: true }),
    windows,
    (id) => profileActivity.markPending(id)
  );
  const warmupService = new WarmupService(context, store, sync, profileActivity);
  const accountWindowService = new AccountWindowService(store, sync, windows, profileActivity);
  const statusBar = new StatusBarController(store);
  const extensionVersion = String(context.extension.packageJSON.version ?? "");
  const viewProvider = new AccountsViewProvider(
    context.extensionUri,
    store,
    extensionVersion,
    context.globalState
  );

  const config = () => vscode.workspace.getConfiguration("claudeVscodeAccountManager");

  /** Requests to Anthropic run one at a time; this is the pause between them. */
  const applyRequestDelay = () =>
    anthropicQueue.setGap(
      Math.min(60, Math.max(0, config().get<number>("requestDelaySeconds", DEFAULT_REQUEST_DELAY_SECONDS))) * 1000
    );
  applyRequestDelay();
  const getInterval = () =>
    config().get<boolean>("autoRefresh", true) ? config().get<number>("pollIntervalSeconds", 240) : 0;

  // --- Limit reset notifications ---

  const limitNotifier = new LimitResetNotifier(
    ({ profileId, window }) => {
      if (!config().get<boolean>("notifyOnLimitReset", true)) {
        return;
      }
      const profile = store.get(profileId);
      if (!profile) {
        return;
      }
      const isActive = store.getActiveId() === profileId;
      if (!isActive && profile.excludedFromProposals) {
        return; // kept out of proposals: do not invite a switch to it either
      }
      const actions = isActive ? [] : ["Switch"];
      void vscode.window
        .showInformationMessage(
          `"${profile.label}": the ${window.label} limit is available again (${window.percent}% used).`,
          ...actions
        )
        .then((choice) => {
          if (choice === "Switch") {
            void vscode.commands.executeCommand("claudeVscodeAccountManager.switchAccount", profileId);
          }
        });
    },
    // Not forced: a re-check must respect the 429 pause. It is retried by the notifier while still used up.
    (profileId) => void poller.pollOne(profileId, false).catch(() => undefined).then(refreshUI),
    // One toast per (account, limit, cycle) across all windows.
    (key) => claimMarker(path.join(context.globalStorageUri.fsPath, "limit-notices"), key)
  );

  // The proposal the extension opens on its own when a limit of the active account runs
  // low, with its countdown to an automatic switch (see "Proposing the next account").
  const autoProposals = new AutoProposals(
    (pending) => void runAutoSwitch(pending),
    (proposal) => viewProvider.setAutoProposal(proposal)
  );

  const refreshUI = () => {
    statusBar.refresh();
    autoProposals.activeChanged(store.getActiveId());
    viewProvider.refresh();
    limitNotifier.schedule(store.list());
    AvailabilityPanel.notifyChanged();
  };

  // --- Current account tracking ---

  // Usage of an unsaved current login (it has no profile, so the poller never sees it).
  let currentUsageAt = 0;
  let currentUsageBackoffUntil = 0;
  let currentUsageBusy = false;
  const refreshCurrentUsage = async (unsaved: boolean, force = false) => {
    if (!unsaved) {
      currentUsageAt = 0;
      return;
    }
    const now = Date.now();
    const throttled = !force && now - currentUsageAt < MIN_POLL_INTERVAL_SECONDS * 1000;
    if (currentUsageBusy || now < currentUsageBackoffUntil || throttled) {
      return;
    }
    currentUsageBusy = true; // before the first await, so a second call cannot start a second check
    viewProvider.setSessionBusy(true);
    try {
      const creds = await credentials.readCurrent();
      if (!creds) {
        return;
      }
      const result = await fetchUsage(creds);
      currentUsageAt = Date.now();
      if (result.retryAfter) {
        currentUsageBackoffUntil = result.retryAfter;
      }
      viewProvider.setCurrentUsage(result.snapshot?.windows);
    } finally {
      currentUsageBusy = false;
      viewProvider.setSessionBusy(false);
    }
  };

  let currentUnsaved = false;
  let lastCurrentState: CurrentAccountState | undefined;
  const currentUsageTimer = setInterval(
    () => {
      if (getInterval() > 0) {
        void refreshCurrentUsage(currentUnsaved);
      }
    },
    MIN_POLL_INTERVAL_SECONDS * 1000
  );
  context.subscriptions.push({ dispose: () => clearInterval(currentUsageTimer) });

  let notifiedUnsavedKey: string | undefined;
  const applyCurrentState = (state: CurrentAccountState) => {
    profileActivity.setActiveProfile(store.getActiveId());
    statusBar.setUnsavedIdentity(state.unsavedIdentity);
    viewProvider.setCurrentSession(state);
    lastCurrentState = state;
    currentUnsaved = Boolean(state.loggedIn && !state.ownerId);
    void refreshCurrentUsage(currentUnsaved);
    const key = state.unsavedIdentity ? identityLabel(state.unsavedIdentity) : undefined;
    if (key && key !== notifiedUnsavedKey) {
      notifiedUnsavedKey = key;
      void vscode.window
        .showInformationMessage(
          `Claude Code is logged in as ${key}, which is not saved as a profile yet.`,
          "Save as profile"
        )
        .then((choice) => {
          if (choice === "Save as profile") {
            void vscode.commands.executeCommand("claudeVscodeAccountManager.addCurrentAccount");
          }
        });
    }
    if (!key) {
      notifiedUnsavedKey = undefined;
    }
  };

  const synchronizeCurrentProfile = async (options: { retryFailed?: boolean } = {}) => {
    try {
      applyCurrentState(await sync.syncCurrent(options));
    } catch {
      profileActivity.setActiveProfile(store.getActiveId());
    }
  };

  // Claude Code rewrites its stored login (the credentials file, or the keychain on
  // macOS) on every token rotation and on /login. Import each new generation right
  // away instead of waiting for the next usage poll, so the saved profile never keeps
  // an already spent refresh token.
  // The same login can sit in several config dirs (this window's, the shared one used by
  // terminals). Claude Code rotates the single-use refresh token in whichever it runs
  // in, so the newest generation is written to every copy.
  let reconciling = false;
  const reconcileReplicas = async () => {
    if (reconciling) {
      return;
    }
    reconciling = true;
    try {
      const ids = new Set<string>();
      const active = store.getActiveId();
      if (active) {
        ids.add(active);
      }
      const shared = await sync.sharedLoginOwner();
      if (shared) {
        ids.add(shared);
      }
      for (const id of ids) {
        await sync.propagate(id);
      }
    } catch {
      /* the next change or poll tries again */
    } finally {
      reconciling = false;
    }
  };

  let watchedCredentialsPaths: string[] = [];
  let syncTimer: NodeJS.Timeout | undefined;
  const onCredentialsFileChanged = () => {
    if (syncTimer) {
      clearTimeout(syncTimer);
    }
    syncTimer = setTimeout(() => {
      syncTimer = undefined;
      void synchronizeCurrentProfile().then(reconcileReplicas).then(refreshUI);
    }, 750);
  };
  const watchCredentialsFile = () => {
    const next = credentials.getWatchPaths();
    if (next.join("\n") === watchedCredentialsPaths.join("\n")) {
      return;
    }
    for (const file of watchedCredentialsPaths) {
      fs.unwatchFile(file, onCredentialsFileChanged);
    }
    watchedCredentialsPaths = next;
    for (const file of next) {
      fs.watchFile(file, { interval: CREDENTIALS_WATCH_INTERVAL_MS }, onCredentialsFileChanged);
    }
  };

  // --- Login helpers ---

  /**
   * Opens the sign-in page in the chosen browser (setting) or the system default. The
   * link is always offered for copying, because a browser that fails to start (or the
   * wrong profile) leaves the user with nothing to click otherwise.
   */
  const openSignInPage = async (url: string): Promise<boolean> => {
    void vscode.window
      .showInformationMessage("Sign in to Claude in your browser. If it does not open, copy the link.", "Copy link")
      .then(async (choice) => {
        if (choice === "Copy link") {
          await vscode.env.clipboard.writeText(url);
        }
      });
    const browser = getConfiguredBrowserCommand() || (snapEnvOverrides(process.env).SNAP === null ? "xdg-open" : "");
    if (browser) {
      const started = await new Promise<boolean>((resolve) => {
        try {
          const child = spawn(browser, [url], { detached: true, stdio: "ignore", env: cleanEnvFor(process.env) });
          child.once("error", () => resolve(false));
          child.once("spawn", () => {
            child.unref();
            resolve(true);
          });
        } catch {
          resolve(false);
        }
      });
      if (started) {
        return true;
      }
      void vscode.window.showWarningMessage(`Could not start "${browser}"; using the default browser instead.`);
    }
    return vscode.env.openExternal(vscode.Uri.parse(url));
  };

  const authorizeInBrowser = async (configDir?: string) => {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Waiting for Claude authorization in your browser...",
        cancellable: true,
      },
      (_progress, token) => {
        const abort = new AbortController();
        token.onCancellationRequested(() => abort.abort());
        return browserOAuth.authorize((url) => openSignInPage(url), abort.signal);
      }
    );
    if (result.ok && result.creds) {
      sync.rememberIdentity(result.creds, result.identity);
      try {
        await credentials.writeCreds(result.creds, configDir, {
          organizationUuid: result.identity?.orgId ?? null,
        });
      } catch (e) {
        // The tokens are the only copy of a fresh login: keep them in the vault.
        const existing = result.identity ? store.findByIdentity(result.identity) : undefined;
        if (existing) {
          await store.updateCreds(existing.id, result.creds);
        } else {
          await store.addFromCreds(defaultProfileLabel(result.identity, result.creds), result.creds, {
            identity: result.identity,
            activate: false,
          });
        }
        vscode.window.showWarningMessage(
          `Could not write the login to Claude Code's folder (${(e as Error).message}). ` +
            "It was saved as a profile instead; use Switch to use it."
        );
        refreshUI();
      }
    }
    return result;
  };

  const openClaudeLogin = async (options?: { configDir?: string; terminalName?: string }) => {
    const configuredCommand = getConfiguredClaudeCommand();
    const resolvedCommand = resolveClaudeCommand(configuredCommand);
    if (!resolvedCommand) {
      const result = await authorizeInBrowser(options?.configDir);
      if (!result.ok) {
        vscode.window.showWarningMessage(
          `${missingClaudeCliMessage()} Browser authorization also failed: ${result.error ?? "unknown error"}`
        );
      } else {
        vscode.window.showInformationMessage(
          "Claude authorization completed in the browser without the Claude Code CLI."
        );
      }
      return { ok: result.ok, usedBrowser: true, identity: result.identity };
    }

    const terminal = vscode.window.createTerminal({
      name: options?.terminalName ?? "Claude Login",
      env: {
        ...snapEnvOverrides(process.env), // a snap VS Code would make the CLI start a crashing browser
        ...(options?.configDir ? { CLAUDE_CONFIG_DIR: options.configDir } : {}),
        ...(getConfiguredBrowserCommand() ? { BROWSER: getConfiguredBrowserCommand() } : {}), // the CLI opens its sign-in page with $BROWSER
      },
    });
    terminal.show();
    terminal.sendText(`${quoteForTerminal(resolvedCommand)} auth login`);
    return { ok: true, usedBrowser: false, identity: undefined as ClaudeAuthIdentity | undefined };
  };

  /**
   * Resolves once an isolated login wrote new usable credentials into `configDir`
   * (or after a timeout), so the user does not have to click "Complete" manually.
   */
  const pendingLoginWatches = new Set<() => void>();
  const waitForLogin = (configDir: string, previous: OAuthCreds | null) =>
    new Promise<boolean>((resolve) => {
      const files = credentials.getWatchPaths(configDir);
      let settled = false;
      let checking = false;
      let recheck = false;
      const finish = (value: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        for (const file of files) {
          fs.unwatchFile(file, check);
        }
        clearInterval(poll);
        clearTimeout(timeout);
        pendingLoginWatches.delete(cancel);
        resolve(value);
      };
      const cancel = () => finish(false);
      // Reading the keychain is asynchronous: a change seen during a read is checked
      // again afterwards instead of being dropped.
      const check = () => {
        if (settled) {
          return;
        }
        if (checking) {
          recheck = true;
          return;
        }
        checking = true;
        void credentials
          .readCurrent(configDir)
          .catch(() => null)
          .then((creds) => {
            checking = false;
            if (
              creds &&
              hasUsableOAuthCreds(creds) &&
              !(previous && sameNonEmptyToken(previous.refreshToken, creds.refreshToken))
            ) {
              finish(true);
            } else if (recheck) {
              recheck = false;
              check();
            }
          });
      };
      const timeout = setTimeout(cancel, LOGIN_WATCH_TIMEOUT_MS);
      // Watching catches the login at once; polling covers stores without a watchable file.
      const poll = setInterval(check, LOGIN_POLL_INTERVAL_MS);
      pendingLoginWatches.add(cancel);
      for (const file of files) {
        fs.watchFile(file, { interval: 1_000 }, check);
      }
      check();
    });

  // --- Isolated reauthorization of a saved profile ---

  const completeProfileReauthorization = async (
    id: string,
    silentWhenMissing = false
  ): Promise<{ ok: boolean; message: string; missing?: boolean }> => {
    const profile = store.get(id);
    if (!profile) {
      return { ok: false, message: "Profile not found." };
    }

    const configDir = homeDir(id);
    const creds = await credentials.readCurrent(configDir);
    if (!creds || !hasUsableOAuthCreds(creds)) {
      return {
        ok: false,
        missing: silentWhenMissing,
        message: `No completed isolated login found for "${profile.label}" yet.`,
      };
    }

    const identity = await sync.identify(creds, configDir);
    if (!identity) {
      return {
        ok: false,
        message: `Could not verify which Claude account the isolated login for "${profile.label}" belongs to.`,
      };
    }

    const conflict = store.findByIdentity(identity, id);
    if (conflict) {
      await credentials.moveCredentialsAside(configDir, "foreign-login").catch(() => null);
      return {
        ok: false,
        message:
          `The isolated login belongs to "${conflict.label}" (${identityLabel(identity)}). ` +
          `"${profile.label}" was not overwritten.`,
      };
    }

    const previousIdentity = profileIdentity(profile);
    if (previousIdentity && !sameIdentity(previousIdentity, identity)) {
      await credentials.moveCredentialsAside(configDir, "foreign-login").catch(() => null);
      return {
        ok: false,
        message:
          `The isolated login identity (${identityLabel(identity)}) does not match ` +
          `"${profile.label}" (${identityLabel(previousIdentity)}). The profile was not overwritten.`,
      };
    }

    await store.updateCreds(id, creds);
    await store.updateIdentity(id, identity);
    await store.clearUsageError(id);
    await sync.captureOAuthAccount(id, configDir);
    return {
      ok: true,
      message: `Reauthorized "${profile.label}" as ${identityLabel(identity)}.`,
    };
  };

  const startProfileReauthorization = async (id: string) => {
    const profile = store.get(id);
    if (!profile) {
      vscode.window.showWarningMessage("Profile not found.");
      return;
    }

    const configDir = homeDir(id);
    try {
      await sync.importHomeDir(id); // the vault keeps the newest generation before the login moves
      await credentials.moveCredentialsAside(configDir, "reauth-backup");
    } catch (e) {
      vscode.window.showWarningMessage((e as Error).message);
      return;
    }

    const login = await openClaudeLogin({
      configDir,
      terminalName: `Claude Login: ${profile.label}`,
    });
    if (!login.ok) {
      return;
    }

    const finish = async () => {
      const res = await completeProfileReauthorization(id);
      vscode.window[res.ok ? "showInformationMessage" : "showWarningMessage"](res.message);
      if (res.ok) {
        await poller.pollOne(id, true);
      }
      refreshUI();
    };

    if (login.usedBrowser || (await waitForLogin(configDir, null))) {
      await finish();
      return;
    }
    const choice = await vscode.window.showInformationMessage(
      `The isolated login for "${profile.label}" was not detected. Complete it manually once you finished logging in.`,
      "Complete reauthorization"
    );
    if (choice === "Complete reauthorization") {
      await finish();
    }
  };

  // --- Adding another account without touching the current one ---

  /** Deletes an isolated config dir that no profile uses, with its keychain items. */
  const discardConfigDir = async (configDir: string) => {
    await credentials.discard(configDir);
    fs.rmSync(configDir, { recursive: true, force: true });
  };

  const importIsolatedLogin = async (id: string, configDir: string) => {
    const creds = await credentials.readCurrent(configDir);
    if (!creds || !hasUsableOAuthCreds(creds)) {
      vscode.window.showWarningMessage("No completed Claude login was found.");
      return;
    }
    const identity = await sync.identify(creds, configDir);
    const existing = identity ? store.findByIdentity(identity) : undefined;
    if (existing) {
      await store.updateCreds(existing.id, creds);
      if (identity) {
        await store.updateIdentity(existing.id, identity);
      }
      await store.clearUsageError(existing.id);
      await sync.captureOAuthAccount(existing.id, configDir);
      await discardConfigDir(configDir);
      vscode.window.showInformationMessage(
        `This login belongs to the saved profile "${existing.label}"; it was refreshed with the new login.`
      );
      await poller.pollOne(existing.id, true);
      refreshUI();
      return;
    }

    const profile = await store.addFromCreds(defaultProfileLabel(identity, creds), creds, {
      id,
      identity,
      activate: false,
    });
    await sync.captureOAuthAccount(profile.id, configDir);
    offerRename(
      profile.id,
      `Saved "${profile.label}". The current Claude Code account was not changed; use Switch when you need it.`
    );
    await poller.pollOne(profile.id, true);
    refreshUI();
  };

  /** Confirms a newly saved profile (named after its email) with a shortcut to rename it. */
  const offerRename = (id: string, message: string) => {
    void vscode.window.showInformationMessage(message, "Rename").then((choice) => {
      if (choice === "Rename") {
        void vscode.commands.executeCommand("claudeVscodeAccountManager.renameAccount", id);
      }
    });
  };

  const addAccount = async () => {
    const id = crypto.randomUUID();
    const configDir = homeDir(id);
    fs.mkdirSync(configDir, { recursive: true });
    const login = await openClaudeLogin({ configDir, terminalName: "Claude Login: new account" });
    if (!login.ok) {
      await discardConfigDir(configDir);
      return;
    }
    if (!login.usedBrowser) {
      vscode.window.showInformationMessage(
        "Finish the login in the terminal/browser. The current Claude Code account stays untouched; the new account is saved automatically."
      );
      if (!(await waitForLogin(configDir, null))) {
        await discardConfigDir(configDir);
        vscode.window.showWarningMessage("No completed Claude login was detected. Nothing was saved.");
        return;
      }
    }
    await importIsolatedLogin(id, configDir);
  };

  // --- Proposing the next account ---

  /** Automatic switching as configured; with a single saved account there is nothing to switch to. */
  const autoSwitchSettings = (): AutoSwitchSettings => ({
    enabled: config().get<boolean>("autoSwitch.enabled", false) && store.list().length > 1,
    thresholdPercent: Math.min(100, Math.max(1, config().get<number>("autoSwitch.thresholdPercent", 95))),
    countdownSeconds: Math.min(600, Math.max(5, config().get<number>("autoSwitch.countdownSeconds", 30))),
  });

  /** The saved accounts as proposals rank them, the same way the accounts panel sees them. */
  const proposalAccounts = (): Promise<ProposeAccount[]> => {
    const activeId = store.getActiveId();
    return Promise.all(
      store.list().map(async (p) => {
        const creds = await store.getCreds(p.id);
        return {
          id: p.id,
          label: p.label,
          isActive: p.id === activeId,
          needsReauthorization:
            !hasUsableOAuthCreds(creds) ||
            store.isRefreshTokenDead(p.id, creds?.refreshToken) ||
            requiresProfileReauthorization(p.lastUsage?.error),
          excludedFromProposals: Boolean(p.excludedFromProposals),
          windows: p.lastUsage?.windows ?? [],
        };
      })
    );
  };

  /** The accounts an automatic switch away from `fromId` can go to, best first. */
  const switchTargets = async (fromId: string, kind: ProposeFor) =>
    autoSwitchTargets(await proposalAccounts(), kind, fromId, autoSwitchSettings().thresholdPercent, (id) =>
      profileActivity.isActive(id, { excludeSelf: true })
    );

  /**
   * Proposes the next accounts for a limit of the active account. With a countdown, the
   * best one that can take over is switched to when it ends.
   */
  const proposeNext = async (fromId: string, trigger: ProposalTrigger) => {
    const [target] = trigger.countdown ? await switchTargets(fromId, trigger.kind) : [];
    if (store.getActiveId() !== fromId) {
      return; // switched while the accounts were read
    }
    if (autoProposals.get()?.countdown && autoProposals.get()?.fromId === fromId) {
      return; // a countdown to a switch away from this account is running: let it finish
    }
    autoProposals.open(
      fromId,
      trigger.kind,
      target && { targetId: target.id, seconds: autoSwitchSettings().countdownSeconds }
    );
    viewProvider.reveal();
  };

  /** The countdown ended (or Switch now): switch, unless the login changed or the target can no longer take over. */
  const runAutoSwitch = async ({ fromId, kind, targetId }: PendingSwitch) => {
    // Another window, the CLI or /login may have changed the login during the countdown.
    await synchronizeCurrentProfile();
    if (store.getActiveId() !== fromId) {
      autoProposals.close();
      return;
    }
    if (!(await switchTargets(fromId, kind)).some((a) => a.id === targetId)) {
      vscode.window.showWarningMessage(
        `Did not switch to "${store.get(targetId)?.label ?? "the proposed account"}": it can no longer take over. ` +
          "Pick another account in the proposal."
      );
      return;
    }
    autoProposals.close();
    await switchToProfile(targetId);
  };

  const poller = new UsagePoller(
    store,
    sync,
    getInterval,
    refreshUI,
    (id, previous, next, fetched) => {
      limitNotifier.onSnapshot(id, previous, next);
      // A limit of the active account ran out, or its 5h limit reached the automatic switch
      // threshold: propose the next accounts right away.
      if (id === store.getActiveId()) {
        const trigger = proposalTrigger(previous, next, autoSwitchSettings());
        if (trigger) {
          void proposeNext(id, trigger);
        }
      }
      // Only the window that fetched a reading records it, so the file does not grow once per window.
      if (fetched && historyEnabled()) {
        const profile = store.get(id);
        void history
          .record(id, next, { label: profile?.label, plan: profile?.subscriptionType })
          .then((written) => written && AnalyticsPanel.notifyNewData());
      }
    },
    applyCurrentState,
    new SharedPolling(path.join(context.globalStorageUri.fsPath, "usage-polling"))
  );
  poller.onBusyChange = (ids, all) => viewProvider.setBusy(ids, all);
  // The panel's buttons on the extension's own proposal: Switch now, Cancel (the countdown), Dismiss.
  viewProvider.onAutoProposal = (action, proposalId) => {
    // A click on a proposal that was replaced in the meantime must not act on the new one.
    if (proposalId !== undefined && autoProposals.get()?.id !== proposalId) {
      return;
    }
    autoProposals[action]();
  };
  // The countdown's target was just excluded from proposals: count down to the next best
  // account instead, or stop the countdown when none can take over.
  viewProvider.onProposalExclusion = async (id, excluded) => {
    const proposal = autoProposals.get();
    if (!excluded || proposal?.countdown?.targetId !== id) {
      return;
    }
    const [next] = await switchTargets(proposal.fromId, proposal.kind);
    if (autoProposals.get()?.id !== proposal.id) {
      return; // replaced or closed while the accounts were read
    }
    if (next) {
      autoProposals.retarget(next.id);
    } else {
      autoProposals.stopCountdown();
    }
  };

  /** The threshold changed: a running countdown must still point at an account below it. */
  const revalidateCountdown = async () => {
    const proposal = autoProposals.get();
    if (!proposal?.countdown) {
      return;
    }
    const targets = await switchTargets(proposal.fromId, proposal.kind);
    if (autoProposals.get()?.id !== proposal.id || !autoProposals.get()?.countdown) {
      return; // replaced, closed or stopped while the accounts were read
    }
    if (targets.some((a) => a.id === proposal.countdown!.targetId)) {
      return;
    }
    if (targets[0]) {
      autoProposals.retarget(targets[0].id);
    } else {
      autoProposals.stopCountdown();
    }
  };

  // Publish the remembered owner before asynchronous startup work, so another
  // window does not start a second session on this login during restart.
  profileActivity.setActiveProfile(store.getActiveId());

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(AccountsViewProvider.viewType, viewProvider),
    statusBar,
    profileActivity,
    { dispose: () => poller.stop() },
    limitNotifier,
    autoProposals,
    {
      dispose: () => {
        for (const file of watchedCredentialsPaths) {
          fs.unwatchFile(file, onCredentialsFileChanged);
        }
        if (syncTimer) {
          clearTimeout(syncTimer);
        }
        for (const cancel of [...pendingLoginWatches]) {
          cancel();
        }
      },
    }
  );

  // --- Commands ---

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.addCurrentAccount", async () => {
      const res = await switchService.captureCurrent();
      if (res.createdId) {
        offerRename(res.createdId, res.message);
      } else {
        vscode.window[res.ok ? "showInformationMessage" : "showWarningMessage"](res.message);
      }
      await synchronizeCurrentProfile();
      const activeId = store.getActiveId();
      if (res.ok && activeId) {
        await poller.pollOne(activeId, true);
      }
      refreshUI();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.addAccount", () => addAccount())
  );

  /**
   * "Log in" in a window that runs on its own account. Signing in here would put another
   * account's tokens into this window's folder (two profiles sharing one rotating token),
   * and a terminal login would change the shared login instead of this window. So it
   * adds or refreshes a saved account in its own folder and leaves this window alone.
   */
  const addAccountFromWindow = async (browser: boolean) => {
    const label = windows.id ? store.get(windows.id)?.label : undefined;
    vscode.window.showInformationMessage(
      `This window runs on "${label ?? "its own account"}". Signing in saves the account you pick without changing this window; use Switch to use it.`
    );
    if (!browser) {
      await addAccount();
      return;
    }
    const id = crypto.randomUUID();
    const configDir = homeDir(id);
    fs.mkdirSync(configDir, { recursive: true });
    const result = await authorizeInBrowser(configDir);
    if (!result.ok) {
      await discardConfigDir(configDir);
      vscode.window.showWarningMessage(`Browser authorization failed: ${result.error ?? "unknown error"}`);
      return;
    }
    await importIsolatedLogin(id, configDir);
  };

  /** Switches Claude Code to a saved account; a profile whose login broke is offered for reauthorization. */
  const switchToProfile = async (targetId: string) => {
    let res = await switchService.switchTo(targetId);
    if (!res.ok && res.reauthProfileId) {
      const completed = await completeProfileReauthorization(res.reauthProfileId, true);
      if (completed.ok) {
        res = await switchService.switchTo(targetId);
      } else if (!completed.missing) {
        vscode.window.showWarningMessage(completed.message);
      }
    }
    if (!res.ok) {
      if (res.reauthProfileId) {
        const choice = await vscode.window.showWarningMessage(
          `${res.message} Reauthorize this profile in an isolated Claude login so another saved account cannot overwrite it.`,
          "Reauthorize profile"
        );
        if (choice === "Reauthorize profile") {
          await startProfileReauthorization(res.reauthProfileId);
        }
      } else if (res.message !== "Cancelled.") {
        vscode.window.showWarningMessage(res.message);
      }
    }
    profileActivity.setActiveProfile(store.getActiveId());
    refreshUI();
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.switchAccount", async (id?: string) => {
      // Switching by hand takes over from a countdown to an automatic switch.
      autoProposals.stopCountdown();
      const targetId = id ?? (await pickAccount(store, "Switch to account…"));
      if (!targetId) {
        return;
      }
      // Picking from the list is already a deliberate choice; a single click on a
      // Switch button (panel, notification) asks first.
      if (id && !(await confirmSwitch(targetId))) {
        return;
      }
      await switchToProfile(targetId);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.refreshUsage", async (id?: string) => {
      if (id) {
        await poller.pollOne(id, true);
        refreshUI();
      } else {
        await poller.pollAll(true);
      }
    })
  );

  /** "5h 30% · 7d 12% · Fable 4%" for a usage snapshot. */
  const usageSummary = (snapshot: UsageSnapshot | undefined): string => {
    const windows = snapshot?.windows ?? [];
    if (windows.length === 0) {
      return "usage unknown";
    }
    return windows
      .map((w) => {
        const scope = /^Weekly \((.+)\)$/.exec(w.label)?.[1];
        const short = w.kind === "session" ? "5h" : scope && scope !== "all" ? scope : "7d";
        return `${short} ${w.percent}%`;
      })
      .join(" · ");
  };

  const describeProfile = (profileId: string): string => {
    const p = store.get(profileId);
    if (!p) {
      return "Unknown account";
    }
    const plan = p.subscriptionType ? ` (${p.subscriptionType})` : "";
    return `${p.label}${plan} — ${usageSummary(p.lastUsage)}`;
  };

  /** Asks before switching, naming the current and the target account. */
  const confirmSwitch = async (targetId: string): Promise<boolean> => {
    const activeId = store.getActiveId();
    let from: string;
    let note = "";
    if (lastCurrentState?.loggedIn === false) {
      from = "No account logged in";
    } else if (lastCurrentState?.unsavedIdentity || (lastCurrentState?.loggedIn && !activeId)) {
      const who = lastCurrentState?.unsavedIdentity ? identityLabel(lastCurrentState.unsavedIdentity) : "Unknown account";
      from = `${who} (not saved)`;
      note =
        "\n\nThe current login is not in your account list. Save it first if you want to switch back to it later.";
    } else if (activeId) {
      from = describeProfile(activeId);
    } else {
      from = "Unknown account";
    }
    const choice = await vscode.window.showInformationMessage(
      `Switch Claude Code to "${store.get(targetId)?.label ?? targetId}"?`,
      { modal: true, detail: `From:  ${from}\nTo:      ${describeProfile(targetId)}${note}` },
      "Switch"
    );
    return choice === "Switch";
  };

  // Reloads everything the panel shows: the detected login, the account list, and
  // the limits of every account and of an unsaved current login.
  let refreshingAll: Promise<void> | undefined;
  const refreshAll = () => {
    refreshingAll ??= Promise.resolve(
      vscode.window.withProgress({ location: { viewId: AccountsViewProvider.viewType } }, async () => {
        // Check the login Claude Code (CLI or extension) uses now, retrying a failed
        // account lookup; polling then records identities of older profiles, so
        // check once more before showing the result.
        await synchronizeCurrentProfile({ retryFailed: true });
        await poller.pollAll(true);
        await synchronizeCurrentProfile({ retryFailed: true });
        await refreshCurrentUsage(currentUnsaved, true);
        refreshUI();
      })
    ).finally(() => {
      refreshingAll = undefined;
    });
    return refreshingAll;
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.refreshAll", refreshAll)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.sayHi", async (id?: string) => {
      const targetIds = id ? [id] : await pickWarmupTargets(store);
      if (!targetIds || targetIds.length === 0) {
        return;
      }

      for (const targetId of targetIds) {
        const res = await warmupService.sayHi(targetId);
        vscode.window[res.ok ? "showInformationMessage" : "showWarningMessage"](res.message);
        if (res.ok) {
          await poller.pollOne(targetId, true);
        }
      }
      refreshUI();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.openIndependentWindow", async (id?: string) => {
      const targetIds = id ? [id] : await pickWindowTargets(store);
      if (!targetIds || targetIds.length === 0) {
        return;
      }

      for (const targetId of targetIds) {
        const res = await accountWindowService.open(targetId);
        vscode.window[res.ok ? "showInformationMessage" : "showWarningMessage"](res.message);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.login", async () => {
      if (windows.id) {
        await addAccountFromWindow(false);
        return;
      }
      // Save the outgoing login's latest rotation before Claude Code replaces it.
      await synchronizeCurrentProfile();
      await openClaudeLogin();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.browserLogin", async () => {
      if (windows.id) {
        await addAccountFromWindow(true);
        return;
      }
      await synchronizeCurrentProfile();
      const result = await authorizeInBrowser();
      if (result.ok) {
        vscode.window.showInformationMessage(
          "Claude authorization completed in the browser. Reload the window so Claude Code uses it."
        );
        await synchronizeCurrentProfile();
      } else {
        vscode.window.showWarningMessage(
          `Browser authorization failed: ${result.error ?? "unknown error"}`
        );
      }
      refreshUI();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.reauthorizeProfile", async (id?: string) => {
      const targetId = id ?? (await pickAccount(store, "Reauthorize profile..."));
      if (targetId) {
        await startProfileReauthorization(targetId);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "claudeVscodeAccountManager.completeProfileReauthorization",
      async (id?: string) => {
        const targetId = id ?? (await pickAccount(store, "Complete profile reauthorization..."));
        if (!targetId) {
          return;
        }
        const res = await completeProfileReauthorization(targetId);
        vscode.window[res.ok ? "showInformationMessage" : "showWarningMessage"](res.message);
        if (res.ok) {
          await poller.pollOne(targetId, true);
        }
        refreshUI();
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.removeAccount", async (id?: string) => {
      const targetId = id ?? (await pickAccount(store, "Remove account profile…"));
      if (!targetId) {
        return;
      }
      const profile = store.get(targetId);
      const confirm = await vscode.window.showWarningMessage(
        `Remove the profile "${profile?.label ?? targetId}"? (does not log the account out of Claude)`,
        { modal: true },
        "Remove"
      );
      if (confirm === "Remove") {
        const wasWindowAccount = windows.id === targetId;
        await store.remove(targetId);
        if (wasWindowAccount) {
          await windows.assign(undefined); // this window goes back to the shared login on its next reload
        }
        // Its folder holds a live refresh token: remove it unless a window still runs on it.
        if (!wasWindowAccount && !profileActivity.isActive(targetId)) {
          await discardConfigDir(homeDir(targetId)).catch(() => undefined);
        }
        // The removed profile may have been the current login: detect it again so
        // the panel offers it as an unsaved session.
        await synchronizeCurrentProfile();
        refreshUI();
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.renameAccount", async (id?: string) => {
      const targetId = id ?? (await pickAccount(store, "Rename profile…"));
      if (!targetId) {
        return;
      }
      const profile = store.get(targetId);
      const label = await vscode.window.showInputBox({
        title: "New profile name",
        value: profile?.label,
        validateInput: (v) => (v.trim().length === 0 ? "Enter a name" : undefined),
      });
      if (label) {
        await store.rename(targetId, label.trim());
        refreshUI();
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.editTags", async (id?: string) => {
      const targetId = id ?? (await pickAccount(store, "Edit tags of profile…"));
      const profile = targetId ? store.get(targetId) : undefined;
      if (!targetId || !profile) {
        return;
      }
      const own = normalizeTags(profile.tags);
      const others = allTags(store.list()).filter((t) => !own.some((o) => o.toLowerCase() === t.toLowerCase()));
      const text = await vscode.window.showInputBox({
        title: `Tags of ${profile.label}`,
        prompt:
          "Comma-separated, e.g. work, client-a. Delete a tag to remove it; leave empty to remove all." +
          (others.length ? ` Used on other accounts: ${formatTags(others)}` : ""),
        value: formatTags(own),
        placeHolder: "work, personal",
      });
      if (text === undefined) {
        return; // cancelled
      }
      await store.setTags(targetId, parseTags(text));
      refreshUI();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.undoSwitch", async () => {
      autoProposals.stopCountdown();
      const res = await switchService.undoSwitch();
      profileActivity.setActiveProfile(store.getActiveId());
      vscode.window[res.ok ? "showInformationMessage" : "showWarningMessage"](res.message);
      refreshUI();
    })
  );

  // --- Usage history ---

  const history = new UsageHistory(path.join(context.globalStorageUri.fsPath, "usage-history"));
  const MAX_HISTORY_INTERVAL_SECONDS = 1800;
  const historyEnabled = () => config().get<boolean>("usageHistory.enabled", false);
  let historyTimer: NodeJS.Timeout | undefined;
  let historyPruneTimer: NodeJS.Timeout | undefined;

  /** While collection is on, reads every account's usage once per configured period. */
  const restartHistoryCollection = () => {
    clearInterval(historyTimer);
    clearInterval(historyPruneTimer);
    historyTimer = historyPruneTimer = undefined;
    if (!historyEnabled()) {
      return;
    }
    // 60 s..30 min: a longer gap between readings would show as "collection was off" in the charts.
    const seconds = Math.min(
      MAX_HISTORY_INTERVAL_SECONDS,
      Math.max(MIN_POLL_INTERVAL_SECONDS, config().get<number>("usageHistory.intervalSeconds", 60))
    );
    historyTimer = setInterval(() => {
      // With autoRefresh off nothing polls in the background, history included.
      if (getInterval() > 0) {
        void poller.pollAll(false, seconds);
      }
    }, seconds * 1000);
    const prune = () => void history.prune(config().get<number>("usageHistory.retentionDays", 90));
    prune();
    historyPruneTimer = setInterval(prune, 86_400_000);
  };
  context.subscriptions.push({
    dispose: () => {
      clearInterval(historyTimer);
      clearInterval(historyPruneTimer);
    },
  });

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.openAnalytics", () =>
      AnalyticsPanel.show(context.extensionUri, { store, history, getConfig: config })
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.openAvailability", () =>
      AvailabilityPanel.show(context.extensionUri, {
        store,
        history,
        getInitialListing: () => viewProvider.getListingSeed(),
        reorder: async (ids) => {
          await store.reorder(ids);
          refreshUI();
        },
      })
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.openSettings", () =>
      SettingsPanel.show(context.extensionUri, {
        properties: context.extension.packageJSON.contributes?.configuration?.properties ?? {},
        getConfig: config,
        extensionId: context.extension.id,
      })
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.clearUsageHistory", async () => {
      const confirm = await vscode.window.showWarningMessage(
        "Delete all collected usage history? Charts and the availability calendar lose their past data.",
        { modal: true },
        "Delete history"
      );
      if (confirm === "Delete history") {
        await history.clear();
        vscode.window.showInformationMessage("Usage history deleted.");
      }
    })
  );

  // --- Backup / restore ---

  // Machine-specific settings stay out of backups.
  const LOCAL_ONLY_SETTINGS = new Set(["credentialsPath", "claudeCommand", "browserCommand"]);
  const settingKeys = (): string[] =>
    Object.keys(context.extension.packageJSON.contributes?.configuration?.properties ?? {})
      .filter((k) => k.startsWith("claudeVscodeAccountManager."))
      .map((k) => k.slice("claudeVscodeAccountManager.".length))
      .filter((k) => !LOCAL_ONLY_SETTINGS.has(k));

  /** Panel choices plus the user's own (global) extension settings. */
  const collectBackupSettings = (): BackupSettings => {
    const values: Record<string, unknown> = {};
    for (const key of settingKeys()) {
      const value = config().inspect(key)?.globalValue;
      if (value !== undefined) {
        values[key] = value;
      }
    }
    return { view: viewProvider.getViewSettings(), config: values };
  };

  const restoreBackupSettings = async (settings: BackupSettings | undefined) => {
    if (settings?.view) {
      await viewProvider.applyViewSettings(settings.view);
    }
    const known = new Set(settingKeys());
    for (const [key, value] of Object.entries(settings?.config ?? {})) {
      if (known.has(key)) {
        await config().update(key, value, vscode.ConfigurationTarget.Global);
      }
    }
  };

  const askBackupPassword = async (confirm: boolean): Promise<string | undefined> => {
    const password = await vscode.window.showInputBox({
      title: confirm ? "Back up accounts: choose a password" : "Restore accounts: backup password",
      prompt: confirm
        ? "The backup contains login tokens. Anyone with the file and this password can use your accounts."
        : "Password used when the backup was created",
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) =>
        confirm && v.length < MIN_BACKUP_PASSWORD_LENGTH
          ? `Use at least ${MIN_BACKUP_PASSWORD_LENGTH} characters`
          : v.length === 0
            ? "Enter the password"
            : undefined,
    });
    if (!password || !confirm) {
      return password;
    }
    const again = await vscode.window.showInputBox({
      title: "Back up accounts: confirm password",
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v === password ? undefined : "Passwords do not match"),
    });
    return again === password ? password : undefined;
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.backupAccounts", async () => {
      if (store.list().length === 0) {
        vscode.window.showInformationMessage("There are no saved accounts to back up.");
        return;
      }
      // Pull the newest token rotation of the current login into the vault first.
      await synchronizeCurrentProfile();
      const password = await askBackupPassword(true);
      if (!password) {
        return;
      }
      // Local time, e.g. 20261029-105903, so several backups a day do not collide.
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const stamp =
        `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
        `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const target = await vscode.window.showSaveDialog({
        title: "Save account backup",
        defaultUri: vscode.Uri.joinPath(
          vscode.Uri.file(os.homedir()),
          `claude-accounts-${stamp}.zip`
        ),
        filters: { "ZIP archive": ["zip"] },
      });
      if (!target) {
        return;
      }
      try {
        const entries = await store.exportAll();
        const zip = await createBackupZip(entries, password, extensionVersion, collectBackupSettings());
        if (target.scheme === "file") {
          writeBackupFile(target.fsPath, zip); // 0600: the file holds login tokens
        } else {
          await vscode.workspace.fs.writeFile(target, zip);
        }
        vscode.window.showInformationMessage(
          `Backed up ${entries.length} account(s) to ${target.fsPath}. Keep the file and its password safe.`
        );
      } catch (e) {
        vscode.window.showErrorMessage(`Backup failed: ${(e as Error).message}`);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.restoreAccounts", async () => {
      const picked = await vscode.window.showOpenDialog({
        title: "Restore account backup",
        canSelectMany: false,
        filters: { "ZIP archive": ["zip"] },
      });
      if (!picked?.[0]) {
        return;
      }
      let data: Uint8Array;
      try {
        data = await vscode.workspace.fs.readFile(picked[0]);
      } catch (e) {
        vscode.window.showErrorMessage(`Could not read the backup: ${(e as Error).message}`);
        return;
      }

      for (;;) {
        const password = await askBackupPassword(false);
        if (!password) {
          return;
        }
        try {
          const { accounts: entries, settings } = await readBackupZip(data, password);
          const res = await store.restore(entries);
          await restoreBackupSettings(settings);
          await synchronizeCurrentProfile();
          vscode.window.showInformationMessage(
            `Restore finished: ${res.added} added, ${res.updated} updated with newer tokens, ` +
              `${res.unchanged} already up to date.`
          );
          refreshUI();
          void poller.pollAll(true);
          return;
        } catch (e) {
          const message = e instanceof BackupError ? e.message : `Restore failed: ${(e as Error).message}`;
          if (message === "Wrong password.") {
            const retry = await vscode.window.showWarningMessage("Wrong password.", "Try again");
            if (retry === "Try again") {
              continue;
            }
            return;
          }
          vscode.window.showErrorMessage(message);
          return;
        }
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.about", async () => {
      await vscode.commands.executeCommand("claudeVscodeAccountManager.accountsView.focus");
      viewProvider.showAbout();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeVscodeAccountManager.openPanel", () => {
      void vscode.commands.executeCommand("claudeVscodeAccountManager.accountsView.focus");
    })
  );

  // React to setting changes.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("claudeVscodeAccountManager.pollIntervalSeconds") ||
        e.affectsConfiguration("claudeVscodeAccountManager.autoRefresh")
      ) {
        poller.restart();
      }
      if (e.affectsConfiguration("claudeVscodeAccountManager.requestDelaySeconds")) {
        applyRequestDelay();
      }
      if (e.affectsConfiguration("claudeVscodeAccountManager.usageHistory")) {
        restartHistoryCollection();
        viewProvider.refresh(); // the panel's tracking notice follows the setting
      }
      if (e.affectsConfiguration("claudeVscodeAccountManager.warnThresholdPercent")) {
        refreshUI();
      }
      if (e.affectsConfiguration("claudeVscodeAccountManager.autoSwitch.enabled") && !autoSwitchSettings().enabled) {
        autoProposals.stopCountdown();
      }
      if (e.affectsConfiguration("claudeVscodeAccountManager.autoSwitch.thresholdPercent")) {
        void revalidateCountdown();
      }
      if (e.affectsConfiguration("claudeVscodeAccountManager.credentialsPath")) {
        watchCredentialsFile();
        onCredentialsFileChanged();
      }
    })
  );

  // A login can also change while this window is in the background (another
  // window, a terminal `claude /login`); check again when the user comes back.
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((e) => {
      if (e.focused) {
        onCredentialsFileChanged();
      } else {
        windows.flush();
      }
    })
  );

  // --- Sessions view (its code loads later, see sessionsLoader.ts) ---

  const output = vscode.window.createOutputChannel("Claude Account Manager", { log: true });
  let sharedLogin: { mtime: number; uuid?: string } | undefined;
  const sharedLoginUuid = () => {
    try {
      const mtime = fs.statSync(sharedConfigFile()).mtimeMs;
      if (sharedLogin?.mtime !== mtime) {
        const account = readJsonObject(sharedConfigFile())?.oauthAccount as { accountUuid?: unknown } | undefined;
        sharedLogin = { mtime, uuid: typeof account?.accountUuid === "string" ? account.accountUuid : undefined };
      }
      return sharedLogin?.uuid;
    } catch {
      return undefined; // not logged in
    }
  };
  /** A project got another account in the Sessions view. Its open window, if any, notices by itself. */
  const assignProject = async (folder: string, id: string | undefined): Promise<void> => {
    const uri = vscode.Uri.file(folder).toString();
    if (vscode.workspace.workspaceFolders?.some((f) => f.uri.toString() === uri)) {
      if (id) {
        await vscode.commands.executeCommand("claudeVscodeAccountManager.switchAccount", id);
      } else {
        const result = await switchService.useSharedLogin();
        output.info(result.message);
      }
      return;
    }
    const label = id ? store.get(id)?.label ?? "that account" : "the shared login";
    // As in SwitchService: the shared login's own account is used from there, never copied.
    const target = id && (await sync.sharedLoginOwner()) !== id ? id : null;
    if (target && !(await sync.prepareHomeDir(target)).ok) {
      void vscode.window.showWarningMessage(`"${label}" cannot be used right now: its login has to be renewed first (Reauthorize in the Accounts view).`);
      return;
    }
    assignFolder(context.globalStorageUri.fsPath, uri, target);
    void vscode.window.showInformationMessage(
      `${path.basename(folder)} now uses ${label}. Chats that are running keep their account until their window reloads.`
    );
  };
  windows.watchAssignment((id) => {
    const label = id ? store.get(id)?.label ?? "another account" : "the shared login";
    void switchService.offerReload(`Another window moved this project to ${label}.`);
  });
  const sessions = new SessionsLoader({
    context,
    configDir: sharedConfigDir(),
    accounts: () => store.list().map((p) => ({ id: p.id, label: p.label, uuid: p.authAccountUuid })),
    sharedUuid: sharedLoginUuid,
    assign: assignProject,
    themeClass,
    log: (message) => output.info(message),
  });
  context.subscriptions.push(output, sessions, watchTheme());

  watchCredentialsFile();
  let extensionDisposed = false;
  context.subscriptions.push({ dispose: () => (extensionDisposed = true) });
  void synchronizeCurrentProfile().then(() => {
    if (extensionDisposed) {
      return; // shut down meanwhile: starting the poller now would leak its timer
    }
    refreshUI();
    poller.start();
    restartHistoryCollection();
    void reconcileReplicas();
    void sweepAccountDirs();
  });

  // Folders of removed accounts (their logins are live refresh tokens) and files an
  // interrupted write left behind.
  async function sweepAccountDirs(): Promise<void> {
    const base = path.join(context.globalStorageUri.fsPath, "account-configs");
    let names: string[];
    try {
      names = fs.readdirSync(base);
    } catch {
      return;
    }
    for (const name of names) {
      if (!isSafeProfileId(name)) {
        continue;
      }
      const dir = path.join(base, name);
      if (store.get(name)) {
        cleanAccountDir(dir);
      } else if (
        windows.id !== name &&
        !profileActivity.isActive(name) &&
        Date.now() - fs.statSync(dir).mtimeMs > 30 * 60_000 // not an "add account" login still in progress
      ) {
        await discardConfigDir(dir).catch(() => undefined);
      }
    }
  }
}

export function deactivate(): void {
  // This window's settings go back to the shared .claude.json before the host exits.
  windowAccount?.flush();
}

/** Shared account-picker QuickPick with a usage preview. */
async function pickAccount(store: AccountStore, title: string): Promise<string | undefined> {
  const activeId = store.getActiveId();
  const accounts = store.list();
  if (accounts.length === 0) {
    vscode.window.showInformationMessage(
      "No saved accounts. Use \"Save current account as profile\" first."
    );
    return undefined;
  }

  const items = accounts.map((p: AccountProfile) => {
    const u = p.lastUsage;
    const parts: string[] = [];
    if (typeof u?.sessionPercent === "number") parts.push(`5h: ${u.sessionPercent}%`);
    if (typeof u?.weeklyPercent === "number") parts.push(`weekly: ${u.weeklyPercent}%`);
    if (u?.error) parts.push("⚠ usage error");
    return {
      label: (p.id === activeId ? "$(check) " : "$(account) ") + p.label,
      description: [p.subscriptionType, parts.join("  ")].filter(Boolean).join("  ·  "),
      id: p.id,
    };
  });

  const picked = await vscode.window.showQuickPick(items, {
    title,
    placeHolder: "Select an account",
    matchOnDescription: true,
  });
  return picked?.id;
}

async function pickWarmupTargets(store: AccountStore): Promise<string[] | undefined> {
  const accounts = store.list();
  const activeId = store.getActiveId();
  if (accounts.length === 0) {
    vscode.window.showInformationMessage(
      "No saved accounts. Use \"Save current account as profile\" first."
    );
    return undefined;
  }

  const inactive = accounts.filter((p) => p.id !== activeId);
  const items: Array<{ label: string; description?: string; ids: string[] }> = [];
  if (inactive.length > 1) {
    items.push({
      label: "$(run-all) Say Hi on all inactive accounts",
      description: `${inactive.length} accounts`,
      ids: inactive.map((p) => p.id),
    });
  }
  for (const p of accounts) {
    items.push({
      label: (p.id === activeId ? "$(circle-slash) " : "$(comment) ") + p.label,
      description:
        p.id === activeId
          ? "active account is skipped to avoid token races"
          : p.subscriptionType,
      ids: p.id === activeId ? [] : [p.id],
    });
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: "Say Hi",
    placeHolder: "Select account to warm up",
    matchOnDescription: true,
  });
  return picked?.ids;
}

async function pickWindowTargets(store: AccountStore): Promise<string[] | undefined> {
  const accounts = store.list();
  if (accounts.length === 0) {
    vscode.window.showInformationMessage(
      "No saved accounts. Use \"Save current account as profile\" first."
    );
    return undefined;
  }

  // The current account can't open a second window (two windows would share one refresh token).
  const activeId = store.getActiveId();
  const others = accounts.filter((p) => p.id !== activeId);
  if (others.length === 0) {
    vscode.window.showInformationMessage("There is no other saved account to open a window on.");
    return undefined;
  }
  const items: Array<{ label: string; description?: string; ids: string[] }> = [];
  if (others.length > 1) {
    items.push({
      label: "$(run-all) Open all other accounts in new windows",
      description: `${others.length} windows`,
      ids: others.map((p) => p.id),
    });
  }
  for (const p of others) {
    items.push({ label: "$(window) " + p.label, description: p.subscriptionType, ids: [p.id] });
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: "Open new window on an account",
    placeHolder: "Select account",
    matchOnDescription: true,
  });
  return picked?.ids;
}
