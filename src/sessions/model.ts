import { GroupAccount, GroupView, ProjectView, SessionEntry, SessionState } from "./types";

/** A folder's recorded account: an id, or null for the shared login. */
export type Assignments = Map<string, string | null>;

export interface GroupingInput {
  sessions: SessionEntry[];
  accounts: GroupAccount[];
  /** Folder path → account. A folder that is missing has not been opened since this is recorded. */
  assignments: Assignments;
  /** The shared login's saved account, when known. */
  sharedUuid?: string;
  /** Folders open in this window. */
  here: string[];
  byAccount: boolean;
}

const STATE_ORDER: SessionState[] = ["needs", "maybe", "failing", "working", "done", "open", "past"];
/** States that mean a session is alive. */
export const isLive = (s: SessionState): boolean => s !== "past";

export function isInside(folder: string, target: string): boolean {
  const base = folder.replace(/[\\/]+$/, "");
  return target === base || target.startsWith(base + "/") || target.startsWith(base + "\\");
}

/** The deepest of `folders` that contains `target`. */
export function containingFolder(folders: Iterable<string>, target: string): string | undefined {
  let best: string | undefined;
  for (const f of folders) if (isInside(f, target) && (best === undefined || f.length > best.length)) best = f;
  return best;
}

const parts = (p: string) => p.split(/[\\/]+/).filter(Boolean);

/** Folder name, with its parent when two projects share the name. */
export function projectLabels(paths: string[]): Map<string, string> {
  const names = new Map<string, number>();
  const nameOf = (p: string) => parts(p).pop() ?? p;
  for (const p of paths) names.set(nameOf(p), (names.get(nameOf(p)) ?? 0) + 1);
  return new Map(paths.map((p) => [p, (names.get(nameOf(p)) ?? 0) > 1 ? parts(p).slice(-2).join("/") : nameOf(p)]));
}

/** A stable color for an account: its place on the color wheel. */
export function accountHue(id: string): number {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 360;
}

const rank = (p: ProjectView) => Math.min(...p.sessions.map((s) => STATE_ORDER.indexOf(s.state)));
const latest = (p: ProjectView) => Math.max(...p.sessions.map((s) => s.at));

export function groupSessions(input: GroupingInput): GroupView[] {
  const { accounts, assignments, here } = input;
  const byUuid = new Map(accounts.filter((a) => a.uuid).map((a) => [a.uuid as string, a]));
  const roots = [...assignments.keys(), ...here];
  const projects = new Map<string, ProjectView>();
  for (const s of input.sessions) {
    const folder = containingFolder(roots, s.cwd) ?? s.cwd;
    let project = projects.get(folder);
    if (!project) projects.set(folder, (project = { path: folder, label: folder, here: here.includes(folder), sessions: [] }));
    const uuidHere = projectUuid(folder);
    const ranBy = s.owner && uuidHere && s.owner !== uuidHere ? byUuid.get(s.owner)?.label ?? "another account" : undefined;
    project.sessions.push({ ...s, otherAccount: ranBy });
  }
  const labels = projectLabels([...projects.keys()]);
  for (const p of projects.values()) {
    p.label = labels.get(p.path) ?? p.path;
    p.sessions.sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || b.at - a.at);
  }
  const sorted = [...projects.values()].sort(
    (a, b) => Number(b.here) - Number(a.here) || rank(a) - rank(b) || latest(b) - latest(a)
  );
  if (!input.byAccount) return sorted.length ? [{ key: "all", label: "All projects", projects: sorted }] : [];

  const groups: GroupView[] = [
    ...accounts.map((a) => ({ key: a.id, label: a.label, hue: accountHue(a.id), projects: [] as ProjectView[] })),
    { key: "shared", label: "Shared login", projects: [] },
    { key: "unknown", label: "Not opened yet", projects: [] },
  ];
  for (const p of sorted) (groups.find((g) => g.key === groupKey(p.path)) ?? groups[groups.length - 1]).projects.push(p);
  // Accounts without projects stay: a project can be dragged onto them.
  return sorted.length ? groups.filter((g) => g.key !== "unknown" || g.projects.length > 0) : [];

  function groupKey(folder: string): string {
    const id = assignments.get(folder);
    return id === undefined ? "unknown" : id !== null && accounts.some((a) => a.id === id) ? id : "shared";
  }
  function projectUuid(folder: string): string | undefined {
    const key = groupKey(folder);
    return key === "shared" ? input.sharedUuid : key === "unknown" ? undefined : accounts.find((a) => a.id === key)?.uuid;
  }
}

/** How many sessions certainly wait for the user. Guesses do not count. */
export function needsCount(sessions: SessionEntry[]): number {
  return sessions.filter((s) => s.state === "needs").length;
}
