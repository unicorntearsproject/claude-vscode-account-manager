# Claude VSCode Account Manager

![Claude VSCode Account Manager animation](media/claude-vscode-account-manager-animation.gif)

**Run several Claude subscriptions in Claude Code and switch between them in one click.** See how
much of every account's limits is left, and let the extension tell you which account to use next.

A new, improved and ad-free version of
[tursoft/account-manager-for-claude](https://github.com/tursoft/account-manager-for-claude),
itself a fork of
[KrzysztofZander/claude-account-switcher](https://github.com/KrzysztofZander/claude-account-switcher).
It adds real per-window accounts, safer token handling, and many fixes; see
[Credits and fork history](#credits-and-fork-history).

> **Note:** Not affiliated with, endorsed by, or supported by Anthropic.

![The accounts panel: live limits, colors, filters, sorting, and next-account proposals](docs/panel.gif)

## Highlights

- **One-click switching.** Move between any number of saved accounts from the panel, the status
  bar, or the command palette. Changed your mind? **Undo last switch** puts the previous one back.
- **Every account's limits, live.** The 5-hour, weekly, and model-specific (e.g. Fable) limits of
  all your accounts, each with the time until it resets. Same data as Claude Code's `/usage`.
- **It picks your next account.** Proposals rank your other accounts by the capacity you would
  lose soonest, and pop up on their own when the active account runs low. After a short countdown
  you can cancel, the best one takes over.
- **No more daily logins.** Tokens are refreshed exactly the way Claude Code refreshes them, under
  its own lock, so neither side is ever left holding a spent token.
- **See what you actually use.** Usage analytics show how much of each limit's capacity you used
  before it reset, per account, per limit, and over time.
- **Plan ahead.** The availability calendar shows when each account was, and will be, usable, by
  week or hour by hour.
- **One account per window.** Run windows on different projects, each on its own account, at the
  same time. (VS Code opens a folder in only one window, so two windows on one project is not
  possible.)
- **See every session.** The Sessions view lists all Claude Code sessions on this computer by
  account and project, shows what each is doing, and tells you which ones need you.
- **Private by design.** No telemetry. Network requests go only to Anthropic, and saved accounts
  stay in VS Code's encrypted SecretStorage.

## Install

> **The extension ID changed in 2.0.0, and your data does not carry over.** This extension is
> `unicorntearsproject.claude-vscode-account-manager`; the earlier versions were published under
> another ID. VS Code keeps saved accounts, tokens and settings per extension ID, so a fresh install
> starts empty. To move over: in the **old** extension run **Back up account list**, install this
> one, then run **Restore account list from backup** (backups made by the old extension can be
> restored here). Then uninstall the old extension so only one runs. There is no automatic import.

Build the `.vsix` and install it into VS Code (needs [Node.js](https://nodejs.org/) 18+; run `corepack enable` once, then `yarn install`):

```bash
yarn deploy
```

or `yarn build:vsix` and then **Extensions: Install from VSIX...** in VS Code. It also works in
VSCodium and other VS Code based editors. Requires VS Code 1.85 or newer on Windows, macOS, or Linux.

## Getting started

1. Log in to Claude Code with your first account.
2. Open the **Claude VSCode Account Manager** panel from the activity bar and click **Save this account**.
3. Click **Add account** and log in with another account. The current account stays active.
4. Switch with the blue **Switch** button on a card, the status bar, or `Claude: Switch this window to another account`.
5. **Reload the window after switching** so Claude Code picks up the new account. The extension
   offers to do it for you, or turn on `autoReloadAfterSwitch`.

> **Never use `/logout` to change accounts.** It revokes that login on Anthropic's side, and the
> saved copy dies with it. Use **Switch**, **Add account**, or `/login` instead.

## Features

### Accounts panel

- **Save and add accounts.** A login that isn't saved yet appears in its own box with a **Save**
  button. **Add account** logs in to another account without touching the current one.
- **Live usage limits** for the 5-hour, weekly, and model-specific windows, with reset times.
- **Colors tell you the state.** The icon is green while an account has limit left, orange once a
  limit is used up, and gray when usage is unknown. The name, and the active account in the status
  bar, is green while the account can start sessions and red once the 5h or the general weekly
  limit is used up. A used-up model limit such as Fable blocks only that model, so it stays green.
  A used-up limit's reset time is yellow under 10 minutes, orange under an hour, and red beyond a
  day.
- **Filter and sort.** Filter by text, availability, plan (Pro, Max, Team, ...), or model limit.
  Sort by availability, usage left, next reset, plan, name, or your own drag-and-drop order.
- **Stays simple when you need it to.** Filters, sorting, and statistics appear once you have two
  accounts. With one account, the panel shows just its card.
- **Status bar** with the active account and its usage, colored green, orange, or red.
- **Notifications** when a used-up limit is available again, with a **Switch** button.

### Sessions

The **Sessions** view lists every Claude Code session on this computer, grouped by the account each
project uses. Click a session to open it. One from another project opens in that project's window.

| Light | Meaning |
| --- | --- |
| Pulsing, "asked you" or "plan to approve" | It waits for your answer. The status bar counts these |
| "may need you" | A guess: a tool that can ask for permission has been silent for 30 seconds |
| Lit, with an activity | Working |
| "failures in a row" | Its last three or more tools failed |
| "done" | Its turn finished in the last 30 minutes |
| Green ring | Running and idle |
| Gray | Not running |

- **⇄** marks a session that ran on another account than its project uses now.
- **≡** (or Right) shows a session's details: its subagents and its last tools.
- **Live** shows only running sessions. **Accounts** switches the grouping by account on and off.
- **Give a project another account**: drag it onto the account, or use its **⇄** button. If the project
  is open in another window, that window offers a reload; running chats keep their account until then.
- **Colors**: the **◐** button on an account, project or session. `sessions.fillRows` uses them as the
  background instead of the text. The text is adjusted to stay readable.
- Projects under **Not opened yet** have not been opened since folders' accounts are recorded.
- Keyboard: arrow keys move, open and close; Enter opens; Tab reaches a row's buttons.
- One window reads for all the others, and only the ends of each file, so it stays light with many
  windows and very large sessions. Sessions are read, never changed.

### Account proposals

- **Propose** and **Propose for Fable** list the three best other accounts for that limit, each
  with its limit bar, a one-line reason, and a **Switch** button.
- Accounts that would lose capacity soonest come first: the ones with the most available percent
  per hour until their limit resets. Accounts with a used-up limit or an expired login are skipped.
- When the active account's limit runs out, the next accounts are proposed automatically:

  ![When the active account's limit runs out, the next accounts are proposed](docs/propose-auto.gif)

- **Automatic switch.** Once the active account's 5-hour limit is 95% used, the next accounts are
  proposed with a 30-second countdown, and then Claude Code switches to the best one that is still
  below 95% and not in use in another window. **Switch now** skips the wait, **Cancel** stops the
  countdown and keeps the proposal open, and dismissing the proposal keeps the current account.
  Change the threshold and the countdown, or turn the automatic switch off, with the
  `autoSwitch.*` settings.
- **Exclude from proposals.** An account you use on another computer, for another job, can keep
  its limits: choose **Exclude from proposals** in its **⋯** menu, and proposals, automatic
  switches, and "limit available again" notifications skip it. A small mark on the card's top-right corner shows it is excluded; **Include in
  proposals** in the same menu brings it back. You can still switch to it by hand. The choice is
  kept on this computer only.
- **Tags.** Label accounts with your own tags (for example `work`, `client-a`, `laptop`): choose
  **Add tags…** / **Edit tags…** in an account's **⋯** menu and type them comma-separated; delete
  a tag from the line to remove it. Tags show as colored badges under the account's icon, one per
  line. Click a badge to show only the accounts with that tag (it puts `#tag` in the filter box;
  click it again to show all), and plain filter text matches tags too. Tags are kept on this
  computer and included in backups.

### Logins that stay valid

- **Token refresh that plays nicely with Claude Code**, so you don't have to log in again every
  day. See [Token handling](#token-handling).
- **Browser login** works without the Claude Code CLI. **Reauthorize** repairs a broken saved
  login without touching the active account.
- **Independent windows** run the same project in separate VS Code windows, one account each. See
  [One account per window](#one-account-per-window).
- **Backup and restore** the account list in a password-protected ZIP. See
  [Backup and restore](#backup-and-restore).

### Usage analytics

![Usage analytics: bar charts by level, used or available, legend, folding, capacity utilization](docs/analytics.gif)

Turn on **Collect usage history** (on the analytics page or in settings) to record every account's
limits once a minute. Readings stay on this computer and are kept for 90 days by default.

Open **Show usage analytics** (the chart icon in the panel's title bar) to see:

- **Charts per limit** (5h, weekly, Fable, ...) over 1 day, 1 week, 1 month, 3 months, all time,
  or a custom range. Show **Used %** or **Available %** as bar, stacked bar, line, or area charts.
  Bars are green below 60% used, orange from 60%, and red from 80%.
- **A shared legend** with a checkbox per account that shows or hides it in every chart.
- **Capacity utilization:** how much of the capacity each limit offered you actually used. A 5h
  limit refills every 5 hours and a weekly limit every 7 days, so whatever isn't used before a
  reset is lost. You get an overall figure, a figure per limit and per account, and charts over
  time.
- **By calendar period:** the same utilization grouped by weekday, hour of day, week, or month,
  with the best and lowest periods called out.

Charts fold into a compact sparkline, show guide lines on hover, and refresh every 2 minutes.
**Delete collected usage history** removes all readings.

### Availability calendar

![Availability calendar: week and day views, limit lanes, filters, and the cards below](docs/calendar.gif)

Open **Show account availability calendar** (the calendar icon in the title bar) to see when each
account can be used, across a week or hour by hour for a single day.

- Pick which limits to show (5h, weekly, Fable, ...). Each one gets its own lane per account.
- Green is available, amber is 80%+ used, red is limited, and gray is no data. Markers show reset
  times, and a red line marks now.
- The past comes from collected usage history. The future is projected from the latest reading
  and drawn striped.
- Filter and sort just like in the panel, and drag rows to reorder them in custom order.
- A **Right now** card per account shows its current state, how usable it was in the period, how
  often it ran out, and a **Switch** button.

## Commands

| Command | What it does |
| --- | --- |
| `Claude: Switch this window to another account` | Pick an account, with its usage limits |
| `Claude: Save current account as profile` | Save the account Claude Code is logged in with |
| `Claude: Add another account (isolated login)` | Log in to another account without touching the current one |
| `Claude: Refresh accounts, current login and limits` | Re-read everything now |
| `Claude: Refresh usage limits` | Re-read usage limits now |
| `Claude: Show accounts panel` | Open the accounts panel |
| `Claude: Show usage analytics` | Open the analytics page |
| `Claude: Show account availability calendar` | Open the availability calendar |
| `Claude: Show Account Manager settings` | Open the settings page |
| `Claude: Open new window on an account` | Open a new window that starts on one account |
| `Claude: Log in from terminal (replaces the current account)` | Run `claude auth login` (or browser login without the CLI) |
| `Claude: Authorize in browser (without CLI)` | Log in through the browser |
| `Claude: Reauthorize account profile` | Log a saved account in again, without touching the active one |
| `Claude: Complete profile reauthorization` | Finish a reauthorization |
| `Claude: Undo last switch` | Restore the previous account |
| `Claude: Rename account profile` / `Remove account profile` | Manage saved accounts |
| `Claude: Edit account profile tags` | Add or remove an account's tags |
| `Claude: Back up account list (password-protected ZIP)` | Save all accounts to an encrypted ZIP |
| `Claude: Restore account list from backup` | Merge a backup into the list |
| `Claude: Delete collected usage history` | Remove all usage readings |
| `Claude: About Claude VSCode Account Manager` | Version, author, and project information |

## Settings

The gear in the Accounts panel's title bar (or `Claude: Show Account Manager settings`) opens a
settings page with every setting grouped by topic. Each change is saved to your user settings right
away. **Reset to default** undoes a change, and a note shows when the current workspace overrides a
setting. The same settings are also in VS Code's Settings under **Claude VSCode Account Manager**.

All settings start with `claudeVscodeAccountManager.`.

| Setting | Default | Description |
| --- | --- | --- |
| `autoRefresh` | `true` | Check all accounts' usage limits regularly |
| `pollIntervalSeconds` | `240` | Seconds between checks (minimum 60; short intervals with many accounts can hit rate limits) |
| `requestDelaySeconds` | `2` | Pause between requests to Anthropic; accounts are checked one at a time, never in parallel |
| `notifyOnLimitReset` | `true` | Notify when a used-up limit is available again |
| `autoReloadAfterSwitch` | `false` | Reload the window automatically after switching |
| `restoreAccountOnReopen` | `true` | A folder or workspace opened again uses the account its window had last; off starts it on the shared login |
| `autoSwitch.enabled` | `false` | When the active account's 5h limit runs low, count down and switch to the best proposed account |
| `autoSwitch.thresholdPercent` | `95` | 5h usage (%) of the active account that starts the countdown (100 = once it is used up) |
| `autoSwitch.countdownSeconds` | `30` | Seconds the countdown runs before switching (5 to 600) |
| `warnThresholdPercent` | `80` | Usage bars and the status bar turn red from this percent, and orange from 75% of it |
| `usageHistory.enabled` | `false` | Collect usage history for analytics and the calendar |
| `usageHistory.intervalSeconds` | `60` | Seconds between usage readings (minimum 60) |
| `usageHistory.retentionDays` | `90` | Days of usage history to keep |
| `sessions.enabled` | `true` | Show the Sessions view; off means none of its code runs |
| `sessions.statusBar` | `true` | Count the sessions that need you in the status bar |
| `sessions.notify` | `false` | Notify, in one window, when a session asks you something or has a plan to approve |
| `sessions.openInNewWindow` | `true` | Open a session of a project that is not open in a new window; off uses this window |
| `sessions.cleanLeftovers` | `true` | Remove the status file and key of sessions whose process is gone, a day later; conversations are never touched |
| `sessions.fillRows` | `false` | Use the colors you pick as the row's background; off colors its text |
| `neonTheme` | `true` | The extension's own neon look; off follows your VS Code theme. High-contrast themes always keep VS Code's colors |
| `neonEffects` | `true` | Pulse the lights of running sessions; the system's reduced-motion setting always wins |
| `credentialsPath` | `""` | Custom path to `.credentials.json` (empty means `~/.claude/.credentials.json`). On macOS its folder selects Claude Code's Keychain item. Not used by windows on their own account |
| `claudeCommand` | `claude` | The Claude Code CLI command; use the full path if VS Code can't find it |
| `browserCommand` | empty | Browser program for Claude sign-in (e.g. `librewolf`); empty uses the system default. Set it when the default browser fails to start from VS Code |
| `sayHiModel` / `sayHiPrompt` / `sayHiTimeoutSeconds` | `haiku` / `Hi` / `120` | Model, prompt and time limit of **Say Hi** warmups, which run `claude -p` in a neutral empty folder, never in your workspace |

`credentialsPath`, `claudeCommand`, `browserCommand`, `sayHiModel` and `sayHiPrompt` choose what the extension runs
or writes, so they are **machine-scoped**: only your user settings apply, and a workspace's
`.vscode/settings.json` cannot set them. They are also on the extension's list of restricted
settings for Restricted Mode (untrusted workspaces).

## How it works

- **Switching** assigns the window you use it in to the chosen account; it does not rewrite the
  shared `~/.claude` login or `~/.claude.json`, and it keeps no backup file. Each saved account has
  its own Claude config folder (in the extension's storage) holding that account's login, and the
  window's Claude Code is pointed at it through `CLAUDE_CONFIG_DIR`. Everything else in the config
  folder is linked to the shared `~/.claude`. After the reload Claude Code starts on that account.
  Windows you never switched keep using the shared login. Saved accounts are kept in VS Code's
  encrypted SecretStorage. Details: [docs/per-window-accounts.md](docs/per-window-accounts.md) and
  [One account per window](#one-account-per-window).
- **Usage** comes from Anthropic's unofficial usage endpoint, the same source as `/usage`. Because
  it is rate-limited, checks run every 240 seconds by default, plus any manual refresh. Accounts
  are checked one at a time with a 2-second pause between requests (`requestDelaySeconds`), and an
  account that still gets a rate-limit error is paused for 5 minutes.

### Token handling

Claude Code's refresh tokens work only once: each refresh issues a new token and invalidates the
old one. If two programs share a login and one of them refreshes, the other is logged out. To
prevent this, the extension:

- takes Claude Code's own refresh lock before refreshing, so Claude Code waits and picks up the
  new token;
- writes every new token back to all local copies and to the saved account;
- always uses the newest token it can find, and refreshes only when the current one is expiring;
- watches Claude Code's stored login (`.credentials.json`, or the Keychain on macOS) and picks up
  its own refreshes immediately;
- saves the account you switch away from first, so it keeps its latest token;
- never retries a token the server has rejected.

Each login is independent, so logging in on another computer doesn't affect this one. Saved
accounts are stored per machine: add them on each computer, or move them with a backup.

### One account per window

Open a new window (File > New Window, or **Open in new window** on an account's card) and use
**Switch** there: that window runs Claude Code on the account you picked, while every other window
keeps its own. Nothing special to launch, no settings to edit.

- **What is shared.** The window's Claude config folder links to your normal one, so history,
  settings, skills, plugins, hooks and projects are the same everywhere. Only the login differs.
- **`.claude.json`** (trusted folders, MCP servers, preferences) is copied into the window's account
  when the window starts, and the window's changes are merged back into the shared file when it
  closes, loses focus, and every five minutes. Changes other windows made in the meantime are kept.
  Because it is a copy, something changed in one window shows up in another one when that window
  next starts, not live. See [docs/per-window-accounts.md](docs/per-window-accounts.md).
- **A window you never switched** keeps using the shared login (`~/.claude`), exactly as before.
- **Undo** puts the window back on the account it had before: choose **Undo last switch in this
  window** in the **⋯** menu of the window's active account, or run `Claude: Undo last switch in this window`.
- **Terminals follow the window.** Integrated terminals in a switched window get the same
  `CLAUDE_CONFIG_DIR`, so `claude` there uses the window's account. In such a window, **Log in**
  does not replace anything: it adds or refreshes a saved account in its own folder, and you use
  **Switch** to move to it. (In a window you never switched, Log in replaces the shared login, as before.)
- **One account, one window.** The extension won't put one account in two windows, because both
  would spend the same refresh token. If the account already owns the shared login, Switch uses that
  login instead of making a second copy. Whenever the same account's login sits in two folders, the
  newest token is written to both.
- **Folders and reloads.** A window with a folder remembers its account for that workspace. A window
  with no folder keeps it through the reload Switch asks for, and through opening a folder in it right
  away; a plain reload later puts it back on the shared login.
- **Not shared between accounts:** the login itself, which includes MCP server sign-ins (they live
  next to the token), and the account-specific parts of `.claude.json` (plan, usage, feature flags,
  model access). MCP servers that need to sign in must be signed in once per account.
- `credentialsPath` is ignored in a window on its own account; the shared folder is the one Claude
  Code uses by default (or `CLAUDE_CONFIG_DIR` as it was when VS Code started).
- It needs `CLAUDE_CONFIG_DIR` to be free: if `claudeCode.environmentVariables` or the `env` section
  of Claude Code's `settings.json` sets it, the extension warns, and every window would go to that folder.
- **Restricted Mode:** the extension runs with limits in an untrusted workspace; the accounts of that
  window are applied as usual.

### Backup and restore

**Back up** and **Restore** live in the panel's **⋯** menu. The backup is a ZIP encrypted with
AES-256 (WinZip AES) and your password, so 7-Zip can open it too. It also stores your panel choices
and settings (except `credentialsPath`, `claudeCommand` and `browserCommand`, which stay on each machine). The file is
written readable by you only.

- **It contains login tokens.** Anyone with the file and the password can use those accounts.
- **Choose a long password (at least 12 characters).** The ZIP format derives the key from the
  password with PBKDF2-SHA1 and a fixed 1000 iterations, and the zip library the extension uses
  cannot raise that, so the password's strength is what keeps the file safe from offline guessing.
  Store the file somewhere only you can read.
- Restoring checks every account in the file: a profile id that is not a UUID is replaced by a new
  one, and credentials of the wrong shape are dropped (that account then needs reauthorization).
- Restoring merges into the current list: it adds missing accounts and uses the backup's tokens
  only when they are newer.
- Tokens in an old backup may already be spent. Use **Reauthorize** on those accounts.
- Don't use the same restored account on two machines at once.

## Troubleshooting

The Claude Code CLI is optional for switching, usage checks, and browser login. Only logging in
from the terminal needs it. If the extension says `claude` is not recognized:

1. Run `where claude` in PowerShell or CMD (`which claude` on macOS and Linux).
2. If it's found, restart VS Code so it picks up the updated PATH.
3. If it isn't found, install the CLI. On Windows: `irm https://claude.ai/install.ps1 | iex`.
   On macOS and Linux: `curl -fsSL https://claude.ai/install.sh | bash`
4. If VS Code still can't find it, set `claudeCommand` to the full path, e.g.
   `C:\Users\you\AppData\Roaming\npm\claude.cmd` or `/Users/you/.local/bin/claude`.

On macOS, Claude Code keeps its login in the login Keychain. If switching reports that the
Keychain could not be read or updated, unlock the login keychain (Keychain Access) and try again.

## Privacy and security

- **No telemetry.** The extension collects no data and sends nothing to its author, publisher,
  or any third-party server.
- **Network requests go only to Anthropic**, for token refresh, usage limits, and identifying an
  account (`/api/oauth/profile`, the same call Claude Code makes after login).
- **Credentials stay local.** Saved accounts are kept in VS Code's encrypted SecretStorage.
  Credentials are written only to local Claude Code config folders and are never logged.
- Anyone with access to your user profile can read Claude Code's credential files, so protect
  your computer account.
- Use it only with **your own** accounts. The usage endpoint and the token refresh are unofficial
  and may change on Anthropic's side at any time.

## Development

Source: [github.com/unicorntearsproject/claude-vscode-account-manager](https://github.com/unicorntearsproject/claude-vscode-account-manager).
Requires [Node.js](https://nodejs.org/) 18+ and VS Code 1.85+. The package manager is Yarn 4 (pinned in `package.json`): run `corepack enable` once, then `yarn install`.

| Script | What it does |
| --- | --- |
| `yarn compile` / `watch` | Development build, once or on every change |
| `yarn package` | Minified production build |
| `yarn typecheck` | Type-check with `tsc` (the build itself doesn't) |
| `yarn test:smoke` | Run the tests (`test/smoke.ts` and every `test/*.spec.ts`) |
| `yarn build:vsix` | Build the installable `.vsix` |
| `yarn install:vsix` | Install the built `.vsix` into VS Code |
| `yarn deploy` | Build and install in one step |
| `yarn prepublish:check` | Type-check and run the tests, as the publish workflow does |

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs the type-check and the tests on every
push and pull request, on Ubuntu and Windows.

- **Run and debug:** open the folder and press **F5** to start an Extension Development Host. Run
  **Developer: Reload Window** there after changes, and **Developer: Open Webview Developer Tools**
  to debug the pages. The development host uses your real Claude credentials, so be careful with
  Switch, Remove, and logins.
- **Webview code:** `webview/*.js` is bundled into `dist/webview/`, so rebuild after editing it.
  Shared logic lives in `src/`.
- **Install the `.vsix` from VS Code**, not by double-clicking it in Explorer: that may open
  Visual Studio's installer, which can't install VS Code extensions.

Design notes, plans and decisions are indexed in [docs/README.md](docs/README.md).

### Publishing

Releases are published by GitHub Actions ([`.github/workflows/publish.yml`](.github/workflows/publish.yml))
with Marketplace **Trusted Publishing** (OIDC), so no Personal Access Token is stored anywhere.
Azure DevOps is retiring the global PATs that `vsce login` relied on.

One-time setup:

1. Create a publisher at <https://marketplace.visualstudio.com/manage>. Its ID must match
   `publisher` in `package.json`.
2. Open the publisher, select **Trusted Publishing**, and create a policy with **Repository
   owner** `unicorntearsproject`, **Repository** `claude-vscode-account-manager`, **Workflow** `publish.yml`, and
   **Environment** `marketplace`.
3. In the GitHub repository, the `marketplace` environment (Settings → Environments) requires the
   owner's approval and accepts only `v*` tags, and a tag ruleset lets only admins create, move, or
   delete `v*` tags. Workflows may use only GitHub-owned actions pinned to a commit SHA.

Each release:

1. Bump the version (`yarn version patch`), update `CHANGELOG.md`, and commit.
2. Push the commit, then a tag with the same version: `git tag v1.2.3 && git push origin v1.2.3`.
3. Approve the run: open it on the Actions tab and choose **Review deployments → marketplace →
   Approve and deploy** (or `gh run view <id> --web`). Nothing is published before that.
4. The workflow checks that the tag matches `package.json`, type-checks, runs the tests, builds
   the `.vsix` (kept as a run artifact), and publishes exactly that file. Follow it with
   `gh run watch`. To retry a release, use **Run workflow** on the Actions tab and pick the
   release tag; runs on a branch are refused by the environment.

To publish to [Open VSX](https://open-vsx.org/) as well, run `npx ovsx publish -p <token>`.

## Credits and fork history

Written by unicorntearsproject and Claude (Anthropic's AI model, through Claude Code).

This is a fork of a fork, and most of what you see in the panel comes from the middle project:

1. [KrzysztofZander/claude-account-switcher](https://github.com/KrzysztofZander/claude-account-switcher)
   by Krzysztof Zander (MIT): the original account-switching core.
2. [tursoft/account-manager-for-claude](https://github.com/tursoft/account-manager-for-claude)
   by Muhammet Turşak (tursoft, MIT), who wrote the redesigned panel, the usage analytics, the
   availability calendar, account proposals, tags, automatic switching and the settings panel
   (118 of the 126 commits in that history). This project continues from its `fix/settings-save-error` branch at
   version 1.1.3 (commit `9f911dd`), which added automatic switching, a settings panel and tags.
3. This project: one account per window, the rename, and everything after. It is developed
   independently and is not affiliated with either project above.

The Sessions view adapts parts of
[observe-agents-do-things](https://github.com/Dri-water/observe-agents-do-things) (MIT).

The original MIT copyright notice is kept in [LICENSE](LICENSE), and other notices are in
[THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

## License

MIT
