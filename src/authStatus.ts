import { spawn } from "child_process";
import * as path from "path";
import {
  getConfiguredClaudeCommand,
  missingClaudeCliMessage,
  resolveClaudeCommand,
} from "./cli";
import { claudeSpawnEnv } from "./credentials";
import { ClaudeAuthIdentity } from "./types";

export interface ClaudeAuthStatus extends ClaudeAuthIdentity {
  loggedIn: boolean;
  subscriptionType?: string;
}

export async function readClaudeAuthStatus(
  configDir?: string
): Promise<{ ok: boolean; status?: ClaudeAuthStatus; error?: string }> {
  const configuredCommand = getConfiguredClaudeCommand();
  const resolvedCommand = resolveClaudeCommand(configuredCommand);
  if (!resolvedCommand) {
    return { ok: false, error: missingClaudeCliMessage() };
  }

  const result = await runClaudeStatus(resolvedCommand, configDir);
  const parsed = parseStatus(result.stdout || result.stderr);
  if (parsed) {
    return { ok: true, status: parsed };
  }

  const detail = (result.stderr || result.stdout).trim().slice(0, 300);
  return {
    ok: false,
    error: detail || `Claude auth status failed with exit code ${result.code ?? "unknown"}.`,
  };
}

function parseStatus(raw: string): ClaudeAuthStatus | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ClaudeAuthStatus>;
    return {
      loggedIn: parsed.loggedIn === true,
      email: nonEmpty(parsed.email),
      orgId: nonEmpty(parsed.orgId),
      orgName: nonEmpty(parsed.orgName),
      subscriptionType: nonEmpty(parsed.subscriptionType),
    };
  } catch {
    return null;
  }
}

function runClaudeStatus(
  command: string,
  configDir: string | undefined
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let spawnArgs: [string, string[]];
    try {
      spawnArgs = buildSpawnArgs(command, ["auth", "status", "--json"]);
    } catch (e) {
      resolve({ code: -1, stdout: "", stderr: (e as Error).message });
      return;
    }
    const child = spawn(...spawnArgs, {
      env: configDir ? claudeSpawnEnv(configDir) : process.env,
      shell: false,
      windowsHide: true,
      // cmd.exe needs the line as written, Node's own quoting would break it.
      windowsVerbatimArguments: process.platform === "win32" && spawnArgs[0] === "cmd.exe",
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (r: { code: number | null; stdout: string; stderr: string }) => {
      if (!settled) {
        settled = true;
        clearTimeout(killTimer);
        resolve(r);
      }
    };
    // A hung CLI must not block identify/switch forever.
    const killTimer = setTimeout(() => {
      child.kill();
      done({ code: -1, stdout, stderr: stderr || `claude auth status timed out after ${STATUS_TIMEOUT_MS / 1000}s` });
    }, STATUS_TIMEOUT_MS);

    child.stdout?.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (e) => {
      done({ code: -1, stdout, stderr: e.message });
    });
    child.on("close", (code) => {
      done({ code, stdout, stderr });
    });
  });
}

const STATUS_TIMEOUT_MS = 20_000;

export function buildSpawnArgs(command: string, args: string[], platform: string = process.platform): [string, string[]] {
  if (platform !== "win32") {
    return [command, args];
  }

  if (!isWindowsShellScript(command)) {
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

/** cmd.exe quoting: inside "..." only `%` (expanded) and `"` are special, so refuse them. */
export function quoteCmdArg(arg: string): string {
  if (/["%\r\n]/.test(arg)) {
    throw new Error("Refusing to run a command with a quote, percent sign or newline in it through cmd.exe.");
  }
  return `"${arg}"`;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
