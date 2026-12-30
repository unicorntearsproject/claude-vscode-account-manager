import * as fs from "fs";
import * as path from "path";
import { readAppended, END_BYTES } from "./reader";
import { toolSummary } from "./tools";
import { shortTitle } from "./transcript";
import { AgentView, SessionDetails, ToolView } from "./types";

/**
 * What a session did last and which subagents it has. Read only for sessions whose details are
 * open, by the window showing them, and never written to the shared index.
 */
export const MAX_TOOLS = 5;
/** Sessions can have hundreds of subagents; only the newest ones are read. */
export const MAX_AGENTS = 12;
/** An unfinished subagent whose file was silent for longer counts as ended. (estimate) */
export const AGENT_SILENT_MS = 10 * 60_000;

type Json = Record<string, unknown>;
const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const AGENT_FILE = /^agent-([\w-]+)\.jsonl$/;

export function findSessionFile(projectsDir: string, id: string): string | undefined {
  if (!/^[0-9a-fA-F-]{36}$/.test(id)) return undefined;
  let newest: { file: string; at: number } | undefined;
  for (const dir of fs.readdirSync(projectsDir)) {
    const file = path.join(projectsDir, dir, `${id}.jsonl`);
    const at = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (at !== undefined && (!newest || at > newest.at)) newest = { file, at };
  }
  return newest?.file;
}

export async function readDetails(file: string, live: boolean, now = Date.now()): Promise<SessionDetails> {
  const { size } = await fs.promises.stat(file);
  // May start inside a line; that piece is not valid JSON and is skipped below.
  const { lines } = await readAppended(file, size, Math.max(0, size - END_BYTES));
  const agents = await readAgents(path.join(file.replace(/\.jsonl$/, ""), "subagents"), live, now);
  return { tools: recentTools(lines), ...agents };
}

/** The last tool calls, newest first. */
export function recentTools(lines: string[]): ToolView[] {
  const calls = new Map<string, ToolView>();
  for (const line of lines) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isJson(record) || record.isSidechain === true || !isJson(record.message)) continue;
    for (const block of Array.isArray(record.message.content) ? record.message.content : []) {
      if (!isJson(block)) continue;
      if (block.type === "tool_use" && typeof block.id === "string") {
        const what = shortTitle(toolSummary(text(block.name) ?? "tool", isJson(block.input) ? block.input : {}));
        calls.set(block.id, { what, at: Date.parse(String(record.timestamp)) || 0, state: "running" });
      } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const call = calls.get(block.tool_use_id);
        if (call) call.state = block.is_error === true ? "failed" : "ok";
      }
    }
  }
  return [...calls.values()].slice(-MAX_TOOLS).reverse();
}

async function readAgents(dir: string, live: boolean, now: number): Promise<{ agents: AgentView[]; moreAgents: number }> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return { agents: [], moreAgents: 0 }; // it never started any
  }
  const files = await Promise.all(
    names.flatMap((name) => {
      const id = AGENT_FILE.exec(name)?.[1];
      return id ? [fs.promises.stat(path.join(dir, name)).then((s) => ({ id, at: s.mtimeMs }), () => undefined)] : [];
    })
  );
  const found = files.filter((f) => f !== undefined).sort((a, b) => b.at - a.at);
  const agents = await Promise.all(found.slice(0, MAX_AGENTS).map((f) => readAgent(dir, f.id, f.at, live, now)));
  return { agents: asTree(agents), moreAgents: Math.max(0, found.length - MAX_AGENTS) };
}

async function readAgent(dir: string, id: string, at: number, live: boolean, now: number): Promise<AgentView> {
  let meta: Json = {};
  try {
    const parsed: unknown = JSON.parse(await fs.promises.readFile(path.join(dir, `agent-${id}.meta.json`), "utf8"));
    if (isJson(parsed)) meta = parsed;
  } catch {
    /* being written, or from a version without it: the row still shows */
  }
  return {
    id,
    parent: text(meta.parentAgentId),
    name: shortTitle(text(meta.description) ?? "Subagent"),
    type: text(meta.agentType),
    at,
    running: live && meta.finished !== true && now - at < AGENT_SILENT_MS,
    depth: 0,
  };
}

/** Each agent followed by the ones it started. One whose parent is not in the list is at the top. */
export function asTree(agents: AgentView[]): AgentView[] {
  const ids = new Set(agents.map((a) => a.id));
  const result: AgentView[] = [];
  const add = (agent: AgentView, depth: number) => {
    if (result.some((a) => a.id === agent.id)) return;
    result.push({ ...agent, depth });
    for (const child of agents) if (child.parent === agent.id) add(child, depth + 1);
  };
  for (const agent of agents) if (!agent.parent || !ids.has(agent.parent)) add(agent, 0);
  for (const agent of agents) add(agent, 0); // parents that point at each other
  return result;
}
