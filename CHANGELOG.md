# Changelog

## 2.5.0

- **Session details**: a session's ≡ button (or the Right key) shows its subagents, with the ones they
  started, and its last five tools. Commands show only their description or program name.
- **Notifications** when a session asks you something or has a plan to approve, shown by one window
  with a button to open the session. Off by default (`sessions.notify`).

## 2.4.0

- **Give any project another account from the Sessions view**: drag it onto the account, or use its
  ⇄ button. If the project is open in another window, that window offers the reload it needs (or
  reloads by itself with `autoReloadAfterSwitch`). Projects can also go back to the shared login.
- **Colors** for accounts, projects and sessions, from a palette or your own. `sessions.fillRows`
  shows them as the background instead of the text. The text always stays readable.
- Accounts without projects are listed too, so a project can be dropped on them.
- A folder's account is now kept in a file that all windows share. Existing choices are taken over
  when a folder is next opened. Reload windows that still run an older version: until then they can
  write their own choice back when they close.
- Keyboard: Tab reaches a row's buttons.

## 2.3.0

- New **Sessions** view: every Claude Code session on this computer by account and project, with what
  each one is doing now and which ones wait for an answer from you. Click one to open it, in this
  window or in its project's own. It can be filtered, limited to running sessions, and used with the
  keyboard alone.
- The status bar shows how many sessions need you.
- New neon look for all of the extension's pages. Turn off `neonTheme` to follow your VS Code theme,
  or `neonEffects` for no motion.
- Status files and keys that Claude Code leaves behind when a session's process dies are removed a
  day later. `sessions.cleanLeftovers` turns this off.
- A folder's first start on its own account now offers the one reload it needs, instead of
  leaving Claude Code re-checking the login until you happen to reload.

## 2.2.2

- Fixed Claude Code re-checking the login about once a minute in every open tab (each check also
  left an empty temp folder behind). When a window reopened with a Claude panel, Claude Code started
  before the window's account was set, watched the shared login, and took the difference for an
  account change. The account is now set while the extension's code loads, before Claude Code
  starts. The first start after updating only records each folder's account; the fix applies from
  the next reload of that window.

## 2.2.1

- Removed the "Claude Code started before this window's account was applied" warning that appeared
  every time a project opened. Claude Code reads the account when it starts a session, not when it
  activates, so the account was applied anyway.

## 2.2.0

- **Reopen folders on their last account** (`claudeVscodeAccountManager.restoreAccountOnReopen`,
  on by default, also in the settings page under "Switching accounts"). A folder or workspace that
  is opened again uses the account its window had last, as before. Turned off, it starts on the
  shared Claude Code login instead; reloads still keep the window's account.

## 2.1.1

- Fixed Firefox (or any host browser) crashing at once when a sign-in was started from VS Code
  installed as a snap. The snap's own library paths leaked into the browser's environment. The
  extension now starts the browser, and the `claude auth login` terminal, without them.

## 2.1.0

- **Browser for sign-in** (`claudeVscodeAccountManager.browserCommand`, also in the settings page).
  Set it to a browser program (for example `librewolf`) when the system default browser fails to
  start from VS Code. It is used for the extension's own sign-in and passed to the Claude CLI as
  `$BROWSER` for terminal logins. The sign-in notification now has a **Copy link** button.
- Fixed (2.0.1 changes, released here): a window just switched to an account no longer falls back
  to the shared login with a false "in use in another window" warning, and several windows may
  use the same account.

## 2.0.0

**Breaking: the extension ID changed, and your data does not carry over.** The extension is now
`unicorntearsproject.claude-vscode-account-manager`. VS Code keeps saved accounts, tokens and
settings per extension ID, so a fresh install starts empty and there is no automatic import. Before
uninstalling the old extension, run **Back up account list** in it; then run **Restore account list
from backup** here (backups made by the old extension can still be restored). Uninstall the old
extension so only one runs.

- **Audit fixes** (docs/audits/2026-11-29-audit.md). Token chains no longer fork between a window's
  folder and the shared login (newest token written to every copy, foreign logins never imported,
  Switch uses the shared login when the account already owns it). Terminals follow the window's
  account, and Log in in such a window adds an account instead of replacing one. Account-specific
  `.claude.json` keys stay per account and the merge is locked. Handing an account to new or empty
  windows is per window and survives opening a folder. Profiles are stored one key each, so windows
  stop overwriting each other. One window polls usage for all (lease), with timeouts, `Retry-After`
  and shared reset notices. Restoring a backup can no longer write outside the storage folder or
  replace a working login. Removing a profile deletes its folder and login.
