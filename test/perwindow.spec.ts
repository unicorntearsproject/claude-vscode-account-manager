import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { AccountStore } from "../src/accountStore";
import { claudeLockPaths, withClaudeConfigLocks, withClaudeStorageLock } from "../src/claudeLock";
import { cleanAccountDir } from "../src/configCleanup";
import { CredentialSync } from "../src/credentialSync";
import { CredentialsManager, forgetStartupConfigDirEnv } from "../src/credentials";
import { getAccountConfigDir, isSafeProfileId } from "../src/isolatedConfig";
import { TokenRefresher } from "../src/oauth";
import {
  isAccountSpecificKey,
  linkSharedEntries,
  mergeBackClaudeJson,
  readJsonObject,
  seedClaudeJson,
} from "../src/sharedConfig";
import { assignFolder, hintPath, readAssignment, readWindowHint, writeWindowHint } from "../src/windowHints";
import { WindowAccount } from "../src/windowAccount";
import { OAuthCreds } from "../src/types";
import { check, finish, section } from "./harness";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const ID_C = "33333333-3333-4333-8333-333333333333";

function memento() {
  const values = new Map<string, unknown>();
  return {
    values,
    get: <T>(key: string, def?: T): T => (values.has(key) ? values.get(key) : def) as T,
    update: async (key: string, value: unknown) => {
      if (value === undefined) values.delete(key);
      else values.set(key, value);
    },
    keys: () => [...values.keys()],
  };
}

function creds(name: string, expiresInMs = 3_600_000): OAuthCreds {
  return {
    accessToken: `${name}-access`,
    refreshToken: `${name}-refresh`,
    expiresAt: Date.now() + expiresInMs,
    scopes: ["user:profile", "user:inference"],
  };
}

/** Several windows share globalState and secrets; each has its own workspaceState. */
function windowOf(shared: { globalState: ReturnType<typeof memento>; secrets: Map<string, string>; root: string }) {
  const context = {
    globalState: shared.globalState,
    workspaceState: memento(),
    secrets: {
      get: async (k: string) => shared.secrets.get(k),
      store: async (k: string, v: string) => void shared.secrets.set(k, v),
      delete: async (k: string) => void shared.secrets.delete(k),
    },
    globalStorageUri: { fsPath: path.join(shared.root, "storage") },
    storageUri: { fsPath: path.join(shared.root, "workspace-storage") },
    environmentVariableCollection: {
      vars: new Map<string, string>(),
      replace(k: string, v: string) {
        this.vars.set(k, v);
      },
      delete(k: string) {
        this.vars.delete(k);
      },
    },
  };
  return context as unknown as vscode.ExtensionContext & {
    workspaceState: ReturnType<typeof memento>;
    environmentVariableCollection: typeof context.environmentVariableCollection;
  };
}

