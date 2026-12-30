import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { claimHandoff, leaveHandoff } from "../src/sessions/handoff";
import { cleanChoices, contrast, MIN_CONTRAST, readableOn, textOn } from "../src/sessions/color";
import { asTree, findSessionFile, MAX_AGENTS, readDetails, recentTools } from "../src/sessions/details";
import { Notifier } from "../src/sessions/notifier";
import { containingFolder, groupSessions, needsCount, projectLabels } from "../src/sessions/model";
import { END_BYTES, MAX_CATCH_UP, readAppended, readEnds } from "../src/sessions/reader";
import { cleanLeftovers, LEFTOVER_AGE_MS, ProcessCheck, readRunning } from "../src/sessions/running";
import { SessionScanner } from "../src/sessions/scanner";
import { SharedIndex } from "../src/sessions/sharedIndex";
import { mayAwaitApproval } from "../src/sessions/tools";
import { applyLines, MAYBE_AFTER_MS, newFacts, shortTitle, stateOf } from "../src/sessions/transcript";
import { SessionEntry } from "../src/sessions/types";
import { readFolderAccounts, writeWindowHint } from "../src/windowHints";
import { check, finish, section } from "./harness";

// Everything here is made up; no real session file is used.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "cvam-sessions-"));
const T0 = Date.parse("2026-12-30T12:00:00Z");
const stamp = (s = 0) => new Date(T0 + s * 1000).toISOString();
const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const user = (content: unknown, s = 0, extra = {}) =>
  JSON.stringify({ type: "user", cwd: "/w/app", gitBranch: "main", timestamp: stamp(s), message: { content }, ...extra });
const tool = (id: string, name: string, s = 0, message = `m-${id}`) =>
  JSON.stringify({ type: "assistant", cwd: "/w/app", timestamp: stamp(s), message: { id: message, stop_reason: "tool_use", content: [{ type: "tool_use", id, name }] } });
const result = (id: string, s = 0, error = false) => user([{ type: "tool_result", tool_use_id: id, is_error: error }], s);
const end = (s = 0) =>
  JSON.stringify({ type: "assistant", cwd: "/w/app", timestamp: stamp(s), message: { id: `end-${s}`, stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] } });
const facts = (...lines: string[]) => {
  const f = newFacts(sid(1));
  applyLines(f, lines);
  return f;
};
const busy = { status: "busy" };
const idle = { status: "idle" };
const at = (s: number) => T0 + s * 1000;