- **Security hardening.** `claudeCommand`, `credentialsPath`, `sayHiModel` and `sayHiPrompt` are now
  machine-scoped, so a workspace's `.vscode/settings.json` cannot set them, and they are listed as
  restricted for untrusted workspaces. Say Hi runs `claude -p` in a neutral empty folder instead of
  your workspace, and arguments passed through `cmd.exe` on Windows are quoted correctly (a `%` or `"`
  is refused) and passed verbatim.
- **Backups.** Passwords must have at least 12 characters (the ZIP format's key derivation is fixed
  at 1000 PBKDF2 iterations, so the password is the protection). Restoring validates each account:
  profile ids must be UUIDs (otherwise a new one is made) and credentials must have the expected shape.
- The PowerShell terminal gets the call operator for a quoted `claude` path, so **Log in from
  terminal** works with a path containing spaces.
- **Undo last switch** is now in the **⋯** menu of the window's active account.
- Smaller package: README-only videos and GIFs are no longer shipped in the `.vsix`.
- CI: a workflow runs type-check and tests on every push and pull request (Ubuntu and Windows); the
  publish workflow no longer retries failing tests.
- The window picker says "new window" and no longer offers the current account.
- README: "How it works" describes the current design; the "one window per project" claim is corrected.
- The About sheet and README credit Muhammet Turşak (tursoft) for the redesigned panel, analytics,
  calendar, proposals, tags, automatic switching and settings panel.

### Per-window accounts and the rename

- **One account per window, done properly.** Switch now changes only the window you use it in. The
  extension sets `CLAUDE_CONFIG_DIR` in that window's own extension host, where Claude Code reads it,
  so the chat panel of each window runs on its own account. The old "independent window" used a
  workspace setting, `claudeCode.environmentVariables`, which Claude Code declares machine-scoped, so
  VS Code ignored it and every window kept the shared login.
- A window's config folder links to the shared one except for the login; `.claude.json` is a
  per-account copy merged back into the shared file (design notes in docs/per-window-accounts.md).
- The extension now activates at startup, so the account is in place before Claude Code starts.
- **Open in new window** opens an empty window already on the chosen account.
- Undo restores the window's previous account. Automatic switching is off by default.
- **Renamed to Claude VSCode Account Manager.** The package is `claude-vscode-account-manager`, and
  commands, settings and storage keys use the `claudeVscodeAccountManager.` prefix, so saved accounts
  and settings of the old name are not shared: make a backup there and restore it here (backups
  made by the old name can still be restored). Uninstall the old extension so only one runs.
- Removed the sidebar ad and its assets, the self-authored security report, the author's contact details and links, and code that
  became dead (the old switch-by-rewriting-the-shared-login path and its undo backup).
- Page security nonces now come from `crypto.randomBytes` instead of `Math.random`.

## 1.1.3