async function storeTests(): Promise<void> {
  section("account store: profiles per key, restore from an untrusted backup");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cvam-store-"));
  const shared = { globalState: memento(), secrets: new Map<string, string>(), root };
  const a = new AccountStore(windowOf(shared));
  const b = new AccountStore(windowOf(shared)); // another window, same storage
  const one = await a.addFromCreds("One", creds("one"), { activate: false });
  await b.addFromCreds("Two", creds("two"), { activate: false });
  check("a profile added in another window is visible", a.list().length === 2);
  await a.rename(one.id, "Uno");
  await b.updateUsage(one.id, { fetchedAt: 1, sessionPercent: 5, weeklyPercent: 1, windows: [] });
  check(
    "a poll in one window does not undo a rename in another",
    b.get(one.id)?.label === "Uno" && b.get(one.id)?.lastUsage?.sessionPercent === 5
  );
  await a.remove(one.id);
  check("removing deletes the profile and its tokens", b.list().length === 1 && !(await b.getCreds(one.id)));

  // The old single-array layout is migrated.
  const old = memento();
  old.values.set("claudeVscodeAccountManager.profiles", [{ id: ID_A, label: "Old", addedAt: 1, order: 0 }]);
  const migrated = new AccountStore(windowOf({ globalState: old, secrets: new Map(), root }));
  check("profiles saved as one array are migrated", migrated.list().length === 1 && !old.values.has("claudeVscodeAccountManager.profiles"));

  // Restore.
  const target = new AccountStore(windowOf({ globalState: memento(), secrets: new Map(), root }));
  const evil = { id: "../../../../.claude", label: "Evil", addedAt: 1, order: 0 };
  const res = await target.restore([{ profile: evil, creds: creds("evil") }]);
  const restored = target.list()[0];
  check("a restored profile id that is not a UUID gets a fresh one", res.added === 1 && isSafeProfileId(restored.id) && restored.id !== evil.id);
  check("its tokens are stored under the fresh id", (await target.getCreds(restored.id))?.accessToken === "evil-access");

  const live = await target.addFromCreds("Live", creds("live"), { id: ID_B, identity: { accountUuid: "u-b" }, activate: false });
  const backupOfLive = { profile: { ...live }, creds: creds("backup", 9_000_000) };
  await target.restore([backupOfLive]);
  check("a backup does not replace a working login, even a later-expiring one", (await target.getCreds(ID_B))?.accessToken === "live-access");
  await target.markRefreshTokenDead(ID_B, "live-refresh");
  const again = await target.restore([backupOfLive]);
  check("a backup supplies the login when the local one is dead", again.updated === 1 && (await target.getCreds(ID_B))?.accessToken === "backup-access");

  check("config dirs only exist for safe ids", (() => {
    try {
      getAccountConfigDir({ globalStorageUri: { fsPath: root } } as vscode.ExtensionContext, "../x");
      return false;
    } catch {
      return getAccountConfigDir({ globalStorageUri: { fsPath: root } } as vscode.ExtensionContext, ID_A).endsWith(ID_A);
    }
  })());
  fs.rmSync(root, { recursive: true, force: true });
}

