#!/usr/bin/env node
import { parseFileKey } from "./utils/connect-file";
import { getRememberedFile, openPlugin, withLaunchLock } from "./utils/plugin-autolaunch";

/** Usage: relaunch-plugin.js <channel | Figma link | fileKey>. Restarts the plugin if it is running there. */
async function main() {
  const target = process.argv[2];
  if (!target) throw new Error("Say which file: a channel, a Figma link or a fileKey");
  const fileKey = getRememberedFile(target)?.fileKey || parseFileKey(target);
  // figma-restart.mjs gives this 90 s: leave room for opening the file after the wait.
  return withLaunchLock(() => openPlugin(fileKey), 30_000);
}

main()
  .then((summary) => {
    process.stdout.write(`${summary}\n`);
  })
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
