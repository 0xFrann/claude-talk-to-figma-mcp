# Restarting safely

Several agents can use Figma through one relay at the same time (workers of another repo, a design session, a script). A change to this repo only reaches them after a restart, and the wrong restart cuts them off mid-command. This page says what each kind of change needs, and how to do it without breaking anyone.

## The rule

**Never restart the relay or the plugin while a command is in flight or one ran in the last 2 minutes.** Quiet agents that are joined to a channel don't block a restart: they reconnect and rejoin by themselves. Check first:

```sh
node scripts/figma-restart.mjs status          # who is connected, per channel
```

The script refuses on its own (exit 2, nothing changed) until it has seen the relay quiet for `--idle` seconds (default 120), and `--wait <s>` keeps waiting for that up to `<s>` seconds. Use `--force` only when Franco asks for it, and tell the other agents (see [Recovery](#if-a-restart-cut-someone-off)). Changes reach the agents through `deploy` ([ops.md](ops.md)); `relay`, `plugin` and `all` are for restarting the current build.

## What runs where

| Piece | Process | Loaded from | Who starts it |
|---|---|---|---|
| Relay (`src/socket.ts`) | one `bun run dist/socket.js` on `127.0.0.1:3055`, shared by everyone | the live checkout's `dist/` | the first MCP server that finds the port free, or a client's own start script |
| MCP server (`src/talk_to_figma_mcp`) | one `node dist/talk_to_figma_mcp/server.js` **per Claude session** (it is in the user-scope MCP config, so every session has one, even if it never uses Figma) | the live checkout's `dist/`, read once when the session starts | Claude Code |
| Plugin (`src/claude_mcp_plugin`) | inside Figma desktop, one per open file that runs it | the source files directly (no build) | Figma, when someone runs it; the MCP server's autolaunch on macOS |

The **live checkout** is the one in the MCP config (path in [ops.md](ops.md)). Changes reach agents only once they are merged to `main` and deployed there (`figma-restart.mjs deploy`). Building in a worktree changes nothing for other sessions.

## What each change needs

| You changed | What has to restart | Who is affected | How |
|---|---|---|---|
| A tool in `src/talk_to_figma_mcp` (schema, description, result text) | the MCP server of each session that wants it | only sessions that reconnect | `deploy`; each session runs `/mcp` → ClaudeTalkToFigma → Reconnect (or starts fresh). No shared restart. |
| The relay, `src/socket.ts` | the relay process | **everyone** connected | `deploy` (restarts the relay) |
| The plugin, `src/claude_mcp_plugin/*` | the plugin in each Figma file that runs it | agents on that file's channel | `deploy` (reopens the plugin) |
| A new command (MCP tool + plugin handler) | both: plugin, then MCP server per session | as above | `deploy`, then `/mcp` reconnect |

A tool change usually touches the plugin too (`code.js` handles the command). Without the plugin restart the new tool answers `Unknown command`.

## What the script does

`scripts/figma-restart.mjs <relay|plugin|all|status|deploy>` (`--help` lists the options):

1. Reads `http://127.0.0.1:3055/status`. Relays from 2026-12-16 on report `channels: [{channel, agents, plugins}]` (an MCP server or script joins with a `sessionId`, the plugin without one). Older relays only have `agentCount` (clients that sent a command), which the script uses instead.
2. Refuses if the running relay comes from another checkout than `--repo` (so a worktree never takes over the shared relay by accident).
3. Takes a lock (`~/.claude-talk-to-figma/restart.lock`) so two agents don't restart at once.
4. Waits until nothing is in flight and the relay's command counter (`stats.queuedCommands`) hasn't moved for `--idle` seconds (default 120), for at most `--wait` seconds (default `--idle`). If that doesn't happen, it exits 2 and changes nothing. A relay that has its port open but doesn't answer `/status` counts as busy.
5. `bun run build` in `--repo` (skip with `--no-build`), then starts the built MCP server once, on a port with no relay, and asks it for its tools.
6. Sends `ping` to every connected plugin, to know which ones answer and their `startedAt`. Its own pings don't count as activity. Then it looks at the relay again: if a command ran during the build, it goes back to waiting.
7. `relay`: SIGTERM the relay (it closes every socket with 1012 "Relay restarting"), start `bun run dist/socket.js` detached, wait for `/status`.
8. `plugin`: run `dist/talk_to_figma_mcp/relaunch-plugin.js <channel>`, which focuses the channel's Figma file and clicks Plugins → Development → Claude Talk to Figma Plugin (running it again restarts it), then wait until `ping` returns a new `startedAt`: different from the one it had before the reopen or, when there was none (an old relay that does not report plugins, or a plugin that did not answer before), later than the moment the script reopened it. An answer from the copy that was open before does not count. A plugin that does not report `startedAt` (or reports one that is not a date) therefore fails this check; the log says so ("only the copy from before the reopen answered"). With no plugin connected, `plugin` and `all` open it for the channels in `files.json`; `deploy` doesn't open a plugin that was closed.
   **Reload by itself.** Figma reloads a running plugin when `code.js` changes (seen live: the plugins reported a `startedAt` one second after the file changed, without the menu). That also happens the moment the deploy moves the checkout, before the build ends, so `deploy` does the work in this order: it waits for quiet and writes down which plugins answer and their `startedAt` **before moving anything**; it takes the time before it moves the checkout (if someone already moved the files by hand, the modification time of `code.js`); after the build it waits for quiet again, and, when the plugin files that changed are only `code.js`, waits up to 15 s (`--reload-wait`) for **every** plugin from that list to report a `startedAt` later than that moment. If it does, the plugin is restarted and the menu and the screen are not used. A plugin from the list that does not come back with a new `startedAt` fails the deploy, and the deploy goes back. If a plugin does not reload by itself, the script uses the menu. A rollback compares each plugin with the written-down `startedAt`: one that never left the old code is not touched (`rollback_ping: skipped`, not `fail`), one that reloaded is waited for the same way, with the moment the checkout goes back. The build is not done before the checkout is moved: it runs in the checkout itself, with its `node_modules`, and writes the `dist/` that the live processes read, so building elsewhere would need a second install and swapping `dist/` under them. Instead a plugin that reloaded is always recorded (`restarted:` in the tag) and checked on every way out: a broken build, a relay that does not go quiet after the build, or a failed ping. That `ui.html` or `manifest.json` are also reloaded is not proven, so when one of them changes (or any other file of the plugin folder, or the deploy continues an interrupted one, or the last rollback left plugins unchecked) the script goes straight to the menu. `plugin` and `all` change no file, so they always use the menu.
   **Screen.** The menu needs an unlocked screen. The script reads it from `ioreg -n Root -d1 -a` (`CGSSessionScreenIsLocked`) and has three states: locked, unlocked, and unknown (`ioreg` failed or gave no plist). When the menu is needed and a plugin is connected, `deploy`, `plugin` and `all` refuse with exit 2 before moving or restarting anything if the screen is locked or unknown, and say which. A deploy looks again right before it moves the code (the wait for quiet can take minutes) and right before each use of the menu. If only `code.js` changed, the deploy goes on with the screen locked or unknown; if a plugin does not reload by itself within 15 s, the deploy goes back and the log and the `rollback-*` tag say why. If a rollback leaves plugins unchecked (`rollback_ping` not ok), the state file keeps them in `unverified`: the next `deploy` reopens them with the menu, even if no plugin file changed, until a check passes.
   **Plugins left unchecked.** A plugin that a failed rollback could not check stays in `unverified`; every later `deploy` reopens it (menu, so a locked screen refuses), waits for it like the others, and removes it from the list only when it answers. Before a rollback moves the files, it waits up to 60 s (`--rollback-wait`) for commands in flight, because moving them reloads the plugin; if they do not finish it moves nothing, says so, exits 1, and the next `deploy` finishes the rollback.
9. Waits up to 45 s (`--ping-timeout`) for each plugin that answered in step 6, or that it reopened, to answer `ping`.
10. Records a `restart-*` tag when the checkout is a clean `main` contained in `origin/main`. `deploy` records `live-*` or `rollback-*`; what it does on failure is in [ops.md](ops.md).

`--dry-run` shows what would happen. `--port` and `FIGMA_SOCKET_PORT` run against a second relay, which is how the script is tested without touching the real one (see below). The plugin's manifest only allows `ws://localhost:3055`, so a relay on another port can't reach the real plugin.

## How clients recover by themselves

- **Plugin** (`ui.html`): on close it reconnects with backoff, then every 5 s forever, and rejoins the same channel (the channel id is stored per file). After a relay restart it is back in a few seconds.
- **MCP server** (from 2026-12-16 on): reconnects with backoff (2–10 s) and **joins its last channel again** by itself. It doesn't ping when it rejoins: the plugin may still be reconnecting, and the next command autolaunches it if it is missing. Older MCP servers reconnect but stay without a channel: their next command fails with "Must join a channel before sending commands".
- **Command in flight** during a relay restart: fails with `Connection closed with code 1012` on the MCP side. During a plugin restart: `Figma plugin disconnected while processing command`. Whether it applied in Figma is unknown.
- **Reopening the plugin by hand**: `node dist/talk_to_figma_mcp/relaunch-plugin.js [channel]` does what the autolaunch does. macOS only; the app running it needs Accessibility permission.
- **Plugin missing** (Figma restarted, plugin closed): the MCP server's autolaunch reopens it on the next command (macOS, see `src/talk_to_figma_mcp/utils/plugin-autolaunch.ts`).

## If a restart cut someone off

Tell the agents on that channel (or put it in their task) to:

1. Call `join_channel` with their channel again if a command says "Must join a channel" (MCP servers started before 2026-12-16).
2. Check whether the command that failed applied (`get_node_info` on the node), and only then retry it. Never repeat a create blindly: it can make a duplicate.
3. If a command says "No Figma plugin connected", retry once: the autolaunch opens the plugin.
4. To get new MCP tools, run `/mcp` → ClaudeTalkToFigma → Reconnect. Reconnecting drops the channel: `join_channel` again.

## How it was tested (2026-12-16)

- Second relay on port 3155 built from this branch, a fake plugin (joins without `sessionId`, answers `ping`, reconnects like `ui.html`) and a fake agent: `status` showed `1 agent, 1 plugin`; `relay` refused with exit 2; `relay --wait 30` waited until the agent left, restarted, and the plugin answered `ping` again (closed with 1012, rejoined).
- The built MCP server (`node dist/talk_to_figma_mcp/server.js --port=3155`) over stdio: `join_channel`, relay restart, then `get_document_info` worked without a new `join_channel` (log: "Rejoined channel testchan after reconnecting").
- Real relay on 3055: the checkout guard refused a worktree, and the busy guard refused while another agent had a command in flight (agentCount 1, one request processing). Minutes later, with agentCount 0, `relay --repo <live checkout> --no-build --wait 60` restarted the live relay with its own code: the real plugin reconnected by itself and answered `ping` on its channel, and the idle MCP servers reconnected (10 connections a few seconds later).
- Not tested live: the reload by itself on this branch's code (the observation above comes from a deploy that ran with the screen locked) and `plugin` (it drives the Figma UI and restarts the plugin in the open file). Its parts are the existing autolaunch (used live since 2026-12-03) plus a `startedAt` check.

## How deploy and the idle rule are tested

`tests/integration/figma-restart.test.ts` runs the script for real against a second relay: this repo's `src/socket.ts` on a free port, started from a throwaway clone whose origin is a local bare repo, with a fake plugin and a fake agent (`tests/helpers/deploy-fixture.ts`). `HOME` points to the throwaway folder, so it shares no lock, state or port with the live relay. It covers a good deploy, a command that arrives during the build, no plugin open, a broken build, a rolled back commit, an interrupted deploy and rollback, an MCP server that doesn't start, a relay that doesn't answer and the first deploy. `tests/integration/pr-merge.test.ts` runs `pr-merge.mjs` against a fake `gh`.

Not covered by tests: reopening the plugin in the real Figma, and the live checkout.
