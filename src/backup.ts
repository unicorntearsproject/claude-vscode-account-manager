import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  configure,
  TextReader,
  TextWriter,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
} from "@zip.js/zip.js";
import { AccountProfile, OAuthCreds } from "./types";

/**
 * Password-protected backups of the account list. The archive is a standard ZIP
 * with a single AES-256 encrypted entry (`accounts.json`) holding the profile
 * metadata and each profile's OAuth tokens, so it can also be opened with 7-Zip
 * or similar tools given the password.
 */

const FORMAT = "claude-vscode-account-manager-backup";
/** What backups made by the extension this one was started from are called; still restorable. */
const LEGACY_FORMAT = "tursoft-claude-switcher-backup";
const FORMAT_VERSION = 1;
const ENTRY_NAME = "accounts.json";
/**
 * The ZIP format's AES key derivation (WinZip AE-2, PBKDF2-HMAC-SHA1 with 1000 iterations) is
 * fixed by the format and @zip.js/zip.js has no option to raise it, so the password is the
 * only real protection: require a long one.
 */
export const MIN_BACKUP_PASSWORD_LENGTH = 12;

// The extension host has no Web Workers; run compression inline.
configure({ useWebWorkers: false });

export interface BackupEntry {
  profile: AccountProfile;
  creds: OAuthCreds | null;
}

/** Preferences carried in a backup besides the accounts. */
export interface BackupSettings {
  /** Panel choices: sort order and filters. */
  view?: Record<string, unknown>;
  /** User-level `claudeVscodeAccountManager.*` settings, keyed without the prefix. */
  config?: Record<string, unknown>;
}

export interface BackupContents {
  accounts: BackupEntry[];
  settings?: BackupSettings;
}

interface BackupFile {
  format: string;
  version: number;
  createdAt: string;
  extensionVersion?: string;
  accounts: BackupEntry[];
  settings?: BackupSettings;
}

export class BackupError extends Error {}

export async function createBackupZip(
  entries: BackupEntry[],
  password: string,
  extensionVersion?: string,
  settings?: BackupSettings
): Promise<Uint8Array> {
  if (password.length < MIN_BACKUP_PASSWORD_LENGTH) {
    throw new BackupError(`Use a password of at least ${MIN_BACKUP_PASSWORD_LENGTH} characters.`);
  }
  const file: BackupFile = {
    format: FORMAT,
    version: FORMAT_VERSION,
    createdAt: new Date().toISOString(),
    extensionVersion,
    // Usage snapshots are stale by the time a backup is restored; leave them out.
    accounts: entries.map(({ profile, creds }) => {
      const { lastUsage: _lastUsage, ...rest } = profile;
      return { profile: rest as AccountProfile, creds };
    }),
    settings,
  };
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    password,
    encryptionStrength: 3, // AES-256
  });
  await writer.add(ENTRY_NAME, new TextReader(JSON.stringify(file, null, 2)));
  return writer.close();
}

export async function readBackupZip(data: Uint8Array, password: string): Promise<BackupContents> {
  let text: string;
  const reader = new ZipReader(new Uint8ArrayReader(data));
  try {
    let entries;
    try {
      entries = await reader.getEntries();
    } catch {
      throw new BackupError("The file is not a valid ZIP archive.");
    }
    const entry = entries.find((e) => e.filename === ENTRY_NAME);
    if (!entry || entry.directory) {
      throw new BackupError(`The archive does not contain ${ENTRY_NAME}; it is not an account backup.`);
    }
    try {
      text = await entry.getData(new TextWriter(), { password });
    } catch (e) {
      const message = (e as Error).message ?? "";
      throw new BackupError(
        /password/i.test(message) ? "Wrong password." : `Could not decrypt the backup: ${message}`
      );
    }
  } finally {
    await reader.close();
  }

  let parsed: Partial<BackupFile>;
  try {
    parsed = JSON.parse(text) as Partial<BackupFile>;
  } catch {
    throw new BackupError("The backup content is corrupted.");
  }
  if ((parsed.format !== FORMAT && parsed.format !== LEGACY_FORMAT) || !Array.isArray(parsed.accounts)) {
    throw new BackupError("The file is not a Claude VSCode Account Manager backup.");
  }
  if (typeof parsed.version !== "number" || parsed.version > FORMAT_VERSION) {
    throw new BackupError("The backup was made by a newer version of the extension; update it first.");
  }
  const accounts: BackupEntry[] = [];
  for (const raw of parsed.accounts) {
    const entry = sanitizeEntry(raw);
    if (entry) {
      accounts.push(entry);
    }
  }
  const settings = isRecord(parsed.settings)
    ? {
        view: isRecord(parsed.settings.view) ? parsed.settings.view : undefined,
        config: isRecord(parsed.settings.config) ? parsed.settings.config : undefined,
      }
    : undefined;
  return { accounts, settings };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/** True for a credentials object with string tokens and a numeric expiry. */
export function hasCredsShape(creds: unknown): creds is OAuthCreds {
  if (!isRecord(creds)) {
    return false;
  }
  return (
    typeof creds.accessToken === "string" &&
    typeof creds.refreshToken === "string" &&
    typeof creds.expiresAt === "number" &&
    Number.isFinite(creds.expiresAt) &&
    (creds.scopes === undefined || (Array.isArray(creds.scopes) && creds.scopes.every((x) => typeof x === "string")))
  );
}

/**
 * Checks the shape of one restored account; the file is untrusted. A profile id becomes a
 * directory name, so anything but a UUID is replaced by a fresh one (a crafted id such as
 * "../../.claude" never reaches a path). Credentials of the wrong shape are dropped (the
 * account then needs reauthorization); an entry without a usable profile is skipped.
 */
export function sanitizeEntry(raw: unknown): BackupEntry | undefined {
  if (!isRecord(raw) || !isRecord(raw.profile)) {
    return undefined;
  }
  const p = raw.profile;
  if (typeof p.id !== "string" || typeof p.label !== "string") {
    return undefined;
  }
  const profile = { ...p, id: isUuid(p.id) ? p.id : crypto.randomUUID() } as unknown as AccountProfile;
  const creds = raw.creds === null || raw.creds === undefined ? null : hasCredsShape(raw.creds) ? raw.creds : null;
  return { profile, creds };
}

/**
 * Writes backup bytes to a local file that only the owner can read (0600): the tmp file is
 * created with that mode, then renamed over the target, so an existing file's wider mode
 * is not kept either.
 */
export function writeBackupFile(filePath: string, data: Uint8Array): void {
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // Windows and some filesystems ignore modes.
    }
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw e;
  }
}
