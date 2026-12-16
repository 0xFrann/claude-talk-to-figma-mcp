#!/usr/bin/env node
/**
 * Reopen (or restart) the Figma plugin for a channel, the same way the MCP
 * server autolaunches it: focus the channel's file, then Plugins → Development
 * → Claude Talk to Figma Plugin. Running the plugin while it is open restarts
 * it, which is how a plugin code change (code.js, ui.html) gets loaded.
 *
 * Usage: node dist/talk_to_figma_mcp/relaunch-plugin.js [channel]
 * Used by scripts/figma-restart.mjs. macOS only; needs Accessibility permission.
 */
import { launchPlugin } from "./utils/plugin-autolaunch";

const channel = process.argv[2] || null;
launchPlugin(channel)
  .then((summary) => {
    process.stdout.write(`${summary}\n`);
  })
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
