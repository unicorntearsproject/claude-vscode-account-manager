# Sessions sidebar: plan

Owner: unicorntearsproject · Status: 2.5.0 built, per-session study next · Last updated: 2026-12-30

A sidebar view that lists every Claude Code session on the machine by account and project, shows which
ones are working or need you, and moves projects between accounts. Why it lives in this extension:
[ADR 0001](../adr/0001-sessions-in-the-account-manager.md).

## 1. Findings

Checked on 2026-12-29 with Claude Code 2.1.358 on Linux, unless a line says otherwise.

### 1.1 Session files are far larger than first assumed

Claude Code writes `<config dir>/projects/<encoded cwd>/<session id>.jsonl`. Every account shares
one `projects/` folder through this extension's links. Measured on the development machine:

| | Value |
| --- | --- |
| Project folders | 73 |
| Session files | 195, 11.6 GB in total |
| Session file size | median 3.3 MB, 90th percentile 146 MB, largest 916 MB |
| Subagent files | 1,850, 4.3 GB in total |
| Listing all files with sizes | 36 ms |
| Reading the first 64 KB and last 64 KB of all 195 | 0.73 s |
| The same with the last 1 MB | 1.8 s |

**So a session file is never read whole.** The first and last 64 KB gave a project path for 195 of
195 sessions, a title for 187 and an owner for 150. Reading 1 MB found no more of these three.

### 1.2 Fields used

| Record `type` | Field | Use |
| --- | --- | --- |
| any | `cwd`, `gitBranch`, `entrypoint`, `timestamp` | Project, branch, origin, time |
| `custom-title`, `ai-title` | `customTitle`, `aiTitle` | Title; the user's own wins |
| `session-owner` | `accountUuid` | Account that ran the session |
| `user`, `assistant` | tool calls and results | Current activity, failures |
| `user` | `permissionMode` | Whether a pending tool could be waiting for approval |

- The project path comes from `cwd`. The folder name loses information (`/` and `.` both become `-`).
- All 45 sessions without an owner were written by versions older than 2.1.330.
- The format is internal and undocumented. The reader ignores unknown records and skips bad lines.

### 1.3 Claude Code records which sessions are running

`<config dir>/sessions/<pid>.json` holds `sessionId`, `cwd`, `name`, `status`, `statusUpdatedAt`, `pid`
and `procStart`. Values seen for `status`: `busy` and `idle`. This beats guessing from file times.

- **Files outlive their process:** 58 of 59 were leftovers, 7 of them still `busy`. A file counts only
  when its process exists and, on Linux, its start time equals `procStart`.
- Whether `status` has a value for "waiting for approval" is still unknown (spike S1).
- **Idle sessions often have old tool calls without a result** (seen on 2026-12-30 with 22 sessions
  running). A pending call counts only while it belongs to the session's latest message.
- The `.key` files beside them are secrets. We never open them.
- Undocumented too, so without it the view falls back to the transcript.

### 1.4 What observe-agents-do-things offers

Read at commit `7ab18d5` (2026-10-12). It is MIT licensed, and the packages we take from have no runtime dependencies.

| Upstream file | Lines | Plan |
| --- | --- | --- |
| `core/src/tail.ts` | 154 | Adapt: reads the head, the tail, then only what is appended |
| `core/src/adapters/claude-code.ts` | 471 | Adapt; add the account, `ai-title` and running status, which it does not read |
| `core/src/tools.ts`, `text.ts` | 386 | Claude half only: one-line tool descriptions |
| `core/src/status.ts` | 80 | Adapt: which pending tools could be waiting |
| `protocol/src/state.ts`, `events.ts` | 732 | Write a smaller model; keep the agent-tree logic |
| `protocol/src/attention.ts`, `activity.ts` | 239 | Adapt: "needs you" and the activity word |
| `core/src/watcher.ts` | 187 | Write our own, see below |
| Codex, server, CLI, client, demo, all of `apps/` | | Leave out, including the buddies |

Its defaults do not suit this much data:

- It reads up to 8.5 MB of every file from the last 6 hours: 20 files and 176 MB when measured. We
  read 128 KB per file.
- It checks known files every 0.75 s and rescans every project every 3 s. We watch, and poll only
  running sessions.
