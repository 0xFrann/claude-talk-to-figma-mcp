# Restarting safely

Several agents can use Figma through one relay at the same time (a Landing Factory worker, a design session, a script). A change to this repo only reaches them after a restart, and the wrong restart cuts them off mid-command. This page says what each kind of change needs, and how to do it without breaking anyone.

## The rule

**Never restart the relay or the plugin while another agent is connected.** Check first:

```sh
node scripts/figma-restart.mjs status          # who is connected, per channel
```

The script refuses on its own when another agent has joined a channel or a command is in flight, and `--wait <s>` waits for them to leave. Use `--force` only when Franco asks for it, and tell the other agents (see [Recovery](#if-a-restart-cut-someone-off)).

## What runs where

| Piece | Process | Loaded from | Who starts it |
|---|---|---|---|
| Relay (`src/socket.ts`) | one `bun run dist/socket.js` on `127.0.0.1:3055`, shared by everyone | the live checkout's `dist/` | the first MCP server that finds the port free, or `figma-up.sh` in Landing Factory |
| MCP server (`src/talk_to_figma_mcp`) | one `node dist/talk_to_figma_mcp/server.js` **per Claude session** (it is in the user-scope MCP config, so every session has one, even if it never uses Figma) | the live checkout's `dist/`, read once when the session starts | Claude Code |
| Plugin (`src/claude_mcp_plugin`) | inside Figma desktop, one per open file that runs it | the source files directly (no build) | Figma, when someone runs it; the MCP server's autolaunch on macOS |

The **live checkout** is the one in the MCP config: `~/dev/tools/claude-talk-to-figma-mcp`. Changes reach agents only once they are merged to `main`, pulled there, and built there (`bun run build`). Building in a worktree changes nothing for other sessions.

## What each change needs

| You changed | What has to restart | Who is affected | How |
|---|---|---|---|
| A tool in `src/talk_to_figma_mcp` (schema, description, result text) | the MCP server of each session that wants it | only sessions that reconnect | `bun run build` in the live checkout; each session runs `/mcp` → ClaudeTalkToFigma → Reconnect (or starts fresh). No shared restart. |
| The relay, `src/socket.ts` | the relay process | **everyone** connected | `node scripts/figma-restart.mjs relay --repo ~/dev/tools/claude-talk-to-figma-mcp` |
| The plugin, `src/claude_mcp_plugin/*` | the plugin in each Figma file that runs it | agents on that file's channel | `node scripts/figma-restart.mjs plugin --repo ~/dev/tools/claude-talk-to-figma-mcp` |
| A new command (MCP tool + plugin handler) | both: plugin, then MCP server per session | as above | `plugin`, then `/mcp` reconnect |

A tool change usually touches the plugin too (`code.js` handles the command). Without the plugin restart the new tool answers `Unknown command`.

## What the script does

`scripts/figma-restart.mjs <relay|plugin|all|status>`:

1. Reads `http://127.0.0.1:3055/status`. Relays from 2026-12-16 on report `channels: [{channel, agents, plugins}]` (an MCP server or script joins with a `sessionId`, the plugin without one). Older relays only have `agentCount` (clients that sent a command), which the script uses instead.
2. Refuses (exit 2) if more than `--allow-agents` agents (default 0) have joined a channel or a command is in flight. With `--wait <s>` it polls every 5 s instead. Idle MCP servers that never joined a channel don't count: they reconnect by themselves and lose nothing.
3. Refuses if the running relay comes from another checkout than `--repo` (so a worktree never takes over the shared relay by accident).
4. Takes a lock (`~/.claude-talk-to-figma/restart.lock`) so two agents don't restart at once.
5. `bun run build` in `--repo` (skip with `--no-build`).
6. `relay`: SIGTERM the relay (it closes every socket with 1012 "Relay restarting"), start `bun run dist/socket.js` detached, wait for `/status`.
7. `plugin`: note the plugin's `startedAt` (from `ping`), run `dist/talk_to_figma_mcp/relaunch-plugin.js <channel>`, which focuses the channel's Figma file and clicks Plugins → Development → Claude Talk to Figma Plugin (running it again restarts it), then wait until `ping` returns a new `startedAt`.
8. For every plugin channel: wait up to 45 s until the plugin answers `ping`. Then report MCP server processes started before the build (they still run the old MCP code).

If you are joined to a channel yourself (your session's MCP called `join_channel`), you count as an agent: pass `--allow-agents 1`.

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
- The built MCP server (`node dist/talk_to_figma_mcp/server.js --port=3155`) over stdio: `join_channel`, relay restart with `--allow-agents 1`, then `get_document_info` worked without a new `join_channel` (log: "Rejoined channel testchan after reconnecting").
- Real relay on 3055: the checkout guard refused a worktree, and the busy guard refused while a Landing Factory agent had a command in flight (agentCount 1, one request processing). Minutes later, with agentCount 0, `relay --repo ~/dev/tools/claude-talk-to-figma-mcp --no-build --wait 60` restarted the live relay with its own code: the real plugin reconnected by itself and answered `ping` on `pcgm5u5y`, and the idle MCP servers reconnected (10 connections a few seconds later).
- Not tested live: `plugin` (it drives the Figma UI and restarts the plugin in Franco's open file). Its parts are the existing autolaunch (used live since 2026-12-03) plus a `startedAt` check.
