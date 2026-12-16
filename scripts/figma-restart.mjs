#!/usr/bin/env node
/**
 * figma-restart: load a relay or plugin change without cutting off other agents.
 *
 *   node scripts/figma-restart.mjs relay    rebuild, restart the relay on :3055, check the plugin is back
 *   node scripts/figma-restart.mjs plugin   reopen the Figma plugin in its file (loads code.js / ui.html)
 *   node scripts/figma-restart.mjs all      both
 *   node scripts/figma-restart.mjs status   only print who is connected
 *
 * Options:
 *   --wait <s>          wait up to <s> seconds for other agents to leave instead of refusing
 *   --allow-agents <n>  agents you count as yourself (your own session's MCP if it joined a channel); default 0
 *   --channel <id>      plugin channel to restart/check (default: every channel with a plugin)
 *   --no-build          skip `bun run build`
 *   --repo <dir>        checkout to build and run the relay from (default: this script's checkout).
 *                       From a worktree, point it at the live checkout (~/dev/tools/claude-talk-to-figma-mcp)
 *   --here              allow moving the relay to --repo when it runs from another checkout
 *   --force             restart even with other agents connected (they must recover; see AGENTS.md)
 *   --dry-run           say what would happen, change nothing
 *   --port <n>          relay port (default FIGMA_SOCKET_PORT or 3055)
 *
 * Exit codes: 0 done, 2 refused (other agents connected / lock held), 1 failed.
 * The rule and the recovery steps are in AGENTS.md ("Restarting safely").
 */
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE_DIR = path.join(os.homedir(), ".claude-talk-to-figma");
const LOCK = path.join(STATE_DIR, "restart.lock");
const LOG = path.join(os.tmpdir(), "claude-talk-to-figma-socket.log"); // same log as the MCP autostart

// ─── Arguments ────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const target = argv.find((a) => !a.startsWith("--") && !isOptValue(a)) || "status";
function isOptValue(a) {
  const i = argv.indexOf(a);
  return i > 0 && ["--wait", "--allow-agents", "--channel", "--port", "--repo"].includes(argv[i - 1]);
}
if (!["relay", "plugin", "all", "status"].includes(target)) {
  console.error(`Unknown target "${target}". Use relay, plugin, all or status.`);
  process.exit(1);
}
// The checkout whose dist/ the relay runs from (the live one sessions use), default this one.
const REPO = path.resolve(opt("repo", SCRIPT_REPO));
const PORT = Number(opt("port", process.env.FIGMA_SOCKET_PORT || 3055));
const WAIT_S = Number(opt("wait", 0));
const ALLOW_AGENTS = Number(opt("allow-agents", 0));
const ONLY_CHANNEL = opt("channel", null);
const DRY = flag("dry-run");
const FORCE = flag("force");
const STATUS_URL = `http://127.0.0.1:${PORT}/status`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(msg);

// ─── Relay status ─────────────────────────────────────────────────────────

async function getStatus() {
  try {
    const res = await fetch(STATUS_URL, { signal: AbortSignal.timeout(3000) });
    return await res.json();
  } catch {
    return null;
  }
}

/** Who is connected. `channels` exists from the relay of 2026-12-16 on; older relays only have agentCount. */
function summarize(status) {
  const q = status.queue || {};
  const channels = status.channels || null;
  const agents = channels ? channels.reduce((n, c) => n + c.agents, 0) : q.agentCount || 0;
  const queued = (q.channels || []).reduce((n, c) => n + c.queueDepth, 0);
  const processing = (q.channels || []).some((c) => c.isProcessing);
  const pluginChannels = channels
    ? channels.filter((c) => c.plugins > 0).map((c) => c.channel)
    : (q.channels || []).map((c) => c.channel); // old relay: channels that have a queue
  return {
    agents,
    pending: q.pendingRequests || 0,
    queued,
    processing,
    pluginCount: q.pluginCount || 0,
    connections: status.stats?.activeConnections ?? 0,
    pluginChannels,
    channels,
    exact: Boolean(channels),
  };
}

function describe(s) {
  const per = s.channels
    ? s.channels.map((c) => `${c.channel}: ${c.agents} agent(s), ${c.plugins} plugin(s)`).join("; ") || "no channels"
    : `agentCount=${s.agents} pluginCount=${s.pluginCount} (old relay: no per-channel counts)`;
  return `${per}. In flight: ${s.pending} request(s), ${s.queued} queued${s.processing ? ", one processing" : ""}. ` +
    `Open connections: ${s.connections} (idle MCP servers that never joined a channel are harmless).`;
}

const busyReason = (s) =>
  s.agents > ALLOW_AGENTS
    ? `${s.agents} agent(s) joined to a channel (allowed: ${ALLOW_AGENTS})`
    : s.pending > 0 || s.queued > 0 || s.processing
      ? "commands are in flight"
      : null;

// ─── Relay process ────────────────────────────────────────────────────────

