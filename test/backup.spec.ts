import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  BackupError,
  createBackupZip,
  MIN_BACKUP_PASSWORD_LENGTH,
  readBackupZip,
  sanitizeEntry,
  writeBackupFile,
} from "../src/backup";
import { check, finish, section } from "./harness";
import {
  configure,
  TextWriter,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  TextReader,
  ZipReader,
  ZipWriter,
} from "@zip.js/zip.js";

const UUID = "123e4567-e89b-42d3-a456-426614174000";
const creds = { accessToken: "a", refreshToken: "r", expiresAt: 123, scopes: ["x"] };
const PASSWORD = "a-long-enough-password";

async function zipOf(format: string, accounts: unknown[]): Promise<Uint8Array> {
  configure({ useWebWorkers: false });
  const w = new ZipWriter(new Uint8ArrayWriter(), { password: PASSWORD, encryptionStrength: 3 });
  await w.add("accounts.json", new TextReader(JSON.stringify({ format, version: 1, createdAt: "", accounts })));
  return w.close();
}

async function main() {
  section("password length");
  check("minimum is at least 12", MIN_BACKUP_PASSWORD_LENGTH >= 12);
  let refused = false;
  try {
    await createBackupZip([], "short");
  } catch (e) {
    refused = e instanceof BackupError;
  }
  check("a short password is refused when creating", refused);

  section("round trip and shape validation");
  const entry = { profile: { id: UUID, label: "A", addedAt: 1 } as never, creds };
  const zip = await createBackupZip([entry], PASSWORD, "2.0.0");
  const back = await readBackupZip(zip, PASSWORD);
  check("valid account restored unchanged", back.accounts.length === 1 && back.accounts[0].profile.id === UUID);
  check("credentials kept", back.accounts[0].creds?.refreshToken === "r");

  const evil = await readBackupZip(
    await zipOf("claude-vscode-account-manager-backup", [
      { profile: { id: "../../../../.claude", label: "evil" }, creds },
      { profile: { id: UUID, label: "badcreds" }, creds: { accessToken: 1, refreshToken: "r", expiresAt: "x" } },
      { profile: { label: "noid" }, creds },
      { creds },
      null,
    ]),
    PASSWORD
  );
  check("entries without a usable profile are skipped", evil.accounts.length === 2);
  check("a path-like id is replaced by a UUID", /^[0-9a-f-]{36}$/.test(evil.accounts[0].profile.id));
  check("the crafted id never survives", !JSON.stringify(evil).includes(".."));
  check("malformed credentials are dropped", evil.accounts[1].creds === null);
  check("sanitizeEntry rejects non-objects", sanitizeEntry("x") === undefined);

  section("legacy format");
  const legacy = await readBackupZip(await zipOf("tursoft-claude-switcher-backup", [entry]), PASSWORD);
  check("legacy format name still restores", legacy.accounts.length === 1);
  let wrongFormat = false;
  try {
    await readBackupZip(await zipOf("something-else", [entry]), PASSWORD);
  } catch (e) {
    wrongFormat = e instanceof BackupError;
  }
  check("unknown format is rejected", wrongFormat);

  section("an old backup made with a short password still restores");
  {
    configure({ useWebWorkers: false });
    const w = new ZipWriter(new Uint8ArrayWriter(), { password: "short", encryptionStrength: 3 });
    await w.add("accounts.json", new TextReader(JSON.stringify({ format: "claude-vscode-account-manager-backup", version: 1, createdAt: "", accounts: [entry] })));
    const old = await readBackupZip(await w.close(), "short");
    check("restore does not enforce the minimum", old.accounts.length === 1);
  }
  void ZipReader; void TextWriter; void Uint8ArrayReader;

  section("file mode");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-spec-"));
  const target = path.join(dir, "b.zip");
  fs.writeFileSync(target, "old", { mode: 0o644 });
  writeBackupFile(target, zip);
  check("contents written", fs.readFileSync(target).length === zip.length);
  if (process.platform !== "win32") {
    check("file mode is 0600 even over an existing file", (fs.statSync(target).mode & 0o777) === 0o600);
  }
  check("no tmp file left", fs.readdirSync(dir).length === 1);
  fs.rmSync(dir, { recursive: true, force: true });

  finish();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
