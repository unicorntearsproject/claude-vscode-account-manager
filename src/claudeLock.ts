import * as fs from "fs";
import * as path from "path";

export interface LockResult<T> {
  acquired: boolean;
  value?: T;
  /**
   * A lock was removed or taken over while the action ran (the machine slept past the
   * stale time, say), so Claude Code may have refreshed the same login meanwhile.
   */
  compromised?: boolean;
}

/**
 * Claude Code serializes OAuth refreshes with `proper-lockfile` locks on its config
 * directory: `<configDir>/.oauth_refresh.lock` plus the legacy `<configDir>.lock`.
 * A lock is a directory created atomically with mkdir; its holder touches the mtime
 * every few seconds and a lock older than 60s is considered stale.
 *
 * Taking the very same locks makes the extension one more well-behaved Claude Code
 * process: Claude Code re-reads the credentials after acquiring the lock and adopts
 * a generation the extension wrote, instead of spending an already rotated
 * single-use refresh token.
 */
const STALE_MS = 60_000;
const HEARTBEAT_MS = 2_000;
const RETRY_MIN_MS = 150;
const RETRY_JITTER_MS = 250;

export function claudeLockPaths(configDir: string): string[] {
  let real = configDir;
  try {
    real = fs.realpathSync(configDir);
  } catch {
    /* proper-lockfile falls back to the given path as well */
  }
  return [path.join(configDir, ".oauth_refresh.lock"), `${real}.lock`];
}

/**
 * Runs `action` while holding Claude Code's refresh locks for every given config
 * directory. Never hold this across a Claude Code process run in the same directory:
 * Claude Code gives up after a few retries and reports the login as busy.
 */
export async function withClaudeConfigLocks<T>(
  configDirs: string[],
  timeoutMs: number,
  action: () => Promise<T>
): Promise<LockResult<T>> {
  const dirs = uniqueDirs(configDirs);
  const deadline = Date.now() + timeoutMs;
  const held: string[] = [];

  const releaseAll = () => {
    while (held.length > 0) {
      const lock = held.pop()!;
      try {
        fs.rmSync(lock, { recursive: true, force: true });
      } catch {
        /* a stale-lock takeover may already have removed it */
      }
    }
  };

  while (true) {
    let busy = false;
    for (const dir of dirs) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {
        /* acquiring below reports the real failure */
      }
      for (const lock of claudeLockPaths(dir)) {
        if (tryAcquire(lock)) {
          held.push(lock);
        } else {
          busy = true;
          break;
        }
      }
      if (busy) {
        break;
      }
    }

    if (!busy) {
      break;
    }
    // Like Claude Code, never wait while holding a partial set: that could deadlock
    // with a process acquiring the same locks in a different order.
    releaseAll();
    if (Date.now() >= deadline) {
      return { acquired: false };
    }
    await sleep(RETRY_MIN_MS + Math.random() * RETRY_JITTER_MS);
  }

  const keeper = keepLocks(held);
  try {
    const value = await action();
    return { acquired: true, value, compromised: keeper.compromised() };
  } finally {
    keeper.stop();
    releaseAll();
  }
}

/** Refreshes the locks' mtime and notices when one is no longer ours. */
function keepLocks(locks: string[]): { stop(): void; compromised(): boolean } {
  const identities = new Map<string, number>();
  for (const lock of locks) {
    try {
      identities.set(lock, fs.statSync(lock).ino);
    } catch {
      /* checked below */
    }
  }
  let lost = false;
  const check = () => {
    for (const lock of locks) {
      try {
        if (fs.statSync(lock).ino !== identities.get(lock)) {
          lost = true; // removed and taken again by someone else
        }
      } catch {
        lost = true;
      }
    }
  };
  const timer = setInterval(() => {
    const now = new Date();
    for (const lock of locks) {
      try {
        fs.utimesSync(lock, now, now);
      } catch {
        /* reported by check() */
      }
    }
    check();
  }, HEARTBEAT_MS);
  return {
    stop: () => clearInterval(timer),
    compromised: () => {
      check();
      return lost;
    },
  };
}

function tryAcquire(lock: string, staleMs = STALE_MS): boolean {
  try {
    fs.mkdirSync(lock);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
      throw e;
    }
  }

  try {
    const stat = fs.statSync(lock);
    if (Date.now() - stat.mtimeMs > staleMs) {
      // Move it aside first: of several contenders only one rename succeeds, so only
      // one of them goes on to create the lock (remove-then-create let two win).
      const aside = `${lock}.stale-${process.pid}-${Date.now()}`;
      fs.renameSync(lock, aside);
      fs.rmSync(aside, { recursive: true, force: true });
      fs.mkdirSync(lock);
      return true;
    }
  } catch {
    /* lost the race for a stale lock, or it vanished: retry later */
  }
  return false;
}

/**
 * Claude Code serializes every read-modify-write of its secure storage (the keychain
 * item on macOS, `.credentials.json` elsewhere) with a `proper-lockfile` lock on
 * `<configDir>/.storage-write`, which turns stale after 15s. Holding it while
 * rewriting the login keeps Claude Code's own updates (such as MCP server tokens
 * stored next to the login) from being overwritten.
 */
const STORAGE_STALE_MS = 15_000;

export function claudeStorageLockPath(configDir: string): string {
  return path.join(configDir, ".storage-write.lock");
}

export async function withClaudeStorageLock<T>(
  configDir: string,
  timeoutMs: number,
  action: () => Promise<T>
): Promise<LockResult<T>> {
  const lock = claudeStorageLockPath(configDir);
  const deadline = Date.now() + timeoutMs;
  try {
    fs.mkdirSync(configDir, { recursive: true });
  } catch {
    /* acquiring below reports the real failure */
  }
  while (!tryAcquire(lock, STORAGE_STALE_MS)) {
    if (Date.now() >= deadline) {
      return { acquired: false };
    }
    await sleep(RETRY_MIN_MS + Math.random() * RETRY_JITTER_MS);
  }
  const keeper = keepLocks([lock]);
  try {
    const value = await action();
    return { acquired: true, value, compromised: keeper.compromised() };
  } finally {
    keeper.stop();
    try {
      fs.rmSync(lock, { recursive: true, force: true });
    } catch {
      /* a stale-lock takeover may already have removed it */
    }
  }
}

function uniqueDirs(dirs: string[]): string[] {
  const seen = new Map<string, string>();
  for (const dir of dirs) {
    const resolved = path.resolve(dir);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.set(key, resolved);
    }
  }
  return [...seen.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, dir]) => dir);
}

export function sameDir(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
