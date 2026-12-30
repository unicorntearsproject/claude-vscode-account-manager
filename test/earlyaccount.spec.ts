import * as esbuild from "esbuild";
import * as fs from "fs";
import Module from "module";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { forgetStartupConfigDirEnv, sharedConfigDir } from "../src/credentials";
import { applyEarlyAccount, guessStorageDir, STORAGE_FOLDER, takeEarlyClaim, workspaceKey } from "../src/earlyAccount";
import { writePending } from "../src/pendingWindows";
import { readWindowHint, writeWindowHint } from "../src/windowHints";
import { check, finish, section } from "./harness";

const ID = "11111111-1111-4111-8111-111111111111";
const GONE = "22222222-2222-4222-8222-222222222222";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "cvam-early-"));
const cachePath = path.join(root, "Code", "CachedData", "abc123");
const storage = path.join(root, "Code", "User", "globalStorage", STORAGE_FOLDER);
const accountDir = path.join(storage, "account-configs", ID);
fs.mkdirSync(accountDir, { recursive: true });
fs.writeFileSync(path.join(accountDir, ".claude.json"), "{}");
const saved = { dir: process.env.CLAUDE_CONFIG_DIR, cache: process.env.VSCODE_CODE_CACHE_PATH };
const stub = vscode as unknown as {
  workspace: { workspaceFolders: unknown; workspaceFile: unknown };
  configValues: Record<string, unknown>;
};

/** A fresh host on `folder` (undefined = empty window), without the variable set. */
const host = (folder: string | undefined) => {
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.VSCODE_CODE_CACHE_PATH = cachePath;
  forgetStartupConfigDirEnv();
  takeEarlyClaim();
  stub.workspace.workspaceFolders = folder ? [{ uri: folder }] : undefined;
};
const early = (folder: string | undefined) => {
  host(folder);
  applyEarlyAccount();
  return process.env.CLAUDE_CONFIG_DIR;
};

section("early account: before any activate");
check("the storage folder is this extension's ID", (() => {
  const p = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  return STORAGE_FOLDER === `${p.publisher}.${p.name}`;
})());
check("storage is derived from the code cache path", guessStorageDir({ VSCODE_CODE_CACHE_PATH: cachePath }) === storage);
check("an unknown cache layout is not guessed at",
  guessStorageDir({}) === undefined && guessStorageDir({ VSCODE_CODE_CACHE_PATH: "/x/other/abc" }) === undefined);

writeWindowHint(storage, "file:///a", { id: ID });
check("a folder's account is set at load", early("file:///a") === accountDir);
check("the shared login's folder is still known", sharedConfigDir() === path.join(os.homedir(), ".claude"));
check("another folder stays on the shared login", early("file:///b") === undefined);
writeWindowHint(storage, "file:///gone", { id: GONE });
check("a removed account is not set", early("file:///gone") === undefined);
writeWindowHint(storage, "file:///evil", { id: "../../x" });
check("an unsafe id is not set", early("file:///evil") === undefined);

stub.configValues.restoreAccountOnReopen = false;
writeWindowHint(storage, "file:///a", { id: ID, exitedAt: Date.now() - 3_600_000 });
check("restore off: a reopened folder stays on the shared login", early("file:///a") === undefined);
writeWindowHint(storage, "file:///a", { id: ID, exitedAt: Date.now() });
check("restore off: a reload keeps the account", early("file:///a") === accountDir);
delete stub.configValues.restoreAccountOnReopen;

const startedAt = Date.now() - process.uptime() * 1000;
writePending(storage, { id: ID, at: startedAt - 1000, ttlMs: 600_000, scope: "folderless" });
check("an empty window claims its promise at load", early(undefined) === accountDir);
check("the claim is passed on once", takeEarlyClaim()?.id === ID && takeEarlyClaim() === undefined);

writeWindowHint(storage, "file:///a", undefined);
check("back on the shared login, no account is set", readWindowHint(storage, "file:///a") === undefined);

section("early account: the bundled extension");
writeWindowHint(storage, "file:///a", { id: ID });
const bundle = path.join(root, "extension.cjs");
esbuild.buildSync({
  entryPoints: [path.join(__dirname, "..", "src", "extension.ts")],
  bundle: true, platform: "node", format: "cjs", external: ["vscode"], outfile: bundle, logLevel: "warning",
});
host("file:///a");
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = (request, ...rest) => (request === "vscode" ? vscode : load(request, ...rest));
Module.createRequire(bundle)(bundle);
loader._load = load;
check("loading the code sets the account, without activate", process.env.CLAUDE_CONFIG_DIR === accountDir);
check("the workspace key names the folder", workspaceKey() === "file:///a");

for (const [name, value] of [["CLAUDE_CONFIG_DIR", saved.dir], ["VSCODE_CODE_CACHE_PATH", saved.cache]] as const) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
fs.rmSync(root, { recursive: true, force: true });
finish();
