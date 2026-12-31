---
name: change-figma-plugin
description: Use before changing the ClaudeTalkToFigma MCP server, relay or Figma plugin (claude-talk-to-figma-mcp, ~/dev/tools/claude-talk-to-figma-mcp) - adding or fixing a Figma tool, a plugin command in code.js, the relay in socket.ts, a CAPABILITY-GAPS row you are about to implement - and before rebuilding or restarting the relay or the plugin. Also when an agent in another repo (for example Landing Factory) hits a Figma tool gap and you decide to fix the tool instead of working around it.
---

# change-figma-plugin

This repo is shared infrastructure: agents in other repos may be using Figma through it right now. Read `AGENTS.md` at the repo root first (how the pieces fit, conventions, rules). This skill is the checklist.

## 0. Where you work

- Never edit the live checkout `~/dev/tools/claude-talk-to-figma-mcp` (agents run its `dist/`). Work in a worktree or branch from the current `main`: `git -C ~/dev/tools/claude-talk-to-figma-mcp worktree add <path> -b feat/<thing> origin/main`, or the Orca worktree you were given.
- `bun install` once in the worktree.
- If you came from another repo: your task there continues after this; the tool reaches you only after merge + build + restart (step 6), so plan for that or ask for it.

## 1. Before writing code

- Find the gap row in `CAPABILITY-GAPS.md` (or add one: slug, what was needed, where it showed up, the Plugin API, status `open`).
- Check the Figma Plugin API can do it (`documentAccess: dynamic-page` means async APIs only). If it can't, set the row to `not possible` with why, and stop.
- Look for an existing tool to extend before adding a new one (`COMMANDS.md`). Adding a param beats a new tool; never rename or remove params that callers use.

## 2. Change the code

For a command (details and a full example in `docs/adding-a-tool.md`):

1. `src/claude_mcp_plugin/code.js`: `case "<name>": return await <handler>(params);` in `handleCommand`, and the handler. Plain JS in the style of the file (no `?.`, no `??`). Validate params, use ids not the current page, keep reads bounded, return JSON with ids.
2. `src/talk_to_figma_mcp/types/index.ts`: add the name to `FigmaCommand`.
3. `src/talk_to_figma_mcp/tools/<area>-tools.ts`: `server.tool(...)` with a zod schema and a description that says what it returns. Catch errors and return `Error <doing what>: <message>`.
4. Creates nodes? Add it to `CREATION_COMMANDS` in `src/socket.ts`.
5. Writes? Add it to `WRITE_CHECKS` (or `CREATE_CHECKS`) in `code.js` so it is read back, and import `sendCommandToFigma` from `../utils/applied` in the tool file.

## 3. Test

- Plugin side: `tests/integration/plugin-*.test.ts` with `createPluginSandbox()` (variables, styles) or `createHarness()` (nodes).
- MCP side: `tests/integration/*-tools.test.ts` with `sendCommandToFigma` mocked (schema accepts and rejects, payload, result text).
- `bun run build && npx jest`: both green.

## 4. Document

- `COMMANDS.md`: a row for the tool or the new param.
- `CAPABILITY-GAPS.md`: status `implemented`, the tool and test names in Notes.

## 5. PR

- Commit `type(area): what changes` in English. Push the branch to `origin`.
- `gh pr create -R 0xFrann/claude-talk-to-figma-mcp --base main` (the `-R` matters: the repo is a fork). Body in plain Spanish: what it does, how it was tested, what has to restart after merging (relay, plugin).
- End the body with `Author-Session: orca_session_id:<uuid>` (the uuid is `$ORCA_AGENT_SESSION_ID`).
- Get a review from another agent session (AGENTS.md, "Reviewing a PR"). When checks are green and `Review OK <head sha>` is in, merge with `node scripts/pr-merge.mjs <n>`. If it refuses, do what it says. Protected paths (relay, protocol, autolaunch, session keeper, CI, `package.json`, the ops scripts) need the reviewer to add `Protected-Paths: checked` to its `Review OK`; you don't wait for Franco. Only upstream merges need his `franco-ok <full head sha>`; never write it yourself. Only Tecnología, the tech bot, may (a session that dispatches workers is not that coordinator), after Franco approved that PR in Orca: `docs/ops.md#who-writes-franco-ok`.
- As a dispatched worker, follow your coordinator: if the task says not to merge, report the PR ready and stop; the session that gave the task, or the reviewer it asks, merges with the same script and checks.

## 6. After the merge: reach the agents without breaking them

- The session that merged deploys, unless its task or the PR says otherwise; a PR that changes only Markdown docs, `.claude/` or tests (a gaps-only one included) needs no deploy of its own: the next deploy carries it. Tool descriptions, error messages and the plugin window's copy do run, so they need one, and so does a PR that mixes both.
- `node scripts/figma-restart.mjs deploy --repo <live checkout> --wait 900` (path in `docs/ops.md`). It fast-forwards the live checkout to `origin/main`, builds, and restarts only what changed, once nothing has run for 2 minutes (run it in the background). If the build, the MCP server or the plugin fails, it goes back to the last good version. It tags `live-*` or `rollback-*`.
- Exit 2 ("Refused") means nothing was restarted: read why, and run it again later. Exit 1 means it failed: read why. If it tagged `rollback-*`, every deploy is refused until you merge a PR whose body says `Fixes-Rollback: <rollback tag>` (one line per rollback it lists), or pass `--retry <rollback tag>` when the cause was not the commit. Without a tag, run `deploy` again: it finishes a rollback that was left halfway.
- Open sessions change to the new MCP server by themselves when the deploy finishes, on the same channel. `node scripts/figma-restart.mjs sessions` says which version each one runs (`docs/one-version.md`).
- Check it live with a read, or where your task allows writes. If the PR said `code.js` was not checked live, this is that check: do it yourself, don't wait for Franco. If the PR changes something that runs, comment on it what you checked and the result, or that it was not checked. Then set the gap row to `verified` with the date and what you saw (a `docs(gaps)` PR).
- Never `--force` unless Franco asks; if he does, follow the recovery in `docs/restarting.md` and tell the agents on that channel.
