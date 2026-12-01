import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

const DEFAULT_COMMAND = "claude";

export function getConfiguredClaudeCommand(): string {
  const cfg = vscode.workspace.getConfiguration("claudeVscodeAccountManager");
  return stripWrappingQuotes(cfg.get<string>("claudeCommand", DEFAULT_COMMAND).trim()) || DEFAULT_COMMAND;
}

export function resolveClaudeCommand(command: string): string | undefined {
  const clean = stripWrappingQuotes(command.trim()) || DEFAULT_COMMAND;
  const pathMatch = findOnPath(clean);
  if (pathMatch) {
    return pathMatch;
  }

  const common =
    process.platform === "win32"
      ? findCommonWindowsClaudeCommand()
      : clean === DEFAULT_COMMAND
        ? findCommonUnixClaudeCommand()
        : undefined;
  if (common) {
    return common;
  }

  return clean === DEFAULT_COMMAND ? undefined : clean;
}

export function missingClaudeCliMessage(): string {
  return [
    "Claude Code CLI was not found.",
    "Install Claude Code, restart VS Code so PATH is refreshed, or set claudeVscodeAccountManager.claudeCommand to the full path of claude/claude.cmd.",
    process.platform === "win32"
      ? "On Windows the command is often in %APPDATA%\\npm\\claude.cmd or %LOCALAPPDATA%\\Microsoft\\WinGet\\Links\\claude.exe."
      : "Run `which claude` in a terminal to find it; it is often ~/.local/bin/claude.",
  ].join(" ");
}

/**
 * Quotes `command` for typing into an integrated terminal. On Windows that terminal is
 * usually PowerShell, which needs the call operator (`& 'C:\Program Files\claude.cmd'`)
 * for a quoted path; cmd.exe takes plain double quotes.
 */
export function quoteForTerminal(command: string): string {
  return quoteForShell(command, process.platform, vscode.env?.shell);
}

/** Pure form of {@link quoteForTerminal}: the platform and the terminal's shell path are arguments. */
export function quoteForShell(command: string, platform: string, shellPath?: string): string {
  if (platform === "win32") {
    const shell = (shellPath ?? "").toLowerCase();
    // VS Code's default Windows shell is PowerShell, so assume it unless the shell is cmd.
    const isCmd = /(^|[\\/])cmd(\.exe)?$/.test(shell);
    if (isCmd) {
      return command.includes(" ") ? `"${command.replace(/"/g, "")}"` : command;
    }
    const isPowerShell = shell === "" || /(powershell|pwsh)/.test(shell);
    if (isPowerShell) {
      return command.includes(" ") || /['"]/.test(command)
        ? `& '${command.replace(/'/g, "''")}'`
        : command;
    }
    // Git Bash, WSL and others: POSIX quoting.
  }
  return command.includes(" ") ? `'${command.replace(/'/g, "'\\''")}'` : command;
}

function stripWrappingQuotes(value: string): string {
  let current = value.trim();
  for (let i = 0; i < 3; i++) {
    if (
      (current.startsWith('"') && current.endsWith('"')) ||
      (current.startsWith("'") && current.endsWith("'"))
    ) {
      current = current.slice(1, -1).trim();
      continue;
    }

    if (
      (current.startsWith('\\"') && current.endsWith('\\"')) ||
      (current.startsWith("\\'") && current.endsWith("\\'"))
    ) {
      current = current.slice(2, -2).trim();
      continue;
    }

    break;
  }
  return current;
}

function findOnPath(command: string): string | undefined {
  const hasPathSeparator = command.includes("/") || command.includes("\\");
  const candidates = hasPathSeparator ? expandExecutableCandidates(command) : pathCandidates(command);
  return candidates.find((candidate) => fileExists(candidate));
}

function pathCandidates(command: string): string[] {
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const names = expandExecutableCandidates(command);
  return dirs.flatMap((dir) => names.map((name) => path.join(dir, name)));
}

function expandExecutableCandidates(command: string): string[] {
  if (process.platform !== "win32" || path.extname(command)) {
    return [command];
  }

  const pathExt = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean);
  return [command, ...pathExt.map((ext) => command + ext.toLowerCase())];
}

function findCommonWindowsClaudeCommand(): string | undefined {
  const env = process.env;
  const candidates = [
    env.APPDATA && path.join(env.APPDATA, "npm", "claude.cmd"),
    env.APPDATA && path.join(env.APPDATA, "npm", "claude.exe"),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "pnpm", "claude.cmd"),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "claude.exe"),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "claude.cmd"),
    env.USERPROFILE && path.join(env.USERPROFILE, ".bun", "bin", "claude.cmd"),
    env.USERPROFILE && path.join(env.USERPROFILE, ".bun", "bin", "claude.exe"),
    env.USERPROFILE && path.join(env.USERPROFILE, "scoop", "shims", "claude.cmd"),
    env.USERPROFILE && path.join(env.USERPROFILE, "scoop", "shims", "claude.exe"),
    env.ProgramFiles && path.join(env.ProgramFiles, "nodejs", "claude.cmd"),
  ].filter(Boolean) as string[];

  return candidates.find((candidate) => fileExists(candidate));
}

/**
 * Where installers put `claude` on macOS and Linux. VS Code started from the Dock or a
 * desktop launcher may not have the login shell's PATH, so these are checked too.
 */
function findCommonUnixClaudeCommand(): string | undefined {
  const home = os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", "claude"),
    path.join(home, ".claude", "local", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
    path.join(home, ".npm-global", "bin", "claude"),
    path.join(home, ".bun", "bin", "claude"),
    path.join(home, ".volta", "bin", "claude"),
  ];
  return candidates.find((candidate) => fileExists(candidate));
}

function fileExists(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    return stat.isFile();
  } catch {
    return false;
  }
}

/** The browser program chosen for Claude sign-in; empty means the system default. */
export function getConfiguredBrowserCommand(): string {
  const cfg = vscode.workspace.getConfiguration("claudeVscodeAccountManager");
  return stripWrappingQuotes(cfg.get<string>("browserCommand", "").trim());
}