- It calls any tool that might need approval "waiting" after 8 s, so a long build looks like a prompt.
  Its own text says "awaiting approval or still running". See 2.3.
- It files a finished plan (`ExitPlanMode`) under planning, so a plan waiting for approval is missed.

### 1.5 Opening a session

Read from Claude Code's minified code (2.1.337), so internal:

1. URI `vscode://anthropic.claude-code/open?session=<id>`. Preferred.
2. Command `claude-vscode.editor.open(sessionId, …)`, if it exists.
3. `claude --resume <id>` in a terminal in the project's folder.

A session has to open in the window whose folder is its `cwd`. For a project that is not open, we open
the folder and leave a one-time hand-off file that the new window claims, as
`src/pendingWindows.ts` does for accounts.

### 1.6 Why a webview and not a native tree

VS Code's tree view cannot show background colors or arbitrary text colors, and both are wanted.
The cost is that keyboard navigation and screen-reader roles must be built and tested.

## 2. Design

### 2.1 What it looks like

```text
SESSIONS                              [filter] [group: account ▾]
▾ ● Work        (2 projects)              account, in its color
  ▾ account-manager                       project; hover shows the full path
      ◉ Fix the login loop    needs you   asked a question
      ● Sessions plan         editing     working
        Per-window accounts   3d · main
  ▸ website
▾ ● Personal    (5 projects)
▸   Shared login (1 project)
▸   Not known yet (3 projects)
```

- **A project appears once, under the account it is assigned to.** A session that ran on another
  account carries that account's color.
- Accounts without projects are listed, so a project can be dropped on them.
- **Not known yet** holds projects not opened since assignments became readable across windows (2.5).
- Projects are labeled with the folder's own name, plus its parent when two names collide.
- Click a session to open it. Its menu opens it in a terminal, copies the ID or sets a color.
- Subagents are hidden in the list and shown in the session's details, from the `.meta.json` Claude Code
  writes for each. A session can have hundreds, so only the 12 most recently active are read.

### 2.2 Load and memory limits

- **Separate bundle:** `dist/sessions.js` loads on first need: when the view is shown, or after startup
  if the status bar count or notifications are on. `src/bootstrap.ts` and account startup do not
  change. A failure in it is logged and disables only this view.
- **One reader:** windows that need the data compete for a lease, as usage polling does
  (`src/pollLease.ts`, with its own lease file). The holder writes `sessions-index.json` atomically,
  at most once a second, and the other windows read that. If no window needs it, nothing runs.
- **Watching:** the `projects/` folders and `sessions/`, not every subfolder. A running session's
  `subagents/` folder is watched while its details are open.
- **Bounded reads:** the first and last 64 KB per file, then only appended bytes. After a gap over
  1 MB, it starts again from the last 64 KB.
- **Privacy:** session files are only read (except the cleanup in 2.4), no network, no server. The index file has owner-only permissions and holds
  titles, paths, status and account IDs, but no messages, tool output or tokens. For an untitled
  session, the title is the first 60 characters of its first prompt. Prompts are never logged.

### 2.3 "Needs you"

| Signal | Source | Shown as | Counted in the status bar |
| --- | --- | --- | --- |
| Asked a question, or a plan awaits approval | Open `AskUserQuestion` or `ExitPlanMode` call | Needs you | Yes |
| Permission prompt | Running status, if S1 finds one | Needs you | Yes |
| Permission prompt, guessed | Pending tool that may ask, quiet for 30 s | May need you | No |
| 3 failed tools in a row | Transcript | Failing | No |
| Turn finished | Transcript, status `idle` | Done, until opened | No |

Notifications are off by default. When on, each event notifies once across all windows, using
`claimMarker` from `src/pollLease.ts`. The 30 s is *(estimate)* and will be tuned.

### 2.4 Cleaning up leftover running-session files

Claude Code leaves `sessions/<pid>.json` and its `.key` file behind when a session's process dies. The
extension removes them (owner, 2026-12-29), with the setting `sessions.cleanLeftovers`, on by default.

- A pair is removed only when its process is gone, or its PID now belongs to a process with a different
  start time, and the file has not changed for 24 hours. If either is uncertain, it stays.
- `pidDomain` must match that of a live session on this machine, because a process in a container or on
  another machine sharing the folder looks dead from here.
