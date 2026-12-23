#!/usr/bin/env node
// SPIKE: builds the throwaway probe plugin (own port 3999, own channel) from this worktree plus outline.js.
//   node spike/figma-outline/build-probe.mjs <out folder registered in Figma>
import fs from "fs"; import path from "path"; import { fileURLToPath } from "url";
const here = path.dirname(fileURLToPath(import.meta.url)), repo = path.resolve(here, "../.."), out = process.argv[2];
if (!out) throw new Error("Missing the output folder");
const src = (f) => fs.readFileSync(path.join(repo, "src/claude_mcp_plugin", f), "utf8");
const swap = (text, from, to) => { if (!text.includes(from)) throw new Error("not found: " + from); return text.replace(from, to); };
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "code.js"), [src("code.js"), ...["outline.js", "extra.js"].map((f) => fs.readFileSync(path.join(here, f), "utf8"))].join("\n"));
let ui = src("ui.html");
ui = swap(ui, 'this.state.channel = CHANNEL_RE.test(msg.channel || "") ? msg.channel : this.generateChannelName();', 'this.state.channel = "devprobe1";');
fs.writeFileSync(path.join(out, "ui.html"), swap(ui, "serverPort: 3055,", "serverPort: 3999,"));
const m = JSON.parse(src("manifest.json"));
Object.assign(m, { name: "Talk to Figma DEV probe", id: "claude-mcp-plugin-dev-probe" });
m.networkAccess.devAllowedDomains = ["http://localhost:3999", "ws://localhost:3999"];
fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(m, null, 2));