function sharedConfigTests(): void {
  section("shared config: account-specific keys, symlinks, locking");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cvam-shared-"));
  check(
    "plan, usage, flags and model access are account-specific; preferences are not",
    ["hasAvailableSubscription", "cachedUsageUtilization", "modelAccessCache", "cachedGrowthBookFeatures", "bridgeOauthDeadExpiresAt", "oauthAccount"].every(isAccountSpecificKey) &&
      !["projects", "mcpServers", "hasCompletedOnboarding", "theme", "userID"].some(isAccountSpecificKey)
  );

  const sharedFile = path.join(root, "shared.json");
  const accountA = path.join(root, "a.json");
  const accountB = path.join(root, "b.json");
  fs.writeFileSync(
    sharedFile,
    JSON.stringify({ theme: "dark", hasAvailableSubscription: false, cachedUsageUtilization: { shared: 1 }, projects: { "/x": { n: 1 } } })
  );
  seedClaudeJson(sharedFile, accountA, { emailAddress: "a@x" });
  const seededA = readJsonObject(accountA)!;
  check("a new account starts without another account's caches", seededA.theme === "dark" && !("hasAvailableSubscription" in seededA) && !("cachedUsageUtilization" in seededA));

  // Window A learns its plan; that must not reach the shared file or account B.
  const baseA = readJsonObject(accountA)!;
  fs.writeFileSync(accountA, JSON.stringify({ ...baseA, hasAvailableSubscription: true, cachedUsageUtilization: { a: 1 }, theme: "light" }));
  mergeBackClaudeJson(sharedFile, accountA, baseA);
  const sharedAfter = readJsonObject(sharedFile)!;
  check("preferences are merged back", sharedAfter.theme === "light");
  check("account caches are not merged into the shared file", sharedAfter.hasAvailableSubscription === false && JSON.stringify(sharedAfter.cachedUsageUtilization) === '{"shared":1}');
  seedClaudeJson(sharedFile, accountB, { emailAddress: "b@x" });
  check("another account does not inherit them", !("hasAvailableSubscription" in readJsonObject(accountB)!));
  seedClaudeJson(sharedFile, accountA, { emailAddress: "a@x" });
  check("an account keeps its own caches across restarts", readJsonObject(accountA)!.hasAvailableSubscription === true);

  // A missing shared file is written whole, not as a patch.
  const lonely = path.join(root, "lonely.json");
  const mine = path.join(root, "mine.json");
  fs.writeFileSync(mine, JSON.stringify({ theme: "dark", projects: { "/p": {} }, oauthAccount: { e: 1 }, hasAvailableSubscription: true }));
  mergeBackClaudeJson(lonely, mine, {});
  const created = readJsonObject(lonely);
  check("a missing shared file gets this window's full preferences, never its identity or caches", !!created && created.theme === "dark" && !!created.projects && !("oauthAccount" in created) && !("hasAvailableSubscription" in created));

  // A symlinked shared file stays a symlink.
  const realFile = path.join(root, "dotfiles.json");
  const linkFile = path.join(root, "link.json");
  fs.writeFileSync(realFile, JSON.stringify({ theme: "dark" }));
  fs.symlinkSync(realFile, linkFile);
  const acct = path.join(root, "acct.json");
  const base = seedClaudeJson(linkFile, acct, undefined);
  fs.writeFileSync(acct, JSON.stringify({ ...base, theme: "light" }));
  mergeBackClaudeJson(linkFile, acct, base);
  check("merging through a symlinked shared file keeps the link", fs.lstatSync(linkFile).isSymbolicLink() && readJsonObject(realFile)!.theme === "light");

  // A held merge lock (another window) is waited for, a stale one is taken over.
  const lockDir = `${sharedFile}.account-manager.lock`;
  fs.mkdirSync(lockDir);
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lockDir, old, old);
  const baseLock = seedClaudeJson(sharedFile, acct, undefined);
  fs.writeFileSync(acct, JSON.stringify({ ...baseLock, theme: "blue" }));
  check("a stale merge lock is taken over", mergeBackClaudeJson(sharedFile, acct, baseLock) !== undefined && readJsonObject(sharedFile)!.theme === "blue");

  // Links: a junction-style target spelling is the same link.
  const sharedDir = path.join(root, "claude");
  const accountDir = path.join(root, "acctdir");
  fs.mkdirSync(path.join(sharedDir, "projects"), { recursive: true });
  linkSharedEntries(sharedDir, accountDir);
  fs.unlinkSync(path.join(accountDir, "projects"));
  fs.symlinkSync(path.join(sharedDir, "projects") + path.sep, path.join(accountDir, "projects"));
  check("a link written with a trailing separator is not re-created", linkSharedEntries(sharedDir, accountDir).linked === 0);

  // Cleanup of leftovers.
  const dirty = path.join(root, "dirty");
  fs.mkdirSync(dirty);
  const make = (name: string, ageMs: number) => {
    const f = path.join(dirty, name);
    fs.writeFileSync(f, "x");
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(f, t, t);
  };
  make(".credentials.json.tmp-1-2", 2 * 3_600_000);
  make(".credentials.json.tmp-3-4", 60_000);
  make(".credentials.json.reauth-backup-20260101", 8 * 86_400_000);
  make(".credentials.json.reauth-backup-20261128", 3_600_000);
  make(".credentials.json", 99 * 86_400_000);
  const removed = cleanAccountDir(dirty);
  check(
    "old temp files and moved-aside logins are removed; fresh ones and the login stay",
    removed.length === 2 && fs.existsSync(path.join(dirty, ".credentials.json")) && fs.existsSync(path.join(dirty, ".credentials.json.tmp-3-4"))
  );
  fs.rmSync(root, { recursive: true, force: true });
}

async function lockTests(): Promise<void> {
  section("Claude Code locks");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cvam-lock-"));
  const dir = path.join(root, "cfg");
  fs.mkdirSync(dir);
  const ok = await withClaudeConfigLocks([dir], 500, async () => 1);
  check("an uncontended action runs and is not compromised", ok.acquired && ok.value === 1 && !ok.compromised);

  const taken = await withClaudeConfigLocks([dir], 500, async () => {
    // Someone removes our lock and takes it (the machine slept past the stale time).
    const lock = claudeLockPaths(dir)[0];
    fs.rmSync(lock, { recursive: true, force: true });
    fs.mkdirSync(lock);
    return "done";
  });
  check("a lock taken over meanwhile is reported", taken.acquired && taken.compromised === true);
  for (const lock of claudeLockPaths(dir)) fs.rmSync(lock, { recursive: true, force: true });

  // Two contenders for one stale lock: exactly one wins.
  const lock = claudeLockPaths(dir)[0];
  fs.mkdirSync(lock);
  const stale = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, stale, stale);
  let running = 0;
  let peak = 0;
  const contender = () =>
    withClaudeConfigLocks([dir], 3000, async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 80));
      running--;
    });
  const results = await Promise.all([contender(), contender()]);
  check("two contenders for a stale lock never hold it together", peak === 1 && results.every((r) => r.acquired));

  const storage = await withClaudeStorageLock(dir, 500, async () => {
    await new Promise((r) => setTimeout(r, 2300)); // longer than a heartbeat
    return "slow";
  });
  check("the storage lock is kept alive while its action runs", storage.acquired && storage.value === "slow" && !storage.compromised);
  fs.rmSync(root, { recursive: true, force: true });
}

