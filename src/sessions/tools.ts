/**
 * What a Claude Code tool call is, in one word, and whether it can stop for approval.
 *
 * Adapted from observe-agents-do-things (packages/core/src/tools.ts and status.ts, commit
 * 7ab18d5), Copyright (c) 2026 Dri-water and observe-agents-do-things contributors, MIT.
 * See THIRD_PARTY_LICENSES.md. Changed: Claude Code only, activity words instead of titles,
 * and a plan waiting for approval counts as a question.
 */
export type ToolKind = "read" | "search" | "edit" | "write" | "shell" | "web" | "agent" | "plan" | "mcp" | "ask" | "other";

const KINDS: Record<string, ToolKind> = {
  Read: "read",
  Glob: "search",
  Grep: "search",
  ToolSearch: "search",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Write: "write",
  Bash: "shell",
  PowerShell: "shell",
  BashOutput: "shell",
  Monitor: "shell",
  WebFetch: "web",
  WebSearch: "web",
  Agent: "agent",
  Task: "agent",
  SendMessage: "agent",
  Workflow: "agent",
  TodoWrite: "plan",
  TaskCreate: "plan",
  TaskUpdate: "plan",
  TaskList: "plan",
  TaskGet: "plan",
  EnterPlanMode: "plan",
  AskUserQuestion: "ask",
  ExitPlanMode: "ask",
};

const WORDS: Record<ToolKind, string> = {
  read: "reading",
  search: "searching",
  edit: "editing",
  write: "writing",
  shell: "running a command",
  web: "browsing",
  agent: "running agents",
  plan: "planning",
  mcp: "using a tool",
  ask: "asking",
  other: "using a tool",
};

export function toolKind(name: string): ToolKind {
  if (Object.prototype.hasOwnProperty.call(KINDS, name)) return KINDS[name];
  return name.startsWith("mcp__") ? "mcp" : "other";
}

export function activityWord(name: string): string {
  return WORDS[toolKind(name)];
}

/** Permission modes in which Claude Code never stops a tool to ask. */
const NEVER_ASKS = new Set(["bypassPermissions", "dontAsk", "auto"]);

export function mayAwaitApproval(mode: string | undefined, name: string): boolean {
  const kind = toolKind(name);
  if (["read", "search", "plan", "agent", "ask"].includes(kind)) return false;
  if (!mode || NEVER_ASKS.has(mode)) return false; // unknown mode: do not guess
  return !(mode === "acceptEdits" && (kind === "edit" || kind === "write"));
}

const fileName = (v: unknown) => (typeof v === "string" ? v.split(/[\\/]/).pop() ?? "" : "");
const plain = (v: unknown) => (typeof v === "string" ? v : "");

/** A tool call in a few words. Commands show their description or program only: arguments can hold secrets. */
export function toolSummary(name: string, input: Record<string, unknown>): string {
  const of = (verb: string, what: string) => (what ? `${verb} ${what}` : verb);
  switch (toolKind(name)) {
    case "read":
      return of("Read", fileName(input.file_path));
    case "edit":
      return of("Edit", fileName(input.file_path ?? input.notebook_path));
    case "write":
      return of("Write", fileName(input.file_path));
    case "search":
      return of("Search", plain(input.pattern ?? input.query));
    case "shell":
      return plain(input.description) || of("Run", /^[\w./-]+(?=\s|$)/.exec(plain(input.command).trim())?.[0] ?? "a command");
    case "web":
      return of("Browse", plain(input.query) || (/^https?:\/\/([^/?#@]+)(?=[/?#]|$)/.exec(plain(input.url))?.[1] ?? ""));
    case "agent":
      return of("Agent:", plain(input.description)).replace(/:$/, "");
    case "mcp":
      return name.split("__").slice(1).join(" ").replace(/_/g, " ");
    default:
      return name;
  }
}