Last release of [tursoft/account-manager-for-claude](https://github.com/tursoft/account-manager-for-claude)
before this project took over (it continues from that project's `fix/settings-save-error` branch).

- **Automatic switching:** when the active account's 5-hour limit reaches a threshold, the next
  accounts are proposed with a countdown, then the best one takes over (off by default).
- **Settings panel** with every setting grouped by topic, saved to user settings as you change it.
- **Exclude from proposals** for accounts used elsewhere, and **tags** shown as colored badges.
- Publishing moved to GitHub Actions with Marketplace Trusted Publishing.

## 1.0.0 to 1.1.2

Releases of the same upstream project; its history does not break these down further.

- 1.0.0: renamed to **Account Manager for Claude** with a new ID prefix (`accountManagerForClaude.`)
  and logo, and polished panel branding.
- Usage requests to Anthropic are sent one at a time with a pause (`requestDelaySeconds`).
- Empty panel offers a single **Add account**; **Restore** became a link.
- macOS: Claude Code's login in the Keychain is supported (1.0.7).
- An advertising banner was added to the panel (removed again in this project's 2.0.0 line).

## 0.3.1

First release of the [tursoft/account-manager-for-claude](https://github.com/tursoft/account-manager-for-claude)
line, started from
[KrzysztofZander/claude-account-switcher](https://github.com/KrzysztofZander/claude-account-switcher)
by Muhammet Turşak (tursoft).

- Renamed the extension to **Account Manager for Claude**; commands and settings now
  use the `accountManagerForClaude.` prefix (profiles from the original extension are not shared).
- Redesigned, compact accounts panel: one-line usage bars with reset times beside them, a status
  dot for the active account, a **⋯** menu per account instead of a row of buttons, **Switch** and
  **Refresh** buttons next to it, and the time of the last update under the account's icon.
- Drag and drop (or **Move up / Move down**) to reorder accounts; the order is remembered.
- Text filter plus **All / Available / Limited** filter, with a button to clear filters.
- Filter by plan (account type) and by model-specific limits, e.g. only accounts with (or
  without) a Fable limit.
- Sort accounts by your custom order, availability (available first, then soonest to become
  available), most usage left, soonest reset, soonest Fable reset, plan, or name. Drag and drop applies
  to the custom order.
- Shows the current Claude Code session at the bottom when it is not saved yet (with **Save to
  account list**), or states that no account is logged in.
- New accounts are saved under their email automatically, with a **Rename** shortcut, instead
  of asking for a name first.
- Password-protected (AES-256 ZIP) backup and restore of the account list, including the panel's
  sort and filter choices and the extension settings. Backup names carry a timestamp.
- Notifications when a used-up session, weekly, or model-specific weekly limit becomes available
  again; a re-check is scheduled at each limit's reset time.
- `autoRefresh` setting to turn regular checks on or off; the polling interval can now go down to
  60 seconds.
- About sheet with author and fork information.
- Double-click an account's name to copy it (in the panel and the availability calendar).
- **Propose** / **Propose for Fable** list the three best other accounts for a limit, most urgent
  first (capacity that resets soonest), each with its limit bar, a one-sentence reason, and a Switch
  button; the next accounts are proposed automatically when the active account's limit runs out.
- The account icon shows the limit state: green while a limit is left, orange once one is used up,
  gray when usage is unknown or the login expired.
- Account names are green while the 5h limit has room and red once the 5h limit or a weekly limit
  (the general one or a model's, such as Fable) is used up. The usage bars and the status bar keep
  their thresholds from `warnThresholdPercent`.
- The reset time of a limit that is used up is colored: yellow under 10 minutes, orange under an
  hour, red beyond a day (gray while some limit is left). Relative times now update every 30 seconds.
- Optional usage history (collected every minute by default, kept 90 days, stored locally) and a
  **Usage analytics** page with per-limit charts over selectable ranges, accounts, chart types,
  and used % or available % of each limit (bar charts by default, colored by level; charts fold
  up to a header sparkline), plus capacity-utilization figures and charts, also grouped by weekday,
  hour of day, week, or month (used
  capacity over the capacity each 5h or weekly cycle offered) for the selected accounts and period.
- **Availability calendar**: a week or day timeline per account with an overall lane and a lane per
  limit (5h, weekly, Fable), past from history and future projected from reset times, plus a
  "right now" card per account. It has the accounts panel's filters and sort orders, starting from
  the panel's current choices, and accounts can be reordered by drag and drop in custom order.
- The view title shows **Usage analytics**, **Availability calendar**, and **Refresh** (which reloads
  the account list, the current login, and all limits); every other action is in its **⋯** menu.

## 0.3.0

Fixes saved accounts and Claude Code itself repeatedly needing reauthorization.

- Token refreshes now take Claude Code's own refresh locks (`<configDir>/.oauth_refresh.lock`
  and the legacy `<configDir>.lock`) instead of a private lock in the temp directory, so Claude
  Code waits for the extension and adopts its rotation instead of spending the same single-use
  refresh token.
- Every rotation is written back (compare-and-swap) to all local credential files holding the
  login, and the newest generation across the vault, `~/.claude` and isolated config dirs is
  always used.
- Switching first saves the outgoing account's latest rotation under the lock. Previously a
  rotation made by Claude Code after the last poll was lost on switch, leaving the profile with a
  spent token.
- Undo restores the newest token generation of the previous profile instead of the raw `.bak`
  copy, which could contain an already rotated refresh token.
- Accounts are identified by Claude account id via `/api/oauth/profile` (no CLI needed), so a
  fully rotated login is still recognized. Team members sharing one organization and one person
  in several organizations are no longer confused with each other.
- Watches `.credentials.json` and imports Claude Code's rotations immediately.
- Switching also replaces `organizationUuid` in `.credentials.json` and `oauthAccount` in
  `.claude.json`, which previously kept the previous account's values.
- A refresh token rejected with `invalid_grant` is never sent again; the profile recovers on its
  own once any copy holds a newer login. Network errors no longer show "Needs reauthorization".
- New **+ Add account** flow logs in to another account in an isolated config dir without
  touching the current one; isolated logins and reauthorizations complete automatically.
  The panel's toolbar buttons are now "Save current" and "+ Add account".
- When Claude Code is logged in to an account that is not saved, the status bar shows it and the
  extension offers to save it.
- Browser authorization and default refresh scopes include `user:plugins`, matching current
  Claude Code.
- Documented that `/logout` revokes the login on Anthropic's side and must not be used to change
  accounts.

## 0.2.5

- Added browser-based OAuth authorization that works without Claude Code CLI.
- Automatically offer browser authorization when the CLI cannot be found.
- Added a dedicated command for browser authorization even when the CLI is available.

## 0.2.4

- Improved authorization reliability for saved accounts by consistently preserving and selecting
  the newest valid access and refresh token generation.
- Added cross-window active-profile leases so background usage polling never spends a rotating
  refresh token currently owned by Claude Code in another VS Code window.
- Propagate successful inactive-profile token rotations to matching credential files with an
  atomic compare-and-swap, preventing stale files from restoring already spent refresh tokens.
- Recover profiles previously marked `invalid_grant` when Claude Code has already persisted a
  newer valid token generation for the same saved profile.
- Reconcile fully rotated active credentials using the verified Claude account identity.

## 0.2.3

- Treat OAuth `invalid_grant` / invalid refresh-token responses as a reauthorization-needed
  state instead of a retryable usage-refresh failure.
- Stop automatic and manual usage refreshes from repeatedly retrying profiles that are already
  known to need reauthorization, reducing repeated "Failed to refresh token" noise.
- Clear stale usage errors and retry backoff automatically when a profile receives fresh
  credentials after reauthorization or a successful token update.
- Use the same per-account lock for Say Hi warmups and usage token refreshes, reducing refresh
  token races between background polling, warmups, and independent VS Code windows.
- Show a short "Needs reauthorization" message in the panel and status tooltip instead of the raw
  token endpoint error payload.

## 0.2.2

- Added independent account windows, Say Hi warmups, and safer cross-window token-refresh locking.
- Added isolated profile reauthorization for broken accounts. The fallback login runs in that
  profile's own `CLAUDE_CONFIG_DIR`, so another active account cannot overwrite it.
- Added account identity checks through `claude auth status --json`; reauthorization is rejected if
  the completed login belongs to a different known profile.
- Hardened credential handling so empty or incomplete OAuth credentials are ignored and never
  written to Claude Code.
- Updated Claude OAuth refresh requests with the current beta header, default Claude Code scopes,
  and clearer local validation before hitting the token endpoint.
- Show the panel's `Auth` action only for profiles that actually need reauthorization.
- Improved CLI discovery, Windows command quoting, and troubleshooting for login and warmup flows.

## 0.2.1

- Fixed token refresh to use the current Claude Code OAuth token endpoint and include saved scopes
  in the refresh request.

## 0.2.0

- Added independent account windows. Each account can now open the current project in a separate
  VS Code window with its own isolated `CLAUDE_CONFIG_DIR` and `.credentials.json`.
- Added "Say Hi" warmups for inactive saved accounts using `claude -p "Hi"` with `haiku` by default,
  without switching the active account.
- Added a login helper command that opens `claude auth login` in an integrated terminal.
- Documented that Claude Code CLI is required for correct operation.
- Documented the privacy and security model: no telemetry, no data collection, no custom backend,
  and credentials are used only locally or with Anthropic/Claude Code endpoints required for the
  selected feature.
- Added Claude Code CLI auto-detection and clearer Say Hi troubleshooting when `claude` is not in
  the VS Code extension host PATH.
- Fixed Windows Say Hi launcher quoting for full `claude.exe` paths.
- Made the active account marker workspace-scoped, so separate VS Code windows can track different
  active accounts independently.
- Added cross-window locking around token refreshes to reduce intermittent login failures from
  rotating refresh tokens.
- Avoided overwriting saved profiles when an unknown account is detected in the credentials file.
- Added settings for the Claude CLI command, Say Hi model, Say Hi prompt, and Say Hi timeout.

## 0.1.0

- Initial release.
- Save the currently logged-in Claude account as a profile (tokens stored in SecretStorage).
- Fast account switching (panel, status bar, QuickPick) by swapping `~/.claude/.credentials.json`,
  with a `.bak` backup and an undo command.
- Live usage limits (5-hour and weekly windows) from the `/api/oauth/usage` endpoint,
  with auto-refresh, backoff on 429, and manual refresh.
- Automatic refresh of expired tokens (refresh token flow).