async function windowAccountTests(): Promise<void> {
  section("WindowAccount: assignment, hand-over, busy accounts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cvam-window-"));
  const sharedDir = path.join(root, "claude-shared");
  fs.mkdirSync(path.join(sharedDir, "projects"), { recursive: true });
  const savedEnv = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = sharedDir; // what plain Claude Code sessions use
  forgetStartupConfigDirEnv();
  const stub = vscode as unknown as {
    workspace: { workspaceFolders: unknown; workspaceFile: unknown };
    configValues: Record<string, unknown>;
    extensions: { getExtension: (id: string) => unknown };
    window: { showWarningMessage: (...a: unknown[]) => Promise<unknown> };
  };
  const warnings: string[] = [];
  stub.window.showWarningMessage = async (m: unknown) => {
    warnings.push(String(m));
    return undefined;
  };

  const profiles = new Map([
    [ID_A, { id: ID_A, label: "A", addedAt: 1, order: 0 }],
    [ID_B, { id: ID_B, label: "B", addedAt: 1, order: 1 }],
  ]);
  const shared = { globalState: memento(), secrets: new Map<string, string>(), root };
  const homeDir = (id: string) => path.join(root, "storage", "account-configs", id);
  const make = () => {
    const context = windowOf(shared);
    const credentials = new CredentialsManager({ keychain: null });
    const w = new WindowAccount(context, credentials, (id) => profiles.get(id) as never, homeDir);
    return { context, credentials, w };
  };
  const writePending = (record: object, name = "r1") => {
    const dir = path.join(root, "storage", "pending-windows");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(record));
  };
  const eligibleAt = () => Date.now() - process.uptime() * 1000 - 1000; // before this host started
  const writeRecord = (record: { workspace: string } & object) => fs.writeFileSync(hintPath(path.join(root, "storage"), record.workspace), JSON.stringify(record));
  const reset = () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = sharedDir;
    stub.workspace.workspaceFolders = undefined;
    stub.workspace.workspaceFile = undefined;
    fs.rmSync(path.join(root, "storage", "pending-windows"), { recursive: true, force: true });
    fs.rmSync(path.join(root, "storage", "window-accounts"), { recursive: true, force: true });
  };

  // 1. nothing assigned
  let t = make();
  t.w.start();
  check("an unassigned window keeps the shared login", t.w.id === undefined && process.env.CLAUDE_CONFIG_DIR === sharedDir && !t.context.environmentVariableCollection.vars.has("CLAUDE_CONFIG_DIR"));

  // 2. assigned through the workspace
  stub.workspace.workspaceFolders = [{}];
  t = make();
  await t.w.assign(ID_A);
  check("assigning in a window with a folder is remembered per workspace", t.context.workspaceState.get("claudeVscodeAccountManager.windowAccountId") === ID_A);
  t.w.start();
  check("start applies it to this process, the terminals and the credentials", t.w.id === ID_A && process.env.CLAUDE_CONFIG_DIR === homeDir(ID_A) && t.context.environmentVariableCollection.vars.get("CLAUDE_CONFIG_DIR") === homeDir(ID_A) && t.credentials.getConfigDir() === homeDir(ID_A));
  check("the account's folder links the shared entries", fs.lstatSync(path.join(homeDir(ID_A), "projects")).isSymbolicLink());
  check("undo remembers where the window came from", t.w.previousId === "");

  // 2b. reopening a folder: restored by default, shared login when the setting is off (reloads keep it)
  const exitMarker = path.join(root, "workspace-storage", "window-exit");
  const reopen = (opts: { reload: boolean }) => {
    const prev = t.context.workspaceState;
    fs.rmSync(exitMarker, { force: true });
    if (opts.reload) {
      t.w.dispose(); // the old host leaves its exit marker
    } else {
      fs.mkdirSync(path.dirname(exitMarker), { recursive: true });
      fs.writeFileSync(exitMarker, "0");
      const old = new Date(Date.now() - 60 * 60_000);
      fs.utimesSync(exitMarker, old, old); // closed an hour ago
    }
    t = make();
    void t.context.workspaceState.update("claudeVscodeAccountManager.windowAccountId", prev.get("claudeVscodeAccountManager.windowAccountId"));
    t.w.start();
  };
  reset();
  stub.workspace.workspaceFolders = [{}];
  reopen({ reload: false });
  check("a reopened folder uses its last account by default", t.w.id === ID_A && process.env.CLAUDE_CONFIG_DIR === homeDir(ID_A));
  stub.configValues.restoreAccountOnReopen = false;
  reset();
  stub.workspace.workspaceFolders = [{}];
  reopen({ reload: false });
  check("with the setting off, a reopened folder starts on the shared login", t.w.id === undefined && process.env.CLAUDE_CONFIG_DIR === sharedDir);
  check("the folder's account is kept for later", t.context.workspaceState.get("claudeVscodeAccountManager.windowAccountId") === ID_A);
  reset();
  stub.workspace.workspaceFolders = [{}];
  t.w.dispose();
  t = make();
  void t.context.workspaceState.update("claudeVscodeAccountManager.windowAccountId", ID_A);
  t.w.start();
  check("with the setting off, a reload keeps the window's account", t.w.id === ID_A && process.env.CLAUDE_CONFIG_DIR === homeDir(ID_A));
  check("the exit marker is used once", !fs.existsSync(exitMarker));
  delete stub.configValues.restoreAccountOnReopen;

  // 2c. the hint earlyAccount.ts reads follows the assignment
  reset();
  stub.workspace.workspaceFolders = [{ uri: "file:///hinted" }];
  const hint = () => readWindowHint(path.join(root, "storage"), "file:///hinted");
  t = make();
  await t.context.workspaceState.update("claudeVscodeAccountManager.windowAccountId", ID_A);
  t.w.start();
  check("an account assigned before 2.2.2 gets a hint at the next start", hint()?.id === ID_A);
  await t.w.assign(ID_B);
  check("a switch updates the hint", hint()?.id === ID_B);
  t.w.dispose();
  check("closing the window stamps the hint", Date.now() - (hint()?.exitedAt ?? 0) < 60_000);
  await t.w.assign(undefined);
  check("the shared login removes the hint", hint() === undefined);

  // 2c2. the folder's file is the truth; other windows can change it
  const storage = path.join(root, "storage");
  const stored = () => t.context.workspaceState.get("claudeVscodeAccountManager.windowAccountId");
  check("the shared login is recorded as such", readAssignment(storage, "file:///hinted") === null);
  writeRecord({ version: 1, workspace: "file:///hinted", id: ID_B });
  t = make();
  await t.context.workspaceState.update("claudeVscodeAccountManager.windowAccountId", ID_A);
  t.w.start();
  check("a version 1 file gives way to the window's own memory", t.w.id === ID_A && readAssignment(storage, "file:///hinted") === ID_A);
  const moves: Array<string | undefined> = [];
  t.w.watchAssignment((id) => moves.push(id));
  await t.w.assign(ID_A);
  assignFolder(storage, "file:///hinted", ID_B);
  for (let i = 0; i < 200 && moves.length === 0; i++) await new Promise((r) => setImmediate(() => fs.stat(storage, r)));
  check("an open window notices another window's change, not its own", moves.length === 1 && moves[0] === ID_B);
  t.w.dispose();
  check("closing the window keeps the other window's change", readAssignment(storage, "file:///hinted") === ID_B);
  t = make();
  await t.context.workspaceState.update("claudeVscodeAccountManager.windowAccountId", ID_A);
  t.w.start();
  check("the next start uses it", t.w.id === ID_B && stored() === ID_B);
  assignFolder(storage, "file:///hinted", null);
  t = make();
  await t.context.workspaceState.update("claudeVscodeAccountManager.windowAccountId", ID_A);
  t.w.start();
  check("so does a move to the shared login", t.w.id === undefined && stored() === undefined);
  writeWindowHint(storage, "file:///hinted\nfile:///second", { id: ID_A });
  writeWindowHint(storage, "file:///elsewhere", { id: ID_A });
  assignFolder(storage, "file:///second", ID_B);
  check("a workspace with several folders follows its folder", readAssignment(storage, "file:///hinted\nfile:///second") === ID_B);
  check("other folders keep their account", readAssignment(storage, "file:///elsewhere") === ID_A && readAssignment(storage, "file:///hinted") === null);
  check("a folder without a record gets one", readAssignment(storage, "file:///second") === ID_B);

  // 2d. the variable was set early, but the account does not apply
  reset();
  stub.workspace.workspaceFolders = [{}];
  process.env.CLAUDE_CONFIG_DIR = homeDir(ID_C);
  t = make();
  t.w.start();
  check("a wrong early account is undone", process.env.CLAUDE_CONFIG_DIR === sharedDir);

  // 3. removed account
  reset();
  stub.workspace.workspaceFolders = [{}];
  t = make();
  await t.context.workspaceState.update("claudeVscodeAccountManager.windowAccountId", ID_C);
  t.w.start();
  check("an account that no longer exists is ignored", t.w.id === undefined && process.env.CLAUDE_CONFIG_DIR === sharedDir);

  // 4. several windows may use the same account
  reset();
  stub.workspace.workspaceFolders = [{}];
  warnings.length = 0;
  t = make();
  await t.context.workspaceState.update("claudeVscodeAccountManager.windowAccountId", ID_A);
  t.w.start();
  check("a window uses an account even when another window has it", t.w.id === ID_A && process.env.CLAUDE_CONFIG_DIR === homeDir(ID_A) && !warnings.some((m) => m.includes("in use in another")));

  // 4b. Claude Code already active at our activation: it reads the variable per session, so no reload nag
  reset();
  stub.workspace.workspaceFolders = [{}];
  warnings.length = 0;
  stub.extensions.getExtension = () => ({ isActive: true });
  t = make();
  await t.context.workspaceState.update("claudeVscodeAccountManager.windowAccountId", ID_A);
  t.w.start();
  check("an already active Claude Code gets the account without a reload warning", t.w.id === ID_A && !warnings.some((m) => m.includes("Reload the window")));
  stub.extensions.getExtension = () => undefined;

  // 5. hand-over to an empty window
  reset();
  writePending({ id: ID_B, at: eligibleAt(), ttlMs: 600_000, scope: "folderless" });
  t = make();
  t.w.start();
  check("an empty window claims the account handed to it", t.w.id === ID_B && process.env.CLAUDE_CONFIG_DIR === homeDir(ID_B));
  check("the claim is consumed", !fs.existsSync(path.join(root, "storage", "pending-windows", "r1.json")));

  // 6. several windows opened at once each get their own account
  reset();
  writePending({ id: ID_A, at: eligibleAt(), ttlMs: 600_000, scope: "folderless" }, "r1");
  writePending({ id: ID_B, at: eligibleAt() + 5, ttlMs: 600_000, scope: "folderless" }, "r2");
  const w1 = make();
  const w2 = make();
  w1.w.start();
  w2.w.start();
  check("two windows opened together do not share a promise", new Set([w1.w.id, w2.w.id]).size === 2 && w1.w.id !== undefined && w2.w.id !== undefined);

  // 7. folder windows do not take a folderless promise; windows that were there before do not either
  reset();
  stub.workspace.workspaceFolders = [{}];
  writePending({ id: ID_A, at: eligibleAt(), ttlMs: 600_000, scope: "folderless" });
  t = make();
  t.w.start();
  check("a window with a folder does not take an empty window's account", t.w.id === undefined);
  reset();
  writePending({ id: ID_A, at: Date.now() + 5000, ttlMs: 600_000, scope: "folderless" });
  t = make();
  t.w.start();
  check("a window that started before the promise was made does not take it", t.w.id === undefined);
  reset();
  writePending({ id: ID_A, at: Date.now() - 3_600_000, ttlMs: 60_000, scope: "folderless" });
  t = make();
  t.w.start();
  check("an expired promise is dropped", t.w.id === undefined && !fs.existsSync(path.join(root, "storage", "pending-windows", "r1.json")));

  // 8. an empty window that opens a folder keeps its account
  reset();
  writePending({ id: ID_B, at: eligibleAt(), ttlMs: 600_000, scope: "folderless" });
  t = make();
  t.w.start(); // empty window, claimed B
  t.w.dispose(); // the host stops because a folder is being opened
  process.env.CLAUDE_CONFIG_DIR = sharedDir; // a new host starts clean
  stub.workspace.workspaceFolders = [{}]; // the pending record written above must survive
  const reopened = make();
  const later = Date.now();
  // the new host starts after the old one wrote its continuation record
  (reopened.w as unknown as { hostStartedAt: number }).hostStartedAt = later + 10;
  reopened.w.start();
  check("opening a folder in an assigned empty window carries the account over", reopened.w.id === ID_B);
  check("and remembers it for later reloads", reopened.context.workspaceState.get("claudeVscodeAccountManager.windowAccountId") === ID_B);

  // 9. a promise to go back to the shared login
  reset();
  stub.workspace.workspaceFolders = [{}];
  t = make();
  await t.w.assign(ID_A);
  await t.w.assign(undefined);
  check("assigning undefined clears the window's account", t.context.workspaceState.get("claudeVscodeAccountManager.windowAccountId") === undefined && t.w.previousId === "");

  if (savedEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedEnv;
  forgetStartupConfigDirEnv();
  fs.rmSync(root, { recursive: true, force: true });
}

