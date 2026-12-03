# Working in this repo

## Git workflow

- `main` is the only long-lived branch. It tracks our fork (`origin`); the original project is `upstream` (arinspunk/claude-talk-to-figma-mcp). Commit and push to `origin main`.
- Work that happens in a separate worktree/branch is short-lived: branch from the current `main`, and merge it back as soon as it is verified working:
  1. `bun run build` (or `npm run build`) succeeds and `npx jest` passes.
  2. The change is checked for real where possible (plugin in Figma, MCP tool call against the running socket server).
  3. Rebase on / merge the latest `main`, merge into `main`, push, then delete the branch and remove the worktree.
- If you are a dispatched worker (not the main session), do not merge into `main` yourself: once verified, ask the main/coordinator session for approval and let it merge (or merge only after it says yes).
- Don't leave verified work sitting on a branch, and don't start new work on top of an unmerged branch.

## Build notes

- MCP server: `src/talk_to_figma_mcp` → `dist/talk_to_figma_mcp/server.js` (run by Claude with node).
- Socket relay: `src/socket.ts` → `dist/socket.js` (needs Bun). The MCP server autostarts it if nothing listens on port 3055 (`FIGMA_SOCKET_AUTOSTART=0` to disable).
- Figma plugin: `src/claude_mcp_plugin` (no build step; reopen the plugin in Figma to load changes).
- Plugin autolaunch (macOS): when a command gets "No Figma plugin connected", the MCP server focuses the channel's file (`figma://file/<fileKey>`, else cycles tabs by name), clicks Plugins → Development → Claude Talk to Figma Plugin, waits for it to rejoin and retries once. File per channel is learned from `ping` and stored in `~/.claude-talk-to-figma/files.json`. Needs Accessibility permission for the app running the MCP; `FIGMA_PLUGIN_AUTOLAUNCH=0` to disable. See `src/talk_to_figma_mcp/utils/plugin-autolaunch.ts`.
