import * as vscode from "vscode";
import { isSessionId, leaveHandoff } from "./handoff";
import { containingFolder } from "./model";

const CLAUDE_CODE = "anthropic.claude-code";
const OPEN_COMMAND = "claude-vscode.editor.open";

export const windowFolders = (): string[] =>
  (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);

/** Opens a session in this window's Claude Code panel, or in a terminal without the extension. */
export async function openHere(sessionId: string, cwd: string | undefined, claudeCommand: string): Promise<void> {
  const claude = vscode.extensions.getExtension(CLAUDE_CODE);
  if (claude) {
    if (!claude.isActive) await claude.activate();
    // Internal to Claude Code, so checked first; it opens in this window, which a vscode:// link may not.
    if ((await vscode.commands.getCommands(true)).includes(OPEN_COMMAND)) {
      await vscode.commands.executeCommand(OPEN_COMMAND, sessionId);
      return;
    }
    const query = `session=${encodeURIComponent(sessionId)}`;
    if (await vscode.env.openExternal(vscode.Uri.from({ scheme: vscode.env.uriScheme, authority: CLAUDE_CODE, path: "/open", query }))) return;
  }
  openInTerminal(sessionId, cwd, claudeCommand);
}

export function openInTerminal(sessionId: string, cwd: string | undefined, claudeCommand: string): void {
  if (!isSessionId(sessionId)) return; // it becomes part of a command line
  const terminal = vscode.window.createTerminal({ name: "Claude session", cwd });
  terminal.show();
  const program = /\s/.test(claudeCommand) ? `"${claudeCommand}"` : claudeCommand;
  terminal.sendText(`${program} --resume ${sessionId}`);
}

/** Opens a session where it belongs: here, or in the window of its project's folder. */
export async function openSession(options: {
  sessionId: string;
  cwd: string;
  project: string;
  storeDir: string;
  newWindow: boolean;
  claudeCommand: string;
}): Promise<void> {
  const { sessionId, cwd, project, storeDir, newWindow, claudeCommand } = options;
  if (containingFolder(windowFolders(), cwd)) {
    await openHere(sessionId, cwd, claudeCommand);
    return;
  }
  const uri = vscode.Uri.file(project);
  try {
    await vscode.workspace.fs.stat(uri);
  } catch {
    void vscode.window.showWarningMessage(`The folder of this session no longer exists: ${project}`);
    return;
  }
  leaveHandoff(storeDir, project, sessionId);
  // A folder that is open already just comes to the front; its window finds the hand-off.
  await vscode.commands.executeCommand("vscode.openFolder", uri, { forceNewWindow: newWindow });
}
