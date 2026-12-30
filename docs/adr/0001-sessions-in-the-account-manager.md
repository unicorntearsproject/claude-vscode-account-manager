# ADR 0001: build the sessions sidebar into the account manager

Date: 2026-12-29 · Status: Accepted · Decided by: owner

## Context

A sidebar listing every Claude Code session by account and project was first planned as a separate
extension. It needed an exported, versioned API and a folder-to-account registry in this extension
before it could show or change a project's account.

[observe-agents-do-things](https://github.com/Dri-water/observe-agents-do-things) (MIT) already reads
Claude Code's session files and works out what each session is doing. It also has a Codex reader, a
local web server, a command-line tool and animated scenes, which we do not need.

## Decision

- The sidebar is part of this extension. There is no separate extension and no exported API.
- We adapt selected source files from observe-agents-do-things, with its copyright notice in
  `THIRD_PARTY_LICENSES.md`. It is not a runtime dependency.
- The sessions code is a separate bundle that loads after the window's account is set, with a
  setting that turns it off.

## Consequences

- One install, one settings page, one release. Assigning a project is an internal call.
- Account startup must stay as fast as it is, so nothing in `extension.ts` may import the sessions
  code directly. A test enforces this.
- We maintain the adapted files ourselves. Upstream fixes are ported by hand.
- The extension covers more than accounts, so its Marketplace description will need updating.

## Alternatives

- **Separate extension:** isolates failures better, but needs the API, two releases and version checks.
- **Depend on or bundle observe-agents-do-things whole:** brings the server and the scenes, and it does
  not read which account ran a session.
- **VS Code's own Agents view:** needs a proposed API that Marketplace extensions may not use.

Related: [plan](../planning/sessions-sidebar.md), [per-window accounts](../per-window-accounts.md)
