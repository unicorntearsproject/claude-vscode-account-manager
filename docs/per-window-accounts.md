# Per-window accounts: design notes

## Why the first design never worked

The original "independent window" wrote a `.code-workspace` file with
`claudeCode.environmentVariables = [{ CLAUDE_CONFIG_DIR: <dir> }]`. Claude Code declares that
setting `"scope": "machine"`. VS Code only takes machine-scoped settings from user (or remote)
settings and ignores them in workspace files, so the new window silently kept the shared login.
`claudeCode.claudeProcessWrapper` is machine-scoped too.

## How it works now

Each window has its own extension host process, and this extension and Claude Code run in it
together, so they share `process.env`. Claude Code reads `process.env.CLAUDE_CONFIG_DIR` whenever
it starts a session and hands its environment to the `claude` process. `WindowAccount`
(`src/windowAccount.ts`) sets that variable for the window's account:

1. The variable is set while the extension's code loads (`src/bootstrap.ts`, `src/earlyAccount.ts`),
   and the rest of the account is applied synchronously at the top of `activate`. Load time matters:
   Claude Code picks the `.claude.json` whose login it watches once, in its own `activate`, and a
   restored Claude panel activates it before `"*"` extensions. Watching the shared file while its
   sessions use the window's account made every tab re-check the login once a minute (fixed in
   2.2.2). So this extension also lists Claude Code's early activation events: VS Code loads the
   code of all extensions waiting for an event before it activates them. Measured with dummy
   extensions in VS Code 1.139.1 (2026-12-29), the variable was set in time in 5 of 5 starts at load,
   0 of 5 from `activate` on the same event, and 0 of 2 from `"*"`. This order is VS Code's current
   behavior, not a documented guarantee.
   No extension context exists at load, so the account comes from a small file per workspace in
   `<globalStorage>/window-accounts/` (see "Who decides a folder's account"), and the storage path
   from `VSCODE_CODE_CACHE_PATH`. If either is missing, the account is applied at activation.
2. The account is remembered per workspace, because a reload restarts the host and
   the variable is gone. A window without a folder has no workspace to remember it in, so the choice
   travels as a *pending assignment*: one file per promise in `<globalStorage>/pending-windows/`.
   A window claims one by renaming the file (only one claimant can win, so "Open all" gives each
   new window its own account), and only if its extension host started after the file was written
   (windows restored at startup never take one) and, for empty-window promises, only while it has
   no folder. An assigned empty window also leaves a 20-second promise when its host stops, so
   opening a folder in it (which restarts the host) carries the account over; the claimed account is
   then recorded for the new workspace.
   With `restoreAccountOnReopen` off, a folder that is opened again starts on the shared login
   (its account stays remembered). A reload still keeps the account: the stopping host writes a
   `window-exit` marker in the workspace's storage, and a host that starts within 15 seconds of it
   counts as a reload.
3. Switch prepares the account's config dir (newest login, under Claude Code's refresh lock),
   assigns the window and asks for a reload. It never rewrites the shared `~/.claude` login.
4. A window that was never assigned keeps the shared login, as before.
5. Terminals are separate processes: the assignment is also put in
   `environmentVariableCollection`, so `claude` in the window's terminal uses the same account.

## Keeping token chains whole

Claude Code rotates the single-use refresh token in whichever config dir it runs in, so an account
whose login sits in two dirs (its own folder and the shared one) would fork its chain:

- Switch to an account that already owns the shared login assigns the window to the shared login
  instead of copying it.
- A window refuses to start on an account another live window uses (the lease registry) and says so.
- `CredentialSync.propagate` writes the newest generation to every dir holding the account, after
  each change of a watched login (the window's and the shared one), on focus and at start. Writes are
  compare-and-swap, retried, and failures are reported.
- A login found in a folder is only imported into a profile when it is that account's (known token
  chain, or the account identity matches); a login of another account is left out and replaced.
