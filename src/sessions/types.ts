/** Shapes shared by the sessions reader, the view and the page. No Node, no VS Code. */

/**
 * needs:   asked a question, or a plan waits for approval
 * maybe:   a tool that can ask for permission has been silent for a while (a guess)
 * failing: working, but its last tools all failed
 * working: busy
 * done:    its turn finished a short while ago
 * open:    running and idle
 * past:    no process runs it
 */
export type SessionState = "needs" | "maybe" | "failing" | "working" | "done" | "open" | "past";

/** One session as the index file holds it. Titles and paths only: no messages, no tool output. */
export interface SessionEntry {
  id: string;
  cwd: string;
  title: string;
  branch?: string;
  /** accountUuid of the account that ran it last, when recorded. */
  owner?: string;
  /** Last activity (epoch ms). */
  at: number;
  state: SessionState;
  /** What it does or waits for, in a word or two. */
  detail?: string;
}

export interface SessionIndex {
  version: number;
  sessions: SessionEntry[];
}

export const INDEX_VERSION = 1;

/** An account as the page shows it. */
export interface GroupAccount {
  id: string;
  label: string;
  uuid?: string;
}

export interface ProjectView {
  /** Folder path; also the project's key. */
  path: string;
  label: string;
  here: boolean;
  sessions: Array<SessionEntry & { otherAccount?: string }>;
}

export interface GroupView {
  /** Account id, or "shared" / "unknown" / "all". */
  key: string;
  label: string;
  hue?: number;
  projects: ProjectView[];
}

/** One tool call in a session's details. */
export interface ToolView {
  what: string;
  at: number;
  state: "running" | "ok" | "failed";
}

/** One subagent in a session's details. */
export interface AgentView {
  id: string;
  parent?: string;
  name: string;
  type?: string;
  /** Last activity (epoch ms). */
  at: number;
  running: boolean;
  /** How deep it is below the session's own agents. */
  depth: number;
}

export interface SessionDetails {
  tools: ToolView[];
  agents: AgentView[];
  /** Older subagents that are not listed. */
  moreAgents: number;
}
