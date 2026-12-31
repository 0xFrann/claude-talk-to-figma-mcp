# AGENTS.md: working on claude-talk-to-figma-mcp

This is Franco's fork (`origin`, 0xFrann/claude-talk-to-figma-mcp) of arinspunk/claude-talk-to-figma-mcp (`upstream`). It lets agents read and change Figma files. Agents in other repos use it every day through the MCP server `ClaudeTalkToFigma`, often while you work on it: treat it as shared infrastructure. A broken build, a relay restart or a plugin reload reaches every agent connected at that moment.

If you came here from another repo to change a tool: read this file, then the `change-figma-plugin` skill (`.claude/skills/change-figma-plugin/SKILL.md`), then [docs/adding-a-tool.md](docs/adding-a-tool.md).

## How the pieces fit

```
Claude session ──stdio──► MCP server ──ws──► relay :3055 ──ws──► Figma plugin ──► Figma Plugin API
 (one per session)        src/talk_to_figma_mcp   src/socket.ts      src/claude_mcp_plugin
                          node, dist/…/server.js  bun, dist/socket.js code.js + ui.html (no build)
```

- **MCP server** (`src/talk_to_figma_mcp`, TypeScript → `dist/talk_to_figma_mcp/server.js`). Defines the tools (`tools/*.ts`, zod schemas), sends each call as a command over the websocket (`utils/websocket.ts`) and turns the plugin's answer into text. One process per Claude session: the server is in the user-scope MCP config, so every session starts one, even if it never touches Figma. It starts the relay if port 3055 is free (`utils/socket-autostart.ts`, through launchd when the service is installed: [docs/restarting.md](docs/restarting.md#who-keeps-the-relay-running); `FIGMA_SOCKET_AUTOSTART=0` to disable), and on macOS reopens the plugin when a command gets "No Figma plugin connected" (`utils/plugin-autolaunch.ts`, `FIGMA_PLUGIN_AUTOLAUNCH=0`). After a reconnect it joins its last channel again. What Claude starts is a small **session keeper** (`session-keeper.ts`, built as `server.js`) that runs the server as a child and changes it for the new version when a deploy finishes ([docs/one-version.md](docs/one-version.md)).
- **Relay** (`src/socket.ts` → `dist/socket.js`, needs Bun). One shared process on `127.0.0.1:3055`. Clients join a **channel** (one per Figma file; the plugin shows its id; `connect_file` finds it from the file's link). Per channel it queues agent commands and sends one at a time to the plugin, routes each answer back to the agent that asked, blocks `set_current_page`, and rejects creates without `parentId` (`CREATION_COMMANDS`). `GET /status` says who is connected.
- **Plugin** (`src/claude_mcp_plugin`). `ui.html` holds the websocket (reconnects forever, same channel); `code.js` runs in Figma's sandbox: `handleCommand(command, params)` is one big `switch` that calls a handler per command. No build step: Figma loads the files when the plugin opens.
- **Clients** are the repos whose agents use Figma through this. They connect with `connect_file <link>` or `join_channel <channel>`, and some of their scripts talk to the relay directly with the same command names. What a client does in its own file (which file and channel, pages nobody may touch, naming, how many writes at a time) is documented in the client's repo, not here. This repo stays agnostic of any client.

The **live checkout** is the one in the MCP config (path in [docs/ops.md](docs/ops.md)). Agents run what is built there. Work in a worktree or branch; nothing you build there reaches anyone until it is merged to `main` and deployed (`figma-restart.mjs deploy`).

## Files

| Path | What |
|---|---|
| `src/talk_to_figma_mcp/tools/*-tools.ts` | MCP tools by area (document, creation, modification, text, component, image, svg, variable, figjam, style); `tools/index.ts` registers them |
| `src/talk_to_figma_mcp/types/index.ts` | `FigmaCommand`: the union of every command name |
| `src/talk_to_figma_mcp/session-keeper.ts` | what each session starts: runs the published server and swaps it after a deploy. Open sessions keep the copy they started with |
| `src/talk_to_figma_mcp/utils/` | websocket client, relay autostart, plugin autolaunch, finding or opening a file's plugin by fileKey (`connect-file.ts`), node filtering (`figma-helpers.ts`), `coerceJson` / `coerceBoolean` for params that arrive as strings |
| `src/claude_mcp_plugin/code.js` | every command handler (`handleCommand` near the top) |
| `src/socket.ts` | the relay |
| `scripts/figma-restart.mjs` | safe restart and `deploy` of the live checkout, with rollback; `sessions` says which version each open session runs ([docs/restarting.md](docs/restarting.md)) |
| `scripts/pr-merge.mjs` | merges a PR only when the autonomous merge rules hold ([docs/ops.md](docs/ops.md)) |
| `scripts/ops-log.mjs` | the record of merges, deploys, restarts and rollbacks, read from git |
| `tests/integration/plugin-*.test.ts` | plugin handlers run in a vm with a fake `figma` (`tests/helpers/plugin-sandbox.ts` for variables and styles, `plugin-harness.ts` for nodes) |
| `tests/integration/*-tools.test.ts` | MCP tools with `sendCommandToFigma` mocked: schema, payload, result text |
| `COMMANDS.md` | the tool reference agents read |
| `CAPABILITY-GAPS.md` | the backlog: what agents needed and could not do |
| `docs/` | [ops.md](docs/ops.md), [one-version.md](docs/one-version.md), [adding-a-tool.md](docs/adding-a-tool.md), [restarting.md](docs/restarting.md), [outline-subscription.md](docs/outline-subscription.md) (proposal), [token-architecture-notes.md](docs/token-architecture-notes.md) |

## Build and test

```sh
bun install          # once per checkout or worktree
bun run build        # tsup → dist/ (MCP server, relay, relaunch-plugin CLI)
npx jest             # all tests (bun run test does the same)
```

Both must pass before a PR, and so must `bun run typecheck` and `bun run check:plugin` (CI runs all four). There is no lint step. `tests/unit/socket-queue.test.ts` is a Bun test, excluded from jest.

## Session compaction

Claude sessions in this repo compact at about 200k tokens, half of a 400k window (`.claude/settings.json`), and `.claude/hooks/compact-instructions.sh` says what the summary must keep. The window is set explicitly because without it the percentage applies to 1M on 1M models. A personal `.claude/settings.local.json` (ignored by git) can override these settings.

## Adding or changing a tool

The short version (the full walk-through with code is in [docs/adding-a-tool.md](docs/adding-a-tool.md)):

1. **Check the backlog.** Find or add the row in `CAPABILITY-GAPS.md` (slug, what was needed, where it showed up, the Figma Plugin API that does it).
2. **Plugin handler** in `code.js`: a `case "<command>":` in `handleCommand`, and an `async function` that validates params (`Missing <name> parameter`), does the work, and returns plain JSON (ids, names, what changed).
3. **Command name** in `FigmaCommand` (`types/index.ts`).
4. **MCP tool** in the right `tools/*-tools.ts`: `server.tool(name, description, zodSchema, handler)`. Same snake_case name as the command. The description says what it does and what it returns; agents only see that.
5. **Relay**: if it creates nodes, add it to `CREATION_COMMANDS` in `src/socket.ts` (and require `parentId`).
6. **Tests**: plugin side (`tests/integration/plugin-*.test.ts`) and MCP side (`tests/integration/*-tools.test.ts`).
7. **Docs**: a row in `COMMANDS.md`; move the gap row to `implemented`.
8. **PR** (see Git), review by another session, merge with `scripts/pr-merge.mjs`, then `figma-restart.mjs deploy`. Check it live, then mark the gap `verified` with the date and what you saw (a `docs(gaps)` PR).

## Conventions

- **Names**: tools and commands are snake_case verbs (`get_style_consumers`, `rename_style`); the MCP tool, the `FigmaCommand` entry and the plugin `case` share one name. Params are camelCase (`nodeId`, `styleId`, `parentId`).
- **Plugin code is plain JavaScript** run by Figma's sandbox. Keep to the syntax `code.js` already uses (no optional chaining `?.` or `??`; there are none in the file). No imports, no build.
- **`documentAccess: dynamic-page`**: use the async APIs (`figma.getNodeByIdAsync`, `getStyleByIdAsync`, `getLocal*StylesAsync`, `node.set*StyleIdAsync`, `figma.variables.*Async`). The sync ones throw.
- **Never depend on the current page.** No `figma.currentPage` as a default target, no `set_current_page`. Creates take `parentId`; reads take ids. Several agents share one file.
- **Big reads must stay small**: respect the node budget (`READ_NODE_BUDGET`) and `depth` in the plugin, page with `get_node_children`, cap lists (`limit`, `maxResults`) and say when a result is `truncated`. A reply above 8 MB is refused; one that hangs the plugin drops it for everyone.
- **Return values**: return the node's `id` (and name) for anything created or changed. `figma.mixed` can't be serialised: return `"mixed"`. Don't write to the document from a read (no highlight, no selection change) unless the caller asks.
- **Writes are read back**: every command that writes has an entry in `WRITE_CHECKS` (fails with `NOT_APPLIED` when Figma did not keep the value) or `CREATE_CHECKS` (keeps the new node and reports ignored position, size or name in `notApplied`) in `code.js`; reads go in the list in `tests/integration/plugin-verify-writes.test.ts`, which fails for an unclassified command. MCP tools import `sendCommandToFigma` from `utils/applied` so the answer shows the values read back.
- **Errors**: throw `Error` with a message an agent can act on (`Style not found with ID: S:…`, `Missing styleId parameter`). The MCP tool catches it and returns `Error <doing what>: <message>` as text.
- **Params that arrive as strings** (some clients send JSON and booleans as strings): wrap with `coerceJson` / `coerceBoolean`.
- **No client logic**: nothing here knows a client's file, channel, page names, token names or design rules. A tool takes ids and values as params; a client's conventions go in the client's repo. The same goes for its formats, its files and the script that updates them: they live in that repo. For a repo that keeps data in sync with a Figma file, the plugin offers only general pieces: a read of the file (`get_outline`, built) and a subscription to its changes (a proposal, not built: [docs/outline-subscription.md](docs/outline-subscription.md)). General tools that write to Figma are not affected.
- **Backwards compatible**: clients' scripts call commands by name with today's params. Add params; don't rename or remove them. Accept an alias when names drift (`instanceId` / `nodeId`).
- **Writing**: code, commit titles, branch names and docs in English; PR bodies in plain Spanish for Franco.

## Rules

1. **Restart only when the relay is quiet**: no command in flight and none in the last 2 minutes. Not the relay, not the plugin, only through `scripts/figma-restart.mjs` (`deploy`, or `relay`/`plugin`/`all`), which waits for that and refuses otherwise. `--force` only when Franco says so (it cuts other agents' commands, which no rollback gives back); then follow the recovery in [docs/restarting.md](docs/restarting.md) and tell the agents on that channel.
2. **Don't change Figma documents to test** unless your task says so. A live check reads (`get_node_info`, `get_styles`) or works in a place the task names. When you run anything against a client's file, that client's rules for it apply too (in Landing Factory, the `figma-connect` skill).
3. **The live checkout only moves forward through `main`.** Don't build a branch there, and don't switch its branch while agents are connected (new sessions would start a different server). It never has local changes: new gap rows come through a PR like everything else (a `docs(gaps)` PR is enough).
4. **Gaps are written down, not worked around silently**: a missing capability gets a row in `CAPABILITY-GAPS.md`.
5. **No force pushes. No pushes to `upstream`.**

## Git and PRs

The whole flow, the record and the exact rules are in [docs/ops.md](docs/ops.md). In short:

- `main` is the only long-lived branch. Branch from the current `main` as `<type>/<slug>`, one change per PR.
- Commit and PR titles: `type(area): what changes` (`feat(styles): rename styles in place`). Types: feat, fix, docs, refactor, chore, ci, test, spike. Areas: the tool area (`styles`, `variables`, `components`, `reads`…), `relay`, `plugin`, `mcp`, `restart`, `ops`, `agents`, `gaps`. CI checks the branch name and the title.
- Open the PR against `main` of **origin** (`gh pr create -R 0xFrann/claude-talk-to-figma-mcp --base main`; without `-R` gh may target upstream). Body in Spanish: what it does, how it was tested (build, jest, what was checked live), and what has to restart after merging. The last line is `Author-Session: orca_session_id:<uuid>` (the uuid is `$ORCA_AGENT_SESSION_ID`).
- **Another agent session reviews it** and comments `Review OK <head sha>`, or `Review NOT OK <head sha>`, as shown in [Reviewing a PR](#reviewing-a-pr). A push after the review needs a new one.
- **The author merges** with `node scripts/pr-merge.mjs <n>` once checks are green and the review is in. It squash-merges and records who wrote, reviewed and merged. Don't wait for Franco to merge. If the author's task says to stop when the PR is ready, the session that gave the task, or the reviewer it asks, merges with the same script and checks; author and reviewer are still different sessions. **Protected paths** (the relay and its protocol: `src/socket.ts`, `utils/websocket.ts`, `utils/socket-autostart.ts`, the plugin's `ui.html`; the autolaunch: `plugin-autolaunch.ts`, `relaunch-plugin.ts`; the session keeper: `session-keeper.ts`, `utils/keeper-link.ts`; `.github/`, `package.json`, the merge, restart and plugin check scripts, `docs/ops.md`) also need the line `Protected-Paths: checked` in the reviewer's `Review OK`, written after reading those files and running what they affect.
- **What still needs Franco**, and why ([docs/ops.md](docs/ops.md#what-an-agent-may-merge)): merges from upstream (code from outside the fork; which project the fork follows is his choice; they need his approval and a comment that says exactly `franco-ok <full head sha>`, or his merge); `--force` (Rules); and what only his account or machine can do (credentials, GitHub settings, Figma's login, opening Figma with his session, unlocking his screen).
- **Never write `franco-ok`** unless you are Tecnología, the tech bot (dispatching workers doesn't make a session that coordinator), and Franco approved that PR in Orca ([how](docs/ops.md#who-writes-franco-ok)); next to it goes a second comment saying who writes it, when and where Franco approved, and what was approved. A general permission or silence is not enough, and a push after the approval needs a new one. Never review your own PR under another session id, and never merge around the script (the one exception: Diseño and a PR that changes only `CAPABILITY-GAPS.md`, [docs/ops.md](docs/ops.md#what-an-agent-may-merge)). All agents share Franco's GitHub account, so nothing stops you; it is a rule, not a lock.
- **Then deploy** (the session that merged, unless its task or the PR says otherwise; a PR that changes only Markdown docs, `.claude/` or tests, a gaps-only one included, needs no deploy of its own: the next deploy carries it; tool descriptions, error messages and the plugin window's copy do run, so they need one, and so does a PR that mixes both): `node scripts/figma-restart.mjs deploy --repo <live checkout> --wait 900`. Run it in the background: it may wait a long time for quiet. It restarts only what changed, goes back to the last good version if the build, the MCP server or the plugin fails, and tags `live-*` or `rollback-*`. Exit 2 means nothing was restarted: read why and try later. The first deploy of a checkout is by hand ([docs/ops.md](docs/ops.md)).
- **After a rollback** the commit is still on `main` and every deploy is refused until a fix or a revert is merged with `Fixes-Rollback: <rollback tag>` in its PR body, one line per rollback that `deploy` lists. If the cause was not the commit, `--retry <rollback tag>` (repeatable) tries it again.
- A PR that changes `code.js` says whether it was checked live in Figma. If not, deploy it anyway: the rollback covers a plugin that stops answering. After the deploy, an agent checks it live (a read, or writes only where its task allows).
- After a deploy, a comment on each PR that changes something that runs says what was checked live and the result, or that it was not checked.
- A dispatched worker follows its coordinator: if the task says not to merge, it reports the PR ready and stops.
- Upstream changes: `git fetch upstream` and bring them in through a PR (Franco merges it, or approves it for `franco-ok`: see above why). Changes worth sending upstream get the label `upstreamable` and never mix with fork-only files (`AGENTS.md`, `CAPABILITY-GAPS.md`, `docs/ops.md`, `docs/restarting.md`, the restart and merge scripts, `.claude/`).

## Reviewing a PR

Read the diff against this file's conventions, run `bun run build`, `npx jest`, `bun run typecheck` and `bun run check:plugin` on the head, and check what the body says was tested. Comment on the PR:

```
Review OK <head sha>
<what you checked; problems found, or none>
Protected-Paths: checked
Reviewed-By-Session: orca_session_id:<uuid>
```

Write `Protected-Paths: checked` only when the PR touches a protected path (see Git and PRs) and you read those files whole and ran what they affect; say in the text what you ran. Leave the line out otherwise.

If something is wrong, the first line is `Review NOT OK <head sha>`, with the same last line: it blocks the merge until you review again with OK. Don't review your own PR, and don't push to a PR you review.
