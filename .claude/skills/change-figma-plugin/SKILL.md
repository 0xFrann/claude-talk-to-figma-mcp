---
name: change-figma-plugin
description: Use before changing the ClaudeTalkToFigma MCP server, relay or Figma plugin (claude-talk-to-figma-mcp, ~/dev/tools/claude-talk-to-figma-mcp) - adding or fixing a Figma tool, a plugin command in code.js, the relay in socket.ts, a CAPABILITY-GAPS row you are about to implement - and before rebuilding or restarting the relay or the plugin. Also when another repo (Landing Factory) hits a Figma tool gap and you decide to fix the tool instead of working around it.
---

# change-figma-plugin

This repo is shared infrastructure: Landing Factory's design workers may be using Figma through it right now. Read `AGENTS.md` at the repo root first (how the pieces fit, conventions, rules). This skill is the checklist.

## 0. Where you work

- Never edit the live checkout `~/dev/tools/claude-talk-to-figma-mcp` (agents run its `dist/`). Work in a worktree or branch from the current `main`: `git -C ~/dev/tools/claude-talk-to-figma-mcp worktree add <path> -b feat/<thing> origin/main`, or the Orca worktree you were given.
- `bun install` once in the worktree.
- If you came from Landing Factory: your task there continues after this; the tool reaches you only after merge + build + restart (step 6), so plan for that or ask for it.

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

## 3. Test

- Plugin side: `tests/integration/plugin-*.test.ts` with `createPluginSandbox()` (variables, styles) or `createHarness()` (nodes).
- MCP side: `tests/integration/*-tools.test.ts` with `sendCommandToFigma` mocked (schema accepts and rejects, payload, result text).
- `bun run build && npx jest`: both green.

## 4. Document

- `COMMANDS.md`: a row for the tool or the new param.
- `CAPABILITY-GAPS.md`: status `implemented`, the tool and test names in Notes.

## 5. PR

- Commit `type(area): what changes` in English. Push the branch to `origin`.
- `gh pr create -R 0xFrann/claude-talk-to-figma-mcp --base main` (the `-R` matters: the repo is a fork). Body in plain Spanish: what it does, how it was tested, what has to restart after merging (MCP reconnect, relay, plugin).
- Squash merge only, only with Franco's go. As a dispatched worker, report the PR ready and stop there.

## 6. After the merge: reach the agents without breaking them

- `cd ~/dev/tools/claude-talk-to-figma-mcp && node scripts/figma-restart.mjs status`. **If any other agent is joined or a command is in flight, do not restart.** Use `--wait <seconds>` or come back later.
- `git pull` there (it must be on `main` and clean except gap rows), then:
  - MCP-only change: `bun run build`; sessions get it with `/mcp` → Reconnect (then `join_channel` again).
  - Plugin change: `node scripts/figma-restart.mjs plugin --wait 600`.
  - Relay change: `node scripts/figma-restart.mjs relay --wait 600`.
  - Both: `all`. If you are joined to a channel yourself, add `--allow-agents 1`.
- Check it live with a read, or where your task allows writes. Then set the gap row to `verified` with the date and what you saw (a small docs PR).
- Never `--force` unless Franco asks; if he does, follow the recovery in `docs/restarting.md` and tell the agents on that channel.
