// The Sessions view: accounts, their projects and sessions as an ARIA tree. The extension sends
// the grouped list; this page only draws it, filters it and reports clicks.
import { isLive } from "../src/sessions/model";
import { paint, pickColor } from "./sessionColors";

const FIRST_ROWS = 6;
const vscode = acquireVsCodeApi();
const byId = (id) => document.getElementById(id);
const tree = byId("tree");
const saved = vscode.getState() || {};
/** Rows the user opened or closed; anything else follows the default. */
const toggled = new Map(saved.toggled || []);
const showAll = new Set();
let liveOnly = saved.liveOnly === true;
let state = { groups: [], loading: true, byAccount: true };
let focusKey;
/** Path of the project being dragged. Redrawing would end the drag, so that waits. */
let dragged;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function ago(at) {
  const minutes = Math.max(0, Math.floor((Date.now() - at) / 60000));
  if (!at) return "";
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

const save = () => vscode.setState({ toggled: [...toggled].slice(-300), liveOnly });
const isOpen = (key, fallback) => (toggled.has(key) ? toggled.get(key) : fallback);

function setOpen(key, open) {
  toggled.delete(key); // re-added last, so the oldest choices are the ones dropped
  toggled.set(key, open);
  save();
  render();
}

function row(level, key, className, label) {
  const node = el("div", `row ${className}`);
  node.setAttribute("role", "treeitem");
  node.setAttribute("aria-level", String(level));
  node.setAttribute("aria-label", label);
  node.dataset.key = key;
  node.tabIndex = -1;
  return node;
}

function branch(level, key, className, label, open) {
  const node = row(level, key, className, label);
  node.setAttribute("aria-expanded", String(open));
  node.append(el("span", "twist"));
  node.addEventListener("click", () => setOpen(key, node.getAttribute("aria-expanded") !== "true"));
  return node;
}

function counts(sessions) {
  const box = el("span", "counts");
  const needs = sessions.filter((s) => s.state === "needs").length;
  const live = sessions.filter((s) => isLive(s.state)).length;
  if (needs) box.append(el("span", "count needs", String(needs)));
  if (live) box.append(el("span", "count live", String(live)));
  return box;
}

/** The buttons a row shows while it is hovered or focused. */
function actions(list) {
  const box = el("span", "actions");
  for (const [glyph, label, run] of list) {
    const button = el("button", "act", glyph);
    button.title = label;
    button.setAttribute("aria-label", label);
    button.tabIndex = -1;
    button.addEventListener("click", (e) => {
      e.stopPropagation();
      run(button);
    });
    box.append(button);
  }
  return box;
}

const colorOf = (kind, key) => state.colors?.[kind]?.[key];

function colorAction(kind, key, name) {
  const refocus = (yes) => yes && tree.querySelector('.row[tabindex="0"]')?.focus();
  const pick = (color) => vscode.postMessage({ type: "color", kind, key, color });
  return ["◐", "Color", (button) => pickColor(button, name, colorOf(kind, key), pick, refocus)];
}

/** Dropping a project anywhere in an account's part of the list gives it that account. */
function dropTarget(node, group) {
  if (!state.byAccount || group.key === "unknown") return;
  node.dataset.group = group.key;
  const mark = (on) => {
    for (const r of tree.children) r.classList.toggle("drop", on && r.dataset.group === group.key);
  };
  const accepts = () => dragged !== undefined && !group.projects.some((p) => p.path === dragged);
  node.addEventListener("dragover", (e) => {
    if (!accepts()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    mark(true);
  });
  node.addEventListener("dragleave", () => mark(false));
  node.addEventListener("drop", (e) => {
    if (!accepts()) return;
    e.preventDefault();
    mark(false);
    vscode.postMessage({ type: "assign", project: dragged, account: group.key });
  });
}

function draggable(node, project) {
  node.draggable = true;
  node.addEventListener("dragstart", (e) => {
    dragged = project.path;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", project.label);
  });
  node.addEventListener("dragend", () => {
    dragged = undefined;
    render();
  });
}

function sessionRow(session, level) {
  const when = ago(session.at);
  const what = isLive(session.state) && session.detail ? session.detail : when;
  const spoken = [session.title, session.detail, when && `${when} ago`, session.otherAccount && `ran on ${session.otherAccount}`];
  const node = row(level, `s:${session.id}`, `session is-${session.state}`, spoken.filter(Boolean).join(", "));
  node.title = [session.title, session.branch && `Branch: ${session.branch}`, session.otherAccount && `Ran on ${session.otherAccount}`, session.cwd]
    .filter(Boolean)
    .join("\n");
  node.append(el("span", "dot"), el("span", "title", session.title));
  if (session.otherAccount) node.append(el("span", "other", "⇄"));
  node.append(el("span", "what", what));
  const post = (type) => () => vscode.postMessage({ type, id: session.id });
  node.append(
    actions([
      [">_", "Open in a terminal", post("terminal")],
      ["#", "Copy the session ID", post("copyId")],
      colorAction("session", session.id, session.title),
    ])
  );
  paint(node, node.querySelector(".title"), colorOf("session", session.id), state.fill);
  node.addEventListener("click", () => vscode.postMessage({ type: "open", id: session.id }));
  return node;
}

function visibleGroups(filtering) {
  const words = byId("filter").value.toLowerCase().split(/\s+/).filter(Boolean);
  const keep = (s, p) => {
    if (liveOnly && !isLive(s.state)) return false;
    const text = `${s.title} ${p.label} ${s.branch || ""}`.toLowerCase();
    return words.every((w) => text.includes(w));
  };
  return state.groups
    .map((g) => ({
      ...g,
      projects: g.projects.map((p) => ({ ...p, sessions: p.sessions.filter((s) => keep(s, p)) })).filter((p) => p.sessions.length),
    }))
    .filter((g) => g.projects.length || !filtering);
}

function render() {
  if (dragged !== undefined) return;
  const filtering = byId("filter").value.trim() !== "" || liveOnly;
  const groups = visibleGroups(filtering);
  const hadFocus = tree.contains(document.activeElement);
  const rows = [];
  for (const group of groups) {
    const base = state.byAccount ? 1 : 0;
    const all = group.projects.flatMap((p) => p.sessions);
    let groupOpen = true;
    if (state.byAccount) {
      const key = `g:${group.key}`;
      groupOpen = isOpen(key, true);
      const node = branch(1, key, "group", `Account ${group.label}, ${group.projects.length} projects`, groupOpen);
      if (group.hue !== undefined) node.style.setProperty("--hue", String(group.hue));
      node.classList.toggle("colored", group.hue !== undefined);
      node.append(el("span", "name", group.label), counts(all), actions([colorAction("account", group.key, group.label)]));
      paint(node, node.querySelector(".name"), colorOf("account", group.key), state.fill);
      dropTarget(node, group);
      rows.push(node);
    }
    if (!groupOpen) continue;
    for (const project of group.projects) {
      const key = `p:${project.path}`;
      const open = isOpen(key, filtering || project.here || project.sessions.some((s) => isLive(s.state)));
      const node = branch(base + 1, key, `project${project.here ? " here" : ""}`, `Project ${project.label}, ${project.sessions.length} sessions`, open);
      node.title = project.path + (project.here ? "\nOpen in this window" : "");
      node.append(el("span", "name", project.label), counts(project.sessions));
      node.append(
        actions([
          ["⇄", "Change the account", () => vscode.postMessage({ type: "pickAccount", project: project.path })],
          colorAction("project", project.path, project.label),
        ])
      );
      paint(node, node.querySelector(".name"), colorOf("project", project.path), state.fill);
      if (state.byAccount) draggable(node, project);
      dropTarget(node, group);
      rows.push(node);
      if (!open) continue;
      const limit = showAll.has(key) ? Infinity : Math.max(FIRST_ROWS, project.sessions.filter((s) => isLive(s.state)).length);
      for (const session of project.sessions.slice(0, limit)) {
        const node = sessionRow(session, base + 2);
        dropTarget(node, group);
        rows.push(node);
      }
      if (project.sessions.length > limit) {
        const more = row(base + 2, `m:${project.path}`, "more", `Show ${project.sessions.length - limit} more sessions`);
        more.append(el("span", "title", `+ ${project.sessions.length - limit} more`));
        more.addEventListener("click", () => {
          showAll.add(key);
          focusKey = `s:${project.sessions[limit].id}`;
          render();
        });
        rows.push(more);
      }
    }
  }
  tree.replaceChildren(...rows);
  const current = rows.find((r) => r.dataset.key === focusKey) || rows[0];
  if (current) {
    makeCurrent(current);
    if (hadFocus) current.focus();
  }
  summarize(groups);
}

function summarize(groups) {
  const sessions = state.groups.flatMap((g) => g.projects.flatMap((p) => p.sessions));
  const count = (...states) => sessions.filter((s) => states.includes(s.state)).length;
  const needs = count("needs");
  const bits = [el("span", "stat working", `${count("working", "failing", "maybe")} working`), el("span", "stat", `${count("open", "done")} idle`)];
  if (needs) bits.unshift(el("span", "stat needs", `${needs} need${needs === 1 ? "s" : ""} you`));
  byId("summary").replaceChildren(...(sessions.length ? bits : []));
  const empty = byId("empty");
  empty.classList.toggle("hidden", groups.length > 0);
  empty.textContent = state.loading ? "Reading sessions…" : sessions.length ? "No sessions match." : "No Claude Code sessions found yet.";
  const live = byId("live");
  live.setAttribute("aria-pressed", String(liveOnly));
  byId("group").setAttribute("aria-pressed", String(state.byAccount));
}

/** One row at a time is in the tab order, followed by its buttons. */
function makeCurrent(node) {
  for (const n of tree.querySelectorAll('[tabindex="0"]')) n.tabIndex = -1;
  node.tabIndex = 0;
  for (const button of node.querySelectorAll(".act")) button.tabIndex = 0;
}

function moveFocus(node) {
  if (!node) return;
  makeCurrent(node);
  focusKey = node.dataset.key;
  node.focus();
}

tree.addEventListener("focusin", (e) => {
  const node = e.target.closest(".row");
  if (!node) return;
  focusKey = node.dataset.key;
  makeCurrent(node);
});

tree.addEventListener("keydown", (e) => {
  const node = e.target.closest(".row");
  if (!node) return;
  const rows = [...tree.children];
  const at = rows.indexOf(node);
  const open = node.getAttribute("aria-expanded");
  const level = Number(node.getAttribute("aria-level"));
  switch (e.key) {
    case "ArrowDown":
      moveFocus(rows[at + 1]);
      break;
    case "ArrowUp":
      moveFocus(rows[at - 1]);
      break;
    case "Home":
      moveFocus(rows[0]);
      break;
    case "End":
      moveFocus(rows[rows.length - 1]);
      break;
    case "ArrowRight":
      if (open === "false") setOpen(node.dataset.key, true);
      else if (open === "true") moveFocus(rows[at + 1]);
      else node.querySelector(".act")?.focus();
      break;
    case "ArrowLeft":
      if (e.target !== node) node.focus();
      else if (open === "true") setOpen(node.dataset.key, false);
      else moveFocus(rows.slice(0, at).reverse().find((r) => Number(r.getAttribute("aria-level")) < level));
      break;
    case "Enter":
    case " ":
      if (e.target !== node) return; // a button in the row handles its own keys
      node.click();
      break;
    default:
      return;
  }
  e.preventDefault();
});

byId("filter").addEventListener("input", render);
byId("live").addEventListener("click", () => {
  liveOnly = !liveOnly;
  save();
  render();
});
byId("group").addEventListener("click", () => vscode.postMessage({ type: "groupBy", byAccount: !state.byAccount }));
window.addEventListener("message", (e) => {
  if (e.data?.type !== "state") return;
  state = e.data;
  render();
});
setInterval(render, 60000); // "5m" goes stale
vscode.postMessage({ type: "ready" });