- `.key` files are deleted by name and never opened. Session transcripts are never touched.
- The reader that holds the lease does it once per start and logs the count.
- Where the start time cannot be read (Windows, macOS), only a missing process counts.
- Before release: confirm that resuming a session works after its leftover files are gone (S4).

### 2.5 Assignments other windows can read and change

Built in 2.4.0; how it works now is in
[per-window accounts](../per-window-accounts.md#who-decides-a-folders-account). The reasoning:

From 2.2.2 to 2.3.0, `src/windowHints.ts` kept one file per workspace with its account, but `workspaceState`
was the truth and each window rewrote its file at start. A change made from another window would have
been lost. For drag and drop:

1. The file becomes the truth. `workspaceState` is copied into it once, where no file exists.
2. "Shared login" becomes an explicit value. Before, it was a missing file, which the migration could not
   tell apart from "never recorded".
3. The file format gets version 2, with a migration from version 1.
4. An open window watches its own file and offers a reload, or reloads if `autoReloadAfterSwitch` is on.

Sessions started in a subfolder belong to the workspace folder that contains them.

### 2.6 Colors

Text and background colors per account, and per project or session, from a palette or a custom value.
Text on a background always meets WCAG AA contrast (4.5:1), computed. Choices are kept in
`globalState`; one setting, `sessions.fillRows`, picks text or background for all of them. Everything else uses VS Code's
theme colors.

### 2.7 Files

```text
src/sessions/
  index.ts        entry point of dist/sessions.js
  tail.ts         bounded and incremental reads          (adapted)
  transcript.ts   records to session facts               (adapted)
  tools.ts        one-line tool descriptions             (adapted)
  attention.ts    activity and "needs you"               (adapted)
  running.ts      sessions/<pid>.json, process check, cleanup
  model.ts        sessions, projects, account groups
  leader.ts       lease, index file, watching
  opener.ts       open here, in another window, in a terminal
src/ui/sessionsView.ts
webview/sessions/ list, keyboard, drag and drop, details
```

## 3. Releases

| Release | Scope | Done when |
| --- | --- | --- |
| **First**, done 2026-12-30 | Confirm 2.2.2 in real windows | Both windows reloaded once after their first start watch their own account and stopped re-checking. Two that were not reloaded still did, which 2.3.0 now offers to fix |
| **2.3.0**, built | Read-only list, live status, "needs you", status bar count, filter, open a session, cleanup of leftover files, keyboard and screen-reader support | Session count equals a count of the files; first list under 1.5 s on the data in 1.1 (0.73 s of it reading); account startup no slower than 2.2.2 |
| **2.4.0**, built | Assignments as files, assign by menu and by drag, colors | A project dragged in one window starts its next session on the new account in another |
| **2.5.0**, built | Session details: current activity, recent tools, subagent tree; optional notifications | The tree matches the subagent files of three real sessions |

Spikes:

- **S1** Does the running status change while a permission prompt is open? Read the file during one.
- **S2** Which window receives the URI when several are open?
- **S3** Do the URI and the command open an existing session in the panel?
- **S4** Does a session resume normally after its leftover files are removed?

S1 is read-only and uses the owner's own running agents, on a day with many windows open. The same
session records how many sessions run at once, how fast their files grow and how often the status
changes, because the figures in 1.1 were taken with one session running.

Answered on 2026-12-30 with the real Claude Code 2.1.358 in an isolated VS Code (own profile, no
network, made-up sessions):

- **S3** Yes: `claude-vscode.editor.open(<id>)` opens an existing session in the panel, in the same
  window. **S2** no longer matters, because this command is used first.
- **S4** Yes, for opening: the session had no running-session files at all and opened normally.
- 2.3.0 measured on the owner's 195 sessions: all listed, first read 0.44 s, a rescan 9 ms, 20 MB of
  memory. Its startup code loads in 9 to 12 ms (2.2.2: 12 to 17 ms).

2.4.0, same setup with two windows (2026-12-30): a project open in the first window was dragged onto
another account in the second with real mouse input. With `autoReloadAfterSwitch` on, the first
window reloaded by itself, and Claude Code watched the new account's folder from its start.

2.5.0 (2026-12-30), on the owner's 72 sessions with subagents: every count equals the files on disk and
all 44 nested subagents sit under the one that started them. Details of the largest (910
subagents) take 45 ms, where reading all of its metadata took 574 ms; the median is 4 ms. The
notification was seen in the isolated VS Code with a made-up session.

S1 is open: no permission prompt came up while sampling. Until then, prompts are only guessed.

Each release ships its tests: reader tests on made-up session files (never copies of real ones), a
stale-process test, a two-window lease test, the format migration, and a check that the main bundle does
not contain the sessions code. `THIRD_PARTY_LICENSES.md` arrives with the first adapted file, and
each adapted file names its origin.

### Tentative: an account per session

Not scheduled. It depends on the feasibility study below (owner, 2026-12-29). Two uses: two accounts
working on one project at once, and continuing a chat on another account when one reaches its limit.

The window's account stays the default; a session can override it. **First idea, dropped (see the results):** each chat runs its own
`claude` process, and Claude Code's `claudeProcessWrapper` setting starts a program of ours in its
place. That program looks up the session's account, sets `CLAUDE_CONFIG_DIR` and starts the real
`claude`. The setting is machine-scoped, so it goes in user settings, and only with consent.

**First results (2026-12-30)**, isolated VS Code, Claude Code 2.1.358, offline, made-up logins:

- **F1** Partly. The wrapper gets `--resume=<id>` for an existing session and no ID at all for a new one.
- **F5** No. With a missing wrapper program no chat starts anywhere ("Claude Code couldn't start"),
  and the setting covers every window. Uninstalling this extension could cause exactly that.
- The setting has other costs, read from Claude Code's code: with any wrapper set it drops the tools that
  read terminals, cannot delete sessions, and starts chats in the "default" permission mode.
- **A way without a wrapper works.** Claude Code reads `CLAUDE_CONFIG_DIR` each time it starts a chat.
  Setting it to another account, opening the session, and setting it back gave two chats on two
  accounts in one window; the next new chat used the window's account again.
- **F2** Looks good so far: 0 extra login checks in the 75 s after the switch. Made-up logins may not
  trigger everything real ones do.

So the wrapper is dropped in favor of the short switch. Its known limits: a chat whose process restarts (a
window reload, for example) comes back on the window's account unless this extension opens it again,
and a chat started by hand in the same moment would get the other account.

Still open are F2 with real logins, F3 and F4. They need two real accounts and the owner's go-ahead.

The study's questions:

- **F1** Does the wrapper receive the session ID when a chat is resumed, and what does it get for a new one?
- **F2** Do two chats on two accounts in one window stay signed in, without the login re-check loop? The
  panel watches one login per window, which caused the loop fixed in 2.2.2.
- **F3** What do the panel's account and usage displays show for a chat on the other account?
- **F4** Does a chat continue with its history after it is restarted on another account?
- **F5** If the wrapper fails or its lookup finds nothing, does the chat still start on the window's account?

| Outcome | What we build |
| --- | --- |
| F2, F3 and F4 pass | "Run this session as…" and "New session as…" by the short switch, off by default |
| F2 fails | "Continue in terminal as…" only: `claude --resume <id>` with that account's folder |
| Only F3 fails | As above, with the session's real account shown in our sidebar |
| F4 fails | "New session as…" only |

## 4. Risks

| Risk | Mitigation |
| --- | --- |
| Account startup gets slower and the login loop returns | Separate bundle, a test that enforces it, startup time compared with 2.2.2 |
| Claude Code changes its files | Tolerant reader; running status is optional; the view says so when nothing can be read |
| Disk and CPU load from many windows and huge files | One reader, bounded reads, nothing runs unless needed |
| "Needs you" is wrong | Only certain signals are counted; guesses are labeled as such |
| Changing where assignments live breaks per-window accounts | Kept out of 2.3.0; versioned migration with tests |
| Reassigning a project that is open elsewhere | That window asks before it reloads; its running session keeps the old account until then |

## 5. Defaults in use

| Question | Default |
| --- | --- |
| Grouping | By account, with a toggle to a flat project list |
| Project not open: new window or this one? | New window, with a setting |
| Sidebar on by default? | Yes, below Accounts, with a setting to turn it off |
| Look | Own neon theme from the owner's design system, on by default (owner, 2026-12-30) |
| Observe Agents' buddies | Left out (owner, 2026-12-29) |
| VS Code's Agents view | Not planned; its API is closed to Marketplace extensions |