async function main(): Promise<void> {
  section("reading files");
  const big = path.join(root, "big.jsonl");
  const filler = JSON.stringify({ type: "x", pad: "é".repeat(400) });
  fs.writeFileSync(big, ["first", ...Array(400).fill(filler), "last"].join("\n") + "\n");
  let size = fs.statSync(big).size;
  let read = await readEnds(big, size);
  check("a big file is read at its ends only",
    size > 2 * END_BYTES && read.lines[0] === "first" && read.lines[read.lines.length - 1] === "last" && read.lines.join("\n").length < size / 2);
  check("no line is cut in half", read.lines.slice(1, -1).every((l) => l === filler));
  fs.appendFileSync(big, '{"a":1}\n{"half":');
  size = fs.statSync(big).size;
  read = await readAppended(big, size, read.offset);
  check("only complete appended lines are returned", read.lines.length === 1 && read.lines[0] === '{"a":1}');
  fs.appendFileSync(big, '"é"}\n');
  read = await readAppended(big, fs.statSync(big).size, read.offset);
  check("the rest of a half line follows next time", read.lines.length === 1 && read.lines[0] === '{"half":"é"}');
  fs.appendFileSync(big, (filler + "\n").repeat(Math.ceil(MAX_CATCH_UP / filler.length)) + "newest\n");
  read = await readAppended(big, fs.statSync(big).size, read.offset);
  check("a big gap is skipped", read.restarted && read.lines[read.lines.length - 1] === "newest" && read.lines.length < 200);
  fs.writeFileSync(big, "fresh\n");
  read = await readAppended(big, fs.statSync(big).size, read.offset);
  check("a file that got shorter is read again", read.restarted && read.lines[0] === "fresh");

  section("titles and folder");
  let f = facts("not json", "null", "[]", '{"type":"brand-new"}', user("<system-reminder>x"), user("Fix the\nbug"), user("later"));
  check("the first real prompt is the fallback title", f.firstPrompt === "Fix the bug" && f.cwd === "/w/app" && f.branch === "main");
  applyLines(f, [JSON.stringify({ type: "ai-title", aiTitle: "AI" }), JSON.stringify({ type: "custom-title", customTitle: "Mine" }), JSON.stringify({ type: "session-owner", accountUuid: "u1" })]);
  check("custom title, AI title and owner are read", f.customTitle === "Mine" && f.aiTitle === "AI" && f.owner === "u1");
  check("titles are one short line without control or direction characters",
    shortTitle("a\u202eb\n" + "x".repeat(200)).length === 60 && !/[\u202e\n]/.test(shortTitle("a\u202eb\nc")));
  applyLines(f, [JSON.stringify({ type: "user", isSidechain: true, cwd: "/other", timestamp: stamp(900), message: { content: "x" } })]);
  check("a subagent's records do not count as activity", f.at === at(0));

  section("states");
  const asked = facts(user("go"), tool("t1", "AskUserQuestion", 1));
  check("an open question needs the user", stateOf(asked, busy, at(2)).state === "needs" && stateOf(asked, idle, at(2)).state === "needs");
  check("a plan waiting for approval needs the user", stateOf(facts(tool("p", "ExitPlanMode")), busy, at(2)).state === "needs");
  check("without a live process nothing needs the user", stateOf(asked, undefined, at(2)).state === "past");
  check("an answered question does not", stateOf(facts(tool("t1", "AskUserQuestion"), result("t1", 1)), busy, at(2)).state === "working");
  check("a call dropped by a newer message is not pending",
    stateOf(facts(tool("t1", "AskUserQuestion"), tool("t2", "Read", 1)), busy, at(2)).detail === "reading");
  check("parallel calls of one message all stay pending",
    facts(tool("a", "Read", 0, "m"), tool("b", "Bash", 0, "m")).pending.size === 2);
  const bash = facts(user("go", 0, { permissionMode: "default" }), tool("b", "Bash", 1));
  const late = at(1) + MAYBE_AFTER_MS;
  check("a command that just started is work", stateOf(bash, busy, at(5)).state === "working");
  check("a silent one that can ask is a guess, not a need", stateOf(bash, busy, late).state === "maybe");
  check("an idle session's old call is not even a guess", stateOf(bash, idle, late).state === "open");
  for (const mode of ["auto", "bypassPermissions", undefined]) {
    check(`mode ${mode}: never guessed`, !mayAwaitApproval(mode, "Bash"));
  }
  check("acceptEdits asks for commands, not edits", mayAwaitApproval("acceptEdits", "Bash") && !mayAwaitApproval("acceptEdits", "Edit"));
  const failing = facts(...[1, 2, 3].flatMap((n) => [tool(`x${n}`, "Bash", n), result(`x${n}`, n, true)]));
  check("three failures in a row show", stateOf(failing, busy, at(4)).state === "failing");
  applyLines(failing, [tool("ok", "Bash", 5), result("ok", 5)]);
  check("a success ends the streak", stateOf(failing, busy, at(6)).state === "working");
  check("a finished turn is done, then just open",
    stateOf(facts(end(1)), idle, at(60)).state === "done" && stateOf(facts(end(1)), idle, at(7200)).state === "open");
  check("an interrupted turn waits for nothing",
    facts(tool("q", "AskUserQuestion"), user([{ type: "text", text: "[Request interrupted by user]" }], 1)).pending.size === 0);

  section("running sessions and leftovers");
  const runDir = path.join(root, "sessions");
  fs.mkdirSync(runDir);
  const now = Date.now();
  const checks: Record<number, ProcessCheck> = { 11: "alive", 12: "gone", 13: "gone", 14: "gone", 15: "unsure", 16: "gone" };
  const put = (pid: number, domain = "here", old = true) => {
    for (const name of [`${pid}.json`, `${pid}.abc.key`]) {
      const file = path.join(runDir, name);
      fs.writeFileSync(file, JSON.stringify({ pid, sessionId: sid(pid), status: "busy", pidDomain: domain }));
      const when = (now - (old ? 2 * LEFTOVER_AGE_MS : 1000)) / 1000;
      fs.utimesSync(file, when, when);
    }
  };
  put(11); put(12); put(13, "here", false); put(14, "container"); put(15); put(16);
  fs.writeFileSync(path.join(runDir, "16.json"), "{broken");
  const probe = (pid: number) => checks[pid];
  check("only live processes count as running", [...readRunning(runDir, probe).keys()].join() === sid(11));
  check("one leftover is removed", cleanLeftovers(runDir, now, probe) === 1);
  const left = fs.readdirSync(runDir);
  check("its status file and key are gone", !left.some((n) => n.startsWith("12.")));
  for (const [pid, why] of [[11, "alive"], [13, "too recent"], [14, "another machine or container"], [15, "unsure"], [16, "unreadable"]] as const) {
    check(`kept: ${why}`, left.includes(`${pid}.json`) && left.includes(`${pid}.abc.key`));
  }
  fs.unlinkSync(path.join(runDir, "11.json"));
  put(12);
  check("nothing is removed when no live session proves the domain", cleanLeftovers(runDir, now, probe) === 0);

  section("grouping");
  const s = (n: number, cwd: string, more: Partial<SessionEntry> = {}): SessionEntry => ({ id: sid(n), cwd, title: `s${n}`, at: n, state: "past", ...more });
  const accounts = [{ id: "A", label: "Work", uuid: "ua" }, { id: "B", label: "Home", uuid: "ub" }];
  const assignments = new Map<string, string | null>([["/w/app", "A"], ["/w/site", null], ["/w/gone", "removed"]]);
  const sessions = [s(1, "/w/app/sub", { owner: "ub" }), s(2, "/w/app", { owner: "ua", state: "needs" }), s(3, "/w/site"), s(4, "/w/new"), s(5, "/w/application"), s(6, "/w/gone")];
  const groups = groupSessions({ sessions, accounts, assignments, here: ["/w/site"], byAccount: true });
  const paths = (key: string) => groups.find((g) => g.key === key)?.projects.map((p) => p.path).sort().join() ?? "";
  check("projects are grouped by assigned account", paths("A") === "/w/app" && paths("shared") === "/w/gone,/w/site" && paths("unknown") === "/w/application,/w/new");
  check("an account without projects is there to drop one on", groups.find((g) => g.key === "B")?.projects.length === 0);
  check("with no sessions there are no groups", groupSessions({ sessions: [], accounts, assignments, here: [], byAccount: true }).length === 0);
  const app = groups[0].projects[0].sessions;
  check("a session needing the user comes first", app[0].id === sid(2));
  check("a session run on another account says which", app[1].otherAccount === "Home" && app[0].otherAccount === undefined);
  check("the open project is marked", groups.find((g) => g.key === "shared")?.projects[0].here === true);
  check("without accounts it is one list", groupSessions({ sessions, accounts, assignments, here: [], byAccount: false }).length === 1);
  check("a folder only contains real subfolders", containingFolder(["/w/app", "/w"], "/w/application") === "/w" && containingFolder(["/w/app"], "/w/application") === undefined);
  const labels = projectLabels(["/a/api", "/b/api", "/c/web"]);
  section("details");
  {
    const tool = (id: string, name: string, input: object, extra = {}) =>
      JSON.stringify({ type: "assistant", timestamp: new Date(now).toISOString(), message: { content: [{ type: "tool_use", id, name, input }] }, ...extra });
    const result = (id: string, is_error = false) => JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error }] } });
    const recent = recentTools([
      'cut off"}', tool("0", "Read", { file_path: "/a/old.ts" }), tool("1", "Read", { file_path: "/a/b.ts" }), result("1"),
      tool("2", "Bash", { command: "curl -H 'token: SECRET' x" }), result("2", true), tool("x", "Read", {}, { isSidechain: true }),
      tool("3", "Bash", { command: "TOKEN=SECRET run", description: "" }), tool("4", "WebFetch", { url: "https://me:SECRET@example.com/x?k=SECRET" }), tool("5", "mcp__easel__chart", {}),
    ]);
    check("the last tools come newest first", recent.map((t) => t.what).join("|") === "easel chart|Browse|Run a command|Run curl|Read b.ts");
    check("with their outcome", recent[3].state === "failed" && recent[4].state === "ok" && recent[0].state === "running");
    check("nothing secret from a command or address is shown", !JSON.stringify(recent).includes("SECRET"));
    const detailRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cvam-details-"));
    const sessionFile = path.join(detailRoot, "p", `${sid(1)}.jsonl`);
    const agentDir = path.join(detailRoot, "p", sid(1), "subagents");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(sessionFile, tool("1", "Read", {}) + "\n");
    const agent = (id: string, minutes: number, meta?: object) => {
      fs.writeFileSync(path.join(agentDir, `agent-${id}.jsonl`), "");
      fs.utimesSync(path.join(agentDir, `agent-${id}.jsonl`), new Date(now - minutes * 60_000), new Date(now - minutes * 60_000));
      if (meta) fs.writeFileSync(path.join(agentDir, `agent-${id}.meta.json`), JSON.stringify(meta));
    };
    check("a session without subagents has none", (await readDetails(findSessionFile(detailRoot, sid(1)) ?? "", true, now)).agents.length === 0);
    agent("a1", 1, { description: "Audit", agentType: "Explore" });
    agent("a2", 0, { description: "Look up", parentAgentId: "a1", finished: true });
    agent("a3", 60, { description: "Silent" });
    agent("a4", 2);
    for (let i = 0; i < 20; i++) agent(`old${i}`, 1000 + i, { description: "Old", finished: true });
    const seenDetails = await readDetails(sessionFile, true, now);
    check("subagents follow the one that started them", seenDetails.agents.slice(0, 2).map((a) => `${a.name}:${a.depth}`).join() === "Audit:0,Look up:1");
    check("only an unfinished, recently active one is running", seenDetails.agents.filter((a) => a.running).map((a) => a.id).join() === "a1,a4");
    check("none runs once the session ended", (await readDetails(sessionFile, false, now)).agents.every((a) => !a.running));
    check("old ones are only counted", seenDetails.agents.length === MAX_AGENTS && seenDetails.moreAgents === 24 - MAX_AGENTS);
    const loop = { name: "", at: 0, running: false, depth: 0 };
    check("agents naming each other as parent do not hang it", asTree([{ ...loop, id: "x", parent: "y" }, { ...loop, id: "y", parent: "x" }]).length === 2);
    check("a session ID is never used as a path", findSessionFile(detailRoot, "../p/x") === undefined);
    fs.rmSync(detailRoot, { recursive: true, force: true });
  }

  section("notifications");
  const claimed = new Set<string>();
  const shown: string[] = [];
  let on = true;
  const windowWith = (name: string, focused: boolean) =>
    new Notifier({ enabled: () => on, focused: () => focused, claim: (k) => !claimed.has(k) && !!claimed.add(k), show: (x) => shown.push(`${name}:${x.id}`) });
  const front = windowWith("front", true);
  const back = windowWith("back", false);
  const realTimeout = globalThis.setTimeout;
  const later: Array<() => void> = [];
  globalThis.setTimeout = ((fn: () => void) => later.push(fn)) as never;
  const tell = (...list: SessionEntry[]) => [back, front].forEach((w) => w.update(list));
  const asks = (n: number, at = n) => s(n, "/w", { state: "needs", at });
  tell(asks(1));
  check("what waits at start is not announced", shown.length === 0 && later.length === 0);
  tell(asks(1), asks(2));
  later.splice(0).forEach((fn) => fn());
  check("a new question is announced once, in the window in use", shown.join() === `front:${sid(2)}`);
  back.update([asks(3)]);
  back.update([]);
  later.splice(0).forEach((fn) => fn());
  check("one answered right away is not announced later", shown.length === 1);
  back.update([asks(4)]);
  later.splice(0).forEach((fn) => fn());
  check("without a window in use another one shows it", shown[1] === `back:${sid(4)}`);
  on = false;
  tell(asks(5));
  check("turned off, nothing is shown", shown.length === 2 && later.length === 0);
  globalThis.setTimeout = realTimeout;

  section("colors");
  const grid = ["00", "33", "66", "80", "99", "cc", "ff"];
  const all = grid.flatMap((r) => grid.flatMap((g) => grid.map((b) => `#${r}${g}${b}`)));
  check("contrast matches WCAG's extremes", Math.abs(contrast("#000000", "#ffffff") - 21) < 0.01 && contrast("#123456", "#123456") === 1);
  check("text on any fill is readable", all.every((c) => contrast(textOn(c), c) >= MIN_CONTRAST));
  check("any color is readable as text on any background", all.every((bg) => all.every((c) => contrast(readableOn(c, bg), bg) >= MIN_CONTRAST)));
  check("a readable color is left alone", readableOn("#19e3ff", "#07060d") === "#19e3ff");
  const cleaned = cleanChoices({ account: { A: "#ff2bd6", B: "red", C: 4 }, project: "x", session: { s: "#00FF00;x" }, other: {} });
  check("malformed stored colors are dropped", JSON.stringify(cleaned) === JSON.stringify({ account: { A: "#ff2bd6" }, project: {}, session: {} }));
  check("equal names get their parent", labels.get("/a/api") === "a/api" && labels.get("/c/web") === "web");
  check("only certain needs are counted", needsCount([s(1, "/", { state: "needs" }), s(2, "/", { state: "maybe" })]) === 1);

  section("folder records");
  const storage = path.join(root, "storage");
  writeWindowHint(storage, "file:///w/a%20b", { id: "A" });
  writeWindowHint(storage, "file:///w/c\nfile:///w/d", undefined);
  writeWindowHint(storage, "file:///w/x.code-workspace", { id: "A" });
  const folders = readFolderAccounts(storage);
  check("folders and the shared login are told apart", folders.get("/w/a b") === "A" && folders.get("/w/c") === null && folders.get("/w/d") === null && folders.size === 3);

  section("hand-off to another window");
  const store = path.join(root, "store");
  leaveHandoff(store, "/w/app", sid(7), now);
  check("another folder's window does not take it", claimHandoff(store, ["/w/site"], now) === undefined);
  check("the right window takes it once", claimHandoff(store, ["/w/app"], now) === sid(7) && claimHandoff(store, ["/w/app"], now) === undefined);
  leaveHandoff(store, "/w/app", sid(7), now - 3_600_000);
  check("an old one is dropped", claimHandoff(store, ["/w/app"], now) === undefined);
  leaveHandoff(store, "/w/app", "$(reboot)", now);
  check("only a session ID is accepted", claimHandoff(store, ["/w/app"], now) === undefined);

  section("one reader for all windows");
  const config = path.join(root, "claude");
  const project = path.join(config, "projects", "-w-app");
  fs.mkdirSync(path.join(project, sid(8), "subagents"), { recursive: true });
  fs.mkdirSync(path.join(config, "sessions"));
  fs.writeFileSync(path.join(project, `${sid(8)}.jsonl`), user("Hello") + "\n");
  fs.writeFileSync(path.join(project, "notes.jsonl"), user("no") + "\n");
  const scanner = new SessionScanner(path.join(config, "projects"), path.join(config, "sessions"));
  await scanner.scanAll();
  check("only session files are listed", scanner.entries().map((e) => e.title).join() === "Hello");
  fs.rmSync(path.join(project, `${sid(8)}.jsonl`));
  await scanner.scanAll();
  check("a deleted session disappears", scanner.entries().length === 0);
  fs.writeFileSync(path.join(project, `${sid(8)}.jsonl`), user("Hello") + "\n");

  const logs: string[] = [];
  const seen: Record<string, SessionEntry[]> = {};
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 50));
    return done();
  };
  const open = (name: string) => {
    const index = new SharedIndex({
      configDir: config, storeDir: path.join(root, "shared"), cleanLeftovers: () => false,
      log: (m) => logs.push(`${name}: ${m}`), onChange: (list) => (seen[name] = list),
    });
    index.start();
    return index;
  };
  const first = open("first");
  check("the first window reads the files", await until(() => seen.first?.length === 1));
  const second = open("second");
  check("the second gets the list from the first", await until(() => seen.second?.length === 1));
  fs.appendFileSync(path.join(project, `${sid(8)}.jsonl`), JSON.stringify({ type: "custom-title", customTitle: "Renamed" }) + "\n");
  check("a change reaches both", await until(() => seen.first[0].title === "Renamed" && seen.second[0].title === "Renamed"));
  check("only one window reads", logs.filter((l) => l.includes("reads the sessions")).length === 1);
  const file = path.join(root, "shared", "sessions-index.json");
  check("the list is private to the user", process.platform === "win32" || (fs.statSync(file).mode & 0o077) === 0);
  first.dispose();
  check("the other takes over when it closes", await until(() => logs.some((l) => l.startsWith("second: This window reads"))));
  second.dispose();
  fs.rmSync(root, { recursive: true, force: true });
}

main().then(finish, (e) => {
  console.error(e);
  process.exit(1);
});
