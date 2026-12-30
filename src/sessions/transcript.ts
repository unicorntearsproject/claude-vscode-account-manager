import { activityWord, mayAwaitApproval, toolKind } from "./tools";
import { SessionEntry, SessionState } from "./types";

/**
 * Turns the records of one session file into the few facts the sidebar shows.
 *
 * The format is Claude Code's own and undocumented, so unknown records are ignored and a bad
 * line is skipped. The idea of folding records into a state follows observe-agents-do-things
 * (MIT, see THIRD_PARTY_LICENSES.md).
 */
export interface SessionFacts {
  id: string;
  cwd?: string;
  branch?: string;
  customTitle?: string;
  aiTitle?: string;
  firstPrompt?: string;
  owner?: string;
  mode?: string;
  at: number;
  /** Tool calls of the latest message that have no result yet: id → name and start. */
  pending: Map<string, { name: string; at: number }>;
  messageId?: string;
  failures: number;
  /** When the last turn finished; undefined while one runs. */
  endedAt?: number;
}

const TITLE_MAX = 60;
/** A silent tool that could ask for permission counts as "may need you" after this. (estimate) */
export const MAYBE_AFTER_MS = 30_000;
/** This many failed tools in a row count as failing. */
export const FAILING_STREAK = 3;
/** A finished turn is shown as done for this long. */
export const DONE_FOR_MS = 30 * 60_000;
/** Text Claude Code or an editor puts in the user's place. */
const INJECTED = /^\s*(<|\[Request interrupted|Caveat: |This session is being continued)/;

type Json = Record<string, unknown>;
const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

export function newFacts(id: string): SessionFacts {
  return { id, at: 0, pending: new Map(), failures: 0 };
}

/** One line, control characters removed, cut to the title length. */
export function shortTitle(raw: string): string {
  const line = raw.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, " ").trim();
  const chars = [...line];
  return chars.length > TITLE_MAX ? chars.slice(0, TITLE_MAX - 1).join("") + "…" : line;
}

export function applyLines(facts: SessionFacts, lines: string[]): void {
  for (const line of lines) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (isJson(record)) applyRecord(facts, record);
  }
}

function applyRecord(f: SessionFacts, r: Json): void {
  switch (r.type) {
    case "custom-title":
      f.customTitle = text(r.customTitle) ?? f.customTitle;
      return;
    case "ai-title":
      f.aiTitle = text(r.aiTitle) ?? f.aiTitle;
      return;
    case "session-owner":
      f.owner = text(r.accountUuid) ?? f.owner;
      return;
    case "user":
    case "assistant":
      break;
    default:
      return;
  }
  if (r.isSidechain === true) return; // a subagent's record, not the session's own
  f.cwd ??= text(r.cwd); // the folder the session was started in; a later `cd` does not move it
  const branch = text(r.gitBranch);
  if (branch) f.branch = branch === "HEAD" ? undefined : branch;
  const at = Date.parse(String(r.timestamp));
  if (at > f.at) f.at = at;
  const message = isJson(r.message) ? r.message : {};
  if (r.type === "assistant") applyAssistant(f, message, at || f.at);
  else applyUser(f, r, message);
}

function applyAssistant(f: SessionFacts, message: Json, at: number): void {
  const id = text(message.id);
  if (id !== f.messageId) {
    f.messageId = id;
    f.pending.clear(); // a newer message: calls left without a result were dropped, not waiting
  }
  f.endedAt = undefined;
  let calls = false;
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (isJson(block) && block.type === "tool_use" && typeof block.id === "string") {
      calls = true;
      f.pending.set(block.id, { name: text(block.name) ?? "tool", at });
    }
  }
  if (message.stop_reason === "end_turn" && !calls) finishTurn(f, at);
}

function applyUser(f: SessionFacts, r: Json, message: Json): void {
  f.mode = text(r.permissionMode) ?? f.mode;
  const content = message.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isJson(block)) continue;
      if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        f.pending.delete(block.tool_use_id);
        f.failures = block.is_error === true ? f.failures + 1 : 0;
      } else if (block.type === "text") {
        applyPrompt(f, r, block.text);
      }
    }
  } else {
    applyPrompt(f, r, content);
  }
}

function applyPrompt(f: SessionFacts, r: Json, raw: unknown): void {
  const prompt = text(raw);
  if (!prompt || r.isMeta === true) return;
  if (prompt.startsWith("[Request interrupted")) {
    finishTurn(f, f.at);
    return;
  }
  f.pending.clear();
  f.failures = 0;
  f.endedAt = undefined;
  if (!INJECTED.test(prompt)) f.firstPrompt ??= shortTitle(prompt);
}

function finishTurn(f: SessionFacts, at: number): void {
  f.pending.clear();
  f.failures = 0;
  f.endedAt = at;
}

/** Running status from Claude Code's own file, when its process is alive. */
export interface RunningStatus {
  status?: string;
  name?: string;
}

/** What the session is doing now. A session without a live process never needs anybody. */
export function stateOf(f: SessionFacts, running: RunningStatus | undefined, now: number): { state: SessionState; detail?: string } {
  if (!running) return { state: "past" };
  const calls = [...f.pending.values()];
  const ask = calls.find((c) => toolKind(c.name) === "ask");
  if (ask) return { state: "needs", detail: ask.name === "ExitPlanMode" ? "plan to approve" : "asked you" };
  const busy = running.status === "busy" || running.status === undefined;
  if (busy && (calls.length > 0 || running.status === "busy")) {
    const gated = calls.find((c) => mayAwaitApproval(f.mode, c.name));
    if (gated && now - Math.max(gated.at, f.at) >= MAYBE_AFTER_MS) return { state: "maybe", detail: "may need you" };
    if (f.failures >= FAILING_STREAK) return { state: "failing", detail: `${f.failures} failures in a row` };
    const latest = calls[calls.length - 1];
    return { state: "working", detail: latest ? activityWord(latest.name) : "thinking" };
  }
  if (f.endedAt !== undefined && now - f.endedAt < DONE_FOR_MS) return { state: "done", detail: "done" };
  return { state: "open" };
}

/** The index entry of a session; undefined while its folder is not known. */
export function toEntry(f: SessionFacts, running: RunningStatus | undefined, now: number): SessionEntry | undefined {
  if (!f.cwd) return undefined;
  const title = f.customTitle ?? f.aiTitle ?? f.firstPrompt ?? "Untitled session";
  return { id: f.id, cwd: f.cwd, title: shortTitle(title), branch: f.branch, owner: f.owner, at: f.at, ...stateOf(f, running, now) };
}
