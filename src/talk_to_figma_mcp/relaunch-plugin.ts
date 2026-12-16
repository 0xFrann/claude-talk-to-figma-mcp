#!/usr/bin/env node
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