async function syncTests(): Promise<void> {
  section("credential sync: foreign logins, propagation");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cvam-sync-"));
  const sharedDir = path.join(root, "shared");
  fs.mkdirSync(sharedDir, { recursive: true });
  const savedEnv = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = sharedDir;
  forgetStartupConfigDirEnv();
  process.env.TEST_CRED_PATH = path.join(sharedDir, ".credentials.json");

  const identities: Record<string, { accountUuid: string; email: string }> = {
    "a2-access": { accountUuid: "acct-a", email: "a@x" },
    "b9-access": { accountUuid: "acct-b", email: "b@x" },
  };
  const globalState = memento();
  const secrets = new Map<string, string>();
  const context = windowOf({ globalState, secrets, root });
  const store = new AccountStore(context);
  const manager = new CredentialsManager({ keychain: null });
  const homeDir = (id: string) => path.join(root, "homes", id);
  const sync = new CredentialSync(store, manager, new TokenRefresher(), homeDir, async (c) => identities[c.accessToken]);

  const a = await store.addFromCreds("A", creds("a1"), { id: ID_A, identity: { accountUuid: "acct-a", email: "a@x" }, activate: false });
  await store.addFromCreds("B", creds("b1"), { id: ID_B, identity: { accountUuid: "acct-b", email: "b@x" }, activate: false });

  // Another account's login lands in A's folder (a browser login as the wrong account).
  await manager.writeCreds(creds("b9"), homeDir(ID_A));
  await sync.prepareHomeDir(ID_A);
  check("a foreign login in an account's folder is not imported into its profile", (await store.getCreds(ID_A))?.accessToken === "a1-access");
  check("and the folder gets the account's own login back", (await manager.readCurrent(homeDir(ID_A)))?.accessToken === "a1-access");

  // The same account in two dirs: the newer rotation reaches the stale copy.
  await manager.writeCreds(creds("a1"), sharedDir); // shared copy, same account
  await manager.writeCreds(creds("a2", 7_200_000), homeDir(ID_A)); // Claude Code rotated it in the window's dir
  check("the shared login belongs to account A", (await sync.sharedLoginOwner()) === ID_A);
  const failed = await sync.propagate(ID_A);
  check("a rotation in one dir is written to the other copies of the account", failed.length === 0 && (await manager.readCurrent(sharedDir))?.accessToken === "a2-access");
  check("and the vault has it", (await store.getCreds(a.id))?.accessToken === "a2-access");

  if (savedEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedEnv;
  forgetStartupConfigDirEnv();
  delete process.env.TEST_CRED_PATH;
  fs.rmSync(root, { recursive: true, force: true });
}

async function main(): Promise<void> {
  await storeTests();
  sharedConfigTests();
  await lockTests();
  await windowAccountTests();
  await syncTests();
  finish();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