function sh(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

function relayProcess() {
  const pid = sh("lsof", ["-nP", `-iTCP:${PORT}`, "-sTCP:LISTEN", "-t"]).split("\n")[0];
  if (!pid) return null;
  const command = sh("ps", ["-o", "command=", "-p", pid]);
  const cwd = (sh("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"]).split("\n").find((l) => l.startsWith("n")) || "n").slice(1);
  const scriptArg = command.split(/\s+/).find((a) => /socket\.c?js$/.test(a));
  const script = scriptArg ? path.resolve(cwd || "/", scriptArg) : null;
  return { pid: Number(pid), command, script };
}

function findBun() {
  const candidates = [
    process.env.BUN_INSTALL && path.join(process.env.BUN_INSTALL, "bin", "bun"),
    path.join(os.homedir(), ".bun", "bin", "bun"),
    "/opt/homebrew/bin/bun",
    "/usr/local/bin/bun",
    ...(process.env.PATH || "").split(path.delimiter).map((d) => path.join(d, "bun")),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

const portFree = async () => !(await getStatus()) && !relayProcess();

async function restartRelay(proc) {
  const bun = findBun();
  if (!bun) throw new Error("bun not found (the relay needs Bun)");
  const socketJs = path.join(REPO, "dist", "socket.js");
  if (!fs.existsSync(socketJs)) throw new Error(`${socketJs} missing; run bun run build`);

  if (proc) {
    log(`Stopping relay pid ${proc.pid} (${proc.command})`);
    process.kill(proc.pid, "SIGTERM");
    for (let i = 0; i < 40 && !(await portFree()); i++) await sleep(250);
    if (!(await portFree())) {
      log("Relay did not stop in 10 s; sending SIGKILL");
      try { process.kill(proc.pid, "SIGKILL"); } catch {}
      await sleep(500);
    }
  }
  const out = fs.openSync(LOG, "a");
  const child = spawn(bun, ["run", socketJs], {
    detached: true,
    stdio: ["ignore", out, out],
    cwd: REPO,
    env: { ...process.env, FIGMA_SOCKET_PORT: String(PORT) },
  });
  child.unref();
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    if (await getStatus()) {
      log(`Relay started: pid ${child.pid}, port ${PORT}, log ${LOG}`);
      return;
    }
  }
  throw new Error(`relay did not answer ${STATUS_URL} within 10 s; see ${LOG}`);
}

// ─── Plugin ───────────────────────────────────────────────────────────────

/** Join `channel` like an agent, ping the plugin, leave. Resolves with the ping result or null. */
function pingPlugin(channel, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let ws;
    const done = (v) => {
      clearTimeout(timer);
      try { ws.close(); } catch {}
      resolve(v);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    const joinId = randomUUID();
    const pingId = randomUUID();
    try {
      ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    } catch {
      return done(null);
    }
    ws.onerror = () => done(null);
    ws.onopen = () =>
      ws.send(JSON.stringify({ id: joinId, type: "join", channel, sessionId: `figma-restart_${process.pid}` }));
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data).message; } catch { return; }
      if (!m || typeof m !== "object") return;
      if (m.id === joinId) {
        ws.send(JSON.stringify({ id: pingId, type: "message", channel, message: { id: pingId, command: "ping", params: { commandId: pingId } } }));
      } else if (m.id === pingId && !m.command) {
        done(m.error || m.result?.error ? null : m.result);
      }
    };
  });
}

async function waitForPlugin(channel, { seconds, notStartedAt }) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    const r = await pingPlugin(channel);
    if (r && (notStartedAt === undefined || r.startedAt !== notStartedAt)) return r;
    await sleep(1500);
  }
  return null;
}

function relaunchPlugin(channel) {
  const cli = path.join(REPO, "dist", "talk_to_figma_mcp", "relaunch-plugin.js");
  if (!fs.existsSync(cli)) throw new Error(`${cli} missing; run bun run build`);
  return execFileSync(process.execPath, [cli, channel], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 90_000 }).trim();
}

function rememberedChannels() {
  try {
    return Object.keys(JSON.parse(fs.readFileSync(path.join(STATE_DIR, "files.json"), "utf8")));
  } catch {
    return [];
  }
}

// ─── MCP servers ──────────────────────────────────────────────────────────

function staleMcpServers() {
  const serverJs = path.join(REPO, "dist", "talk_to_figma_mcp", "server.js");
  let built;
  try { built = fs.statSync(serverJs).mtimeMs; } catch { return null; }
  const rows = sh("ps", ["-axo", "pid=,lstart=,command="]).split("\n").filter((l) => l.includes(serverJs));
  const stale = rows.filter((l) => {
    const m = l.trim().match(/^(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})/);
    return m && new Date(m[2]).getTime() < built;
  });
  return { total: rows.length, stale: stale.length };
}

// ─── Lock ─────────────────────────────────────────────────────────────────

function takeLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  try {
    const pid = Number(fs.readFileSync(LOCK, "utf8"));
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        return pid; // another restart is running
      } catch {}
    }
  } catch {}
  fs.writeFileSync(LOCK, String(process.pid));
  process.on("exit", () => { try { fs.unlinkSync(LOCK); } catch {} });
  return null;
}

// ─── Main ─────────────────────────────────────────────────────────────────

async function main() {
  let status = await getStatus();
  const proc = relayProcess();
  log(`Relay ${STATUS_URL}: ${status ? `up (pid ${proc?.pid ?? "?"}, ${proc?.script ?? proc?.command ?? "?"})` : "down"}`);
  if (status) log(describe(summarize(status)));
  if (target === "status") return 0;

  const holder = takeLock();
  if (holder) {
    console.error(`Refused: another figma-restart (pid ${holder}) is running.`);
    return 2;
  }

  const doRelay = target === "relay" || target === "all";
  const doPlugin = target === "plugin" || target === "all";

  if (doRelay && proc?.script && proc.script !== path.join(REPO, "dist", "socket.js") && !flag("here")) {
    console.error(
      `Refused: the running relay comes from ${proc.script}, not this checkout (${REPO}).\n` +
      `Pass --repo <that checkout> (after merging and pulling there), or --here to move the relay to this one.`
    );
    return 2;
  }

  // Never restart under other agents' feet.
  if (status) {
    let s = summarize(status);
    let reason = busyReason(s);
    const until = Date.now() + WAIT_S * 1000;
    while (reason && !FORCE && Date.now() < until) {
      log(`Waiting: ${reason}…`);
      await sleep(5000);
      status = await getStatus();
      if (!status) { reason = null; break; }
      s = summarize(status);
      reason = busyReason(s);
    }
    if (reason && !FORCE) {
      console.error(
        `Refused: ${reason}. ${describe(s)}\n` +
        `Never restart while other agents are connected. Wait (--wait <s>) or ask them to finish.`
      );
      return 2;
    }
    if (reason && FORCE) {
      log(`--force: restarting although ${reason}. Connected agents must recover (AGENTS.md, "Restarting safely"):`);
      log("  their in-flight command fails; they retry it after checking whether it applied (get_node_info).");
    }
  }

  const before = status ? summarize(status) : null;
  const channels = ONLY_CHANNEL
    ? [ONLY_CHANNEL]
    : before?.pluginChannels.length ? before.pluginChannels : rememberedChannels();

  if (DRY) {
    log(`Dry run. Would: ${flag("no-build") ? "" : "bun run build; "}` +
      `${doRelay ? `restart the relay from ${REPO}/dist/socket.js; ` : ""}` +
      `${doPlugin ? `reopen the plugin for ${channels.join(", ") || "(no known channel)"}; ` : ""}` +
      `check the plugin answers on ${channels.join(", ") || "(no known channel)"}.`);
    return 0;
  }

  if (!flag("no-build")) {
    log("Building (bun run build)…");
    const bun = findBun();
    if (!bun) throw new Error("bun not found");
    execFileSync(bun, ["run", "build"], { cwd: REPO, stdio: ["ignore", "ignore", "inherit"] });
  }

  // Note each plugin's startedAt so a reopen can be told apart from the old copy.
  const startedAt = {};
  if (doPlugin && status) {
    for (const ch of channels) startedAt[ch] = (await pingPlugin(ch))?.startedAt;
  }

  if (doRelay) await restartRelay(status ? proc : null);

  let ok = true;
  for (const ch of channels) {
    if (doPlugin) {
      try {
        log(`Plugin ${ch}: ${relaunchPlugin(ch)}`);
      } catch (e) {
        ok = false;
        log(`Plugin ${ch}: reopen failed: ${(e.stderr || e.message || String(e)).toString().trim()}`);
        continue;
      }
    }
    const r = await waitForPlugin(ch, {
      seconds: 45,
      notStartedAt: doPlugin && startedAt[ch] ? startedAt[ch] : undefined,
    });
    if (r) log(`Plugin ${ch}: answers ping (file "${r.fileName}", started ${r.startedAt ?? "before startedAt existed"}).`);
    else {
      ok = false;
      log(`Plugin ${ch}: no answer within 45 s. The next agent command autolaunches it; if that fails, open it in Figma.`);
    }
  }
  if (!channels.length) log("No plugin channel known: nothing to check. Agents' first command autolaunches the plugin.");

  const mcp = staleMcpServers();
  if (mcp && mcp.stale > 0) {
    log(`${mcp.stale} of ${mcp.total} MCP server process(es) started before this build and still run the old MCP code. ` +
      "That only matters for MCP-side changes: each session picks them up after /mcp → Reconnect (or a new session).");
  }
  status = await getStatus();
  if (status) log(`Now: ${describe(summarize(status))}`);
  return ok ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(`figma-restart failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
