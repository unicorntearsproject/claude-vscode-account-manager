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

1. The extension activates at startup (`"*"`), before Claude Code's `onStartupFinished`, and
   applies the window's account synchronously at the top of `activate`.
2. The account is remembered per workspace (`workspaceState`), because a reload restarts the host and
   the variable is gone. A window without a folder has no workspace to remember it in: Switch hands
   the choice to the reload it asks for (a short-lived `globalState` record, also used by "Open in
   new window").
3. Switch prepares the account's config dir (newest login, under Claude Code's refresh lock),
   assigns the window and asks for a reload. It never rewrites the shared `~/.claude` login.
4. A window that was never assigned keeps the shared login, as before.

## What is shared

An account's config dir (`<globalStorage>/account-configs/<id>`) links every top-level entry of the
shared dir (`~/.claude`) except `.credentials.json`, refresh locks and `.claude.json`
(`src/sharedConfig.ts`). New entries are linked at each window start. A real file or folder the
account dir already has is left alone (it is not shared).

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
- **Out:** at exit, on losing focus and every five minutes, a three-way merge applies only what the
  window changed since its last sync (the base) to the current shared file, down to individual
  fields of a project entry. Other windows' changes survive, and the shared `oauthAccount`
  is never overwritten. An unreadable shared file is left alone and retried.
- **Known limits:** changes made in one window reach another when that window next starts, not live;
  a window killed hard loses up to five minutes of its changes; two windows that change the very same
  field differently end with the last merge.

If any of that causes trouble, move to option 2.

## Not tested against a real VS Code window yet

The unit tests cover linking, the merge and the switch logic. That Claude Code's chat panel picks the
variable up in a live window follows from reading its code (it builds the `claude` environment from
`process.env` at spawn), but should be confirmed in an actual window.
