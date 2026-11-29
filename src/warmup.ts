import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { AccountStore } from "./accountStore";
import {
  getConfiguredClaudeCommand,
  missingClaudeCliMessage,
  resolveClaudeCommand,
} from "./cli";
import { CredentialSync } from "./credentialSync";
import { hasUsableOAuthCreds } from "./credentialValidation";
import { getAccountConfigDir } from "./isolatedConfig";
import { ProfileActivityRegistry } from "./profileActivity";

export interface WarmupResult {
  ok: boolean;
  message: string;
}

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export class WarmupService {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly store: AccountStore,
    private readonly sync: CredentialSync,
    private readonly profileActivity?: ProfileActivityRegistry
  ) {}

  getProfileConfigDir(id: string): string {
    return getAccountConfigDir(this.context, id);
  }

  /**
   * Say Hi must not run in the workspace folder: `claude -p` would load that project's
   * `.claude/` hooks and MCP servers under every saved account. An empty folder in the
   * extension's own storage (or the temp dir) has none.
   */
  private neutralCwd(): string {
    try {
      const dir = path.join(this.context.globalStorageUri.fsPath, "say-hi-cwd");
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    } catch {
      return os.tmpdir();
    }
  }

  async sayHi(id: string): Promise<WarmupResult> {
    const profile = this.store.get(id);
    if (!profile) {
      return { ok: false, message: "Profile not found." };
    }

    const current = await this.sync.syncCurrent();
    if (
      this.store.getActiveId() === id ||
      current.ownerId === id ||
      this.profileActivity?.isActive(id, { excludeSelf: true }) === true
    ) {
      return {
        ok: false,
        message:
          `"${profile.label}" is currently active. Skipping to avoid racing Claude Code for the same refresh token.`,
      };
    }

    const creds = await this.store.getCreds(id);
    if (!creds) {
      return { ok: false, message: `No stored credentials for "${profile.label}".` };
    }
    if (!hasUsableOAuthCreds(creds)) {
      return {
        ok: false,
        message:
          `"${profile.label}" needs reauthorization. Use "Claude: Reauthorize account profile" for this profile first.`,
      };
    }

    // Write the newest generation into the isolated dir, then let Claude Code own
    // the login while it runs: it refreshes under its lock in that same directory.
    const releasePending = this.profileActivity?.markPending(id);
    const prepared = await this.sync.prepareHomeDir(id);
    if (!prepared.ok) {
      releasePending?.();
      return {
        ok: false,
        message: prepared.deferred
          ? `Token refresh is already running for "${profile.label}". Try again in a few seconds.`
          : `"${profile.label}" needs reauthorization. Use "Claude: Reauthorize account profile" for this profile first.`,
      };
    }

    const configuredCommand = getConfiguredClaudeCommand();
    const command = resolveClaudeCommand(configuredCommand);
    if (!command) {
      return {
        ok: false,
        message: `"${profile.label}" Say Hi failed: ${missingClaudeCliMessage()}`,
      };
    }

    const cfg = vscode.workspace.getConfiguration("claudeVscodeAccountManager");
    const model = cfg.get<string>("sayHiModel", "haiku").trim() || "haiku";
    const prompt = cfg.get<string>("sayHiPrompt", "Hi").trim() || "Hi";
    const timeoutMs = Math.max(15, cfg.get<number>("sayHiTimeoutSeconds", 120)) * 1000;

    const result = await runClaude(
      command,
      [
        "-p",
        prompt,
        "--model",
        model,
        "--max-turns",
        "1",
        "--no-session-persistence",
        "--disallowedTools",
        "*",
      ],
      { CLAUDE_CONFIG_DIR: this.getProfileConfigDir(id) },
      this.neutralCwd(),
      timeoutMs
    );

    await this.sync.importHomeDir(id);
    releasePending?.();

    if (result.timedOut) {
      return {
        ok: false,
        message: `"${profile.label}" Say Hi timed out after ${Math.round(timeoutMs / 1000)}s.`,
      };
    }

    if (result.code !== 0) {
      const details = (result.stderr || result.stdout).trim().slice(0, 300);
      return {
        ok: false,
        message:
          `"${profile.label}" Say Hi failed` +
          (details ? `: ${details}` : ` with exit code ${result.code ?? "unknown"}.`),
      };
    }

    return { ok: true, message: `Say Hi completed for "${profile.label}".` };
  }
}

function runClaude(
  command: string,
  args: string[],
  extraEnv: NodeJS.ProcessEnv,
  cwd: string,
  timeoutMs: number
): Promise<RunResult> {
  return new Promise((resolve) => {
    let spawnArgs: [string, string[]];
    try {
      spawnArgs = buildSpawnArgs(command, args);
    } catch (e) {
      resolve({ code: -1, signal: null, stdout: "", stderr: (e as Error).message, timedOut: false });
      return;
    }
    const child = spawn(...spawnArgs, {
      cwd,
      env: { ...process.env, ...extraEnv },
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: process.platform === "win32" && spawnArgs[0] === "cmd.exe",
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, signal: null, stdout, stderr: e.message, timedOut });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

/**
 * How to launch `command` with `args`. A Windows `.cmd`/`.bat` file can only run through
 * cmd.exe, which parses the line itself, so arguments are quoted for it and passed
 * verbatim (Node's own quoting is not cmd's). Pure, so it is testable on any platform.
 */
export function buildSpawnArgs(
  command: string,
  args: string[],
  platform: string = process.platform
): [string, string[]] {
  if (platform !== "win32" || !isWindowsShellScript(command)) {
    return [command, args];
  }

  const line = ["call", quoteCmdArg(command), ...args.map(quoteCmdArg)].join(" ");
  // /s strips exactly the outer quotes, so the inner ones stay as written.
  return ["cmd.exe", ["/d", "/s", "/c", `"${line}"`]];
}

function isWindowsShellScript(command: string): boolean {
  const ext = path.extname(command).toLowerCase();
  return ext === ".cmd" || ext === ".bat";
}

/**
 * cmd.exe quoting: inside "..." the characters & | < > ^ are literal, and only `%`
 * (variable expansion) and `"` (ends the quote) are special, so those are refused,
 * as are line breaks.
 */
export function quoteCmdArg(arg: string): string {
  if (/["%\r\n]/.test(arg)) {
    throw new Error("Refusing to run a command with a quote, percent sign or newline in it through cmd.exe.");
  }
  return `"${arg}"`;
}