- "Log in" in an assigned window adds a saved account in a fresh folder instead of writing into the
  window's own.
- Config locks report when they were taken over meanwhile (`compromised`), stale locks are taken over
  with an atomic rename, and the storage lock has a heartbeat.

## What is shared

An account's config dir (`<globalStorage>/account-configs/<id>`) links every top-level entry of the
shared dir (`~/.claude`) except `.credentials.json`, refresh locks and `.claude.json`
(`src/sharedConfig.ts`). New entries are linked at each window start. A real file or folder the
account dir already has is left alone (it is not shared). Links that cannot be made (Windows without
Developer Mode) are reported. MCP sign-ins live in the login file, so they are per account.

## `.claude.json`: the options

`.claude.json` holds the cached account identity (`oauthAccount`: email, organization) next to
things worth sharing (MCP servers, trusted folders, onboarding state), and Claude Code rewrites it
all the time. Sharing it whole would show the wrong identity in one of two windows.

1. **Symlink it and fix the identity.** Everything is shared live, but the cached `oauthAccount` is
   wrong for one of the windows. Rejected.
2. **Per-account copy, kept in sync live** in both directions except `oauthAccount`.
   The best result, and the fallback if option 3 turns out to be a problem, but merging a file that
   Claude Code is rewriting needs file watching and care to avoid losing writes.
3. **Per-account copy, synced at window start and exit.** *Implemented.*

Option 3 in detail:

- **Start:** the account's file is the shared file with the account's own `oauthAccount`.
- **Account-specific keys** (plan, usage, feature flags, model access and other `*Cache`/`cached*`
  keys, `oauthAccount`; see `isAccountSpecificKey`) stay in the account's own file and are never
  merged into the shared one.
- **Out:** at exit, on losing focus and every five minutes, under a lock shared by windows and with a
  re-check just before writing, a three-way merge applies only what the
  window changed since its last sync (the base) to the current shared file, down to individual
  fields of a project entry. Other windows' changes survive, and the shared `oauthAccount`
  is never overwritten. An unreadable shared file is left alone and retried.
- **Known limits:** changes made in one window reach another when that window next starts, not live;
  a window killed hard loses up to five minutes of its changes; two windows that change the very same
  field differently end with the last merge.

If any of that causes trouble, move to option 2.

## Account folders

Profile ids are UUIDs and are checked wherever they become folder names (a restored backup cannot
smuggle in a path). Removing a profile deletes its folder (a live refresh token) unless a window
still runs on it, and at start the extension removes folders of removed accounts and old leftovers
(temp files, logins moved aside).

## What was checked in real windows

On 2026-12-30, in the owner's windows: the chat panel runs on the window's account, and Claude Code
watches that account's `.claude.json` from the second start of a folder on. On a folder's first start
there is no record to read at load time, so Claude Code may watch the shared login until the next
reload; the extension then offers that reload.

## Who decides a folder's account

`<globalStorage>/window-accounts/` holds one file per workspace: `{version, workspace, id, exitedAt?}`.
`id: null` is the shared login, which differs from a missing file (nothing known yet).

- **Version 2** (since 2.4.0) is the truth, so any window can change any folder's account.
  `workspaceState` only follows it.
- **Version 1** (2.2.2 and 2.3.0) was a copy of `workspaceState`. While a file is missing or version 1,
  `workspaceState` still decides, and the folder's next start writes version 2.
- An open window watches its own file. When another window changes it, it offers a reload, or reloads
  if `autoReloadAfterSwitch` is on. When a window closes it reads the file again before stamping it, so
  it does not undo such a change.
- Assigning a folder also changes recorded workspaces made of several folders that include it. A
  `.code-workspace` file has its own record and is not changed.
- A window still running 2.3.0 writes version 1 from its own memory when it closes, which undoes a
  change made meanwhile. Reloading every window once after the update avoids that.
