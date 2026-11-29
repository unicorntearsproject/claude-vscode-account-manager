import * as fs from "fs";
import * as path from "path";

/**
 * What an account's config dir shares with the shared Claude Code config dir.
 *
 * A window assigned to an account runs Claude Code with `CLAUDE_CONFIG_DIR` set to that
 * account's dir. To make that window behave like every other one, the dir must hold
 * the same history, settings, skills, plugins and so on, and differ only in the login:
 *
 *  - every top-level entry of the shared dir is a symlink in the account dir, except the
 *    login (`.credentials.json`), the refresh locks and `.claude.json`;
 *  - `.claude.json` (settings, trusted folders, MCP servers, the cached `oauthAccount`)
 *    is a per-account copy of the shared file, with the account's own `oauthAccount`.
 *    It is copied when the window starts and merged back into the shared file when the
 *    window closes, loses focus, or on a timer (see `mergeBackClaudeJson`).
 */

/** Top-level names that stay per account and are never linked. */
export function isAccountOnlyEntry(name: string): boolean {
  return (
    name === ".claude.json" ||
    name.startsWith(".claude.json.") ||
    name.startsWith(".credentials.json") ||
    name.endsWith(".lock") ||
    name.includes(".tmp-")
  );
}

export interface LinkResult {
  linked: number;
  /** Entries the account dir already holds as real files or folders; they stay unshared. */
  kept: string[];
  /** Entries that could not be linked (for example, no symlink permission on Windows). */
  failed: string[];
}

/** Links every shareable top-level entry of `sharedDir` into `accountDir`. Synchronous. */
export function linkSharedEntries(sharedDir: string, accountDir: string): LinkResult {
  const result: LinkResult = { linked: 0, kept: [], failed: [] };
  fs.mkdirSync(accountDir, { recursive: true });
  let names: string[];
  try {
    names = fs.readdirSync(sharedDir);
  } catch {
    return result; // no shared dir yet: nothing to share
  }
  for (const name of names) {
    if (isAccountOnlyEntry(name)) {
      continue;
    }
    const source = path.join(sharedDir, name);
    const target = path.join(accountDir, name);
    let existing: fs.Stats | undefined;
    try {
      existing = fs.lstatSync(target);
    } catch {
      existing = undefined;
    }
    if (existing) {
      if (!existing.isSymbolicLink()) {
        result.kept.push(name);
        continue;
      }
      let current = "";
      try {
        current = fs.readlinkSync(target);
      } catch {
        /* replaced below */
      }
      if (current === source) {
        continue;
      }
      try {
        fs.unlinkSync(target); // a link to somewhere else: ours to repair
      } catch {
        result.failed.push(name);
        continue;
      }
    }
    try {
      const isDir = fs.statSync(source).isDirectory();
      fs.symlinkSync(source, target, isDir && process.platform === "win32" ? "junction" : undefined);
      result.linked++;
    } catch {
      result.failed.push(name);
    }
  }
  // Links whose shared entry is gone would dangle: drop them.
  for (const name of safeReaddir(accountDir)) {
    const target = path.join(accountDir, name);
    try {
      if (fs.lstatSync(target).isSymbolicLink() && !fs.existsSync(target)) {
        fs.unlinkSync(target);
      }
    } catch {
      /* best effort */
    }
  }
  return result;
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Applies to `theirs` only what `mine` changed since `base`. Objects are merged
 * key by key down to `depth` levels (top level, `projects`, one project, its fields);
 * deeper values are replaced whole. A key `mine` removed is removed.
 */
export function threeWayMerge(base: Json, mine: Json, theirs: Json, depth = 3): Json {
  const result: Json = { ...theirs };
  const keys = new Set([...Object.keys(base), ...Object.keys(mine)]);
  for (const key of keys) {
    const m = mine[key];
    const b = base[key];
    if (deepEqual(m, b)) {
      continue; // not touched by this window: keep what is in the shared file
    }
    if (m === undefined) {
      delete result[key];
    } else if (depth > 0 && isObject(m) && isObject(result[key])) {
      result[key] = threeWayMerge(isObject(b) ? b : {}, m, result[key] as Json, depth - 1);
    } else {
      result[key] = m;
    }
  }
  return result;
}

/** Parses a JSON object file; undefined when missing or not an object. */
export function readJsonObject(file: string): Json | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeJsonAtomic(file: string, value: Json): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Writes the account's `.claude.json` from the shared one, keeping the account's own
 * `oauthAccount` (given, or none so Claude Code looks it up). Returns what was written,
 * the base for later merges. Leaves a shared file that cannot be parsed alone: then the
 * account's own file stays, or an empty one is made.
 */
export function seedClaudeJson(sharedFile: string, accountFile: string, oauthAccount: unknown): Json {
  const shared = readJsonObject(sharedFile);
  const own = readJsonObject(accountFile);
  const seed: Json = { ...(shared ?? own ?? {}) };
  delete seed.oauthAccount;
  if (isObject(oauthAccount)) {
    seed.oauthAccount = oauthAccount;
  }
  writeJsonAtomic(accountFile, seed);
  return seed;
}

/**
 * Merges what this window changed in its account's `.claude.json` into the shared
 * file, leaving the shared `oauthAccount` and everything other windows changed alone.
 * Returns the new base: the account file as merged, so the next merge only carries
 * changes made after this one. `undefined` means nothing could be merged (a file
 * missing or unreadable) and the old base should be kept.
 */
export function mergeBackClaudeJson(sharedFile: string, accountFile: string, base: Json): Json | undefined {
  const mine = readJsonObject(accountFile);
  if (!mine) {
    return undefined;
  }
  const theirs = readJsonObject(sharedFile);
  if (!theirs && fs.existsSync(sharedFile)) {
    return undefined; // being rewritten right now: try again next time
  }
  const strip = (doc: Json): Json => {
    const { oauthAccount: _ignored, ...rest } = doc;
    return rest;
  };
  const target = theirs ?? {};
  const merged = threeWayMerge(strip(base), strip(mine), strip(target));
  if (isObject(target.oauthAccount)) {
    merged.oauthAccount = target.oauthAccount;
  }
  if (!deepEqual(merged, target)) {
    writeJsonAtomic(sharedFile, merged);
  }
  return mine;
}
