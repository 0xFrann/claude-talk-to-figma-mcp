#!/usr/bin/env node
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = `figma-restart: load a change into the running relay, plugin or live checkout without cutting off other agents.

  node scripts/figma-restart.mjs status    who is connected and whether anything is in flight
  node scripts/figma-restart.mjs sessions  which version of the MCP server each open session runs (reads only)
  node scripts/figma-restart.mjs relay     build, restart the relay, check the plugin answers
  node scripts/figma-restart.mjs plugin    build, reopen the Figma plugin, check it answers
  node scripts/figma-restart.mjs all       relay and plugin
  node scripts/figma-restart.mjs deploy    move the live checkout from its last completed deploy to origin/main, build,
                                           restart what changed, roll back if it doesn't work, tag live-*/rollback-*
  node scripts/figma-restart.mjs start     start the relay if nothing listens on the port (no build, no wait)
  node scripts/figma-restart.mjs install-service    hand the relay to launchd, which keeps one running (macOS, once per user)
  node scripts/figma-restart.mjs uninstall-service  take it back from launchd and start it detached

Options:
  --repo <dir>     checkout to act on (default FIGMA_LIVE_CHECKOUT, else this script's checkout)
  --idle <s>       seconds without commands before a restart (default 120)
  --wait <s>       give up after <s> seconds of waiting for quiet (default: --idle)
  --channel <id>   plugin channel to restart and check (default: every channel with a plugin)
  --ref <ref>      what deploy moves to (default origin/main)
  --retry <tag>    deploy again a commit that was rolled back, when the cause was not the commit
                   (repeat it for each rollback that deploy lists)
  --ping-timeout <s>  seconds a plugin has to answer after a restart (default 45)
  --reload-wait <s>   seconds to wait for a plugin to reload by itself after code.js changed (default 15)
  --rollback-wait <s> seconds a rollback waits for an agent's command before it postpones itself (default 60)
  --drop-unverified <channel>  stop checking a plugin left unchecked by a failed rollback, because its file was closed on purpose
                   (repeat it for each channel; it goes in the output and in the tag)
  --no-build       skip bun run build (relay, plugin, all)
  --no-record      do not tag the deploy or restart
  --here           allow moving the relay to --repo when it runs from another checkout
  --force          restart even with commands in flight (only with Franco's go: it cuts other agents' commands)
  --dry-run        say what would happen, change nothing
  --port <n>       relay port (default FIGMA_SOCKET_PORT or 3055)

Exit codes: 0 done, 2 refused (usually nothing was restarted; the output says if plugins were reloaded and put back), 1 failed (a rollback, or one postponed: the output says which). See docs/restarting.md and docs/ops.md.`;

const WebSocketClient = globalThis.WebSocket ?? (await import("ws")).default;
const SCRIPT_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE_DIR = path.join(os.homedir(), ".claude-talk-to-figma");
const LOCK = path.join(STATE_DIR, "restart.lock");
const LOG = path.join(os.tmpdir(), "claude-talk-to-figma-socket.log");

const argv = process.argv.slice(2);
const VALUE_OPTS = ["--wait", "--idle", "--channel", "--port", "--repo", "--ref", "--retry", "--ping-timeout", "--reload-wait", "--rollback-wait", "--drop-unverified"];
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const positional = argv.filter((a, i) => !a.startsWith("--") && !VALUE_OPTS.includes(argv[i - 1]));
const target = positional[0] || "status";
const TARGETS = ["relay", "plugin", "all", "status", "sessions", "deploy", "start", "install-service", "uninstall-service", "help"];
if (flag("help") || target === "help") {
  console.log(USAGE);
  process.exit(0);
}
if (!TARGETS.includes(target)) {
  console.error(`Unknown target "${target}".\n\n${USAGE}`);
  process.exit(1);
}

const REPO_ARG = path.resolve(opt("repo", process.env.FIGMA_LIVE_CHECKOUT || SCRIPT_REPO));
const REPO = fs.existsSync(REPO_ARG) ? fs.realpathSync(REPO_ARG) : REPO_ARG;
const PORT = Number(opt("port", process.env.FIGMA_SOCKET_PORT || 3055));
const IDLE_S = Number(opt("idle", 120));
const WAIT_S = Math.max(Number(opt("wait", IDLE_S)), IDLE_S);
const ONLY_CHANNEL = opt("channel", null);
const REF = opt("ref", "origin/main");
const RETRY = argv.filter((_, i) => argv[i - 1] === "--retry");
const DROP_UNVERIFIED = argv.filter((_, i) => argv[i - 1] === "--drop-unverified");
const PING_TIMEOUT_S = Number(opt("ping-timeout", 45));
const RELOAD_WAIT_S = Number(opt("reload-wait", 15));
const ROLLBACK_WAIT_S = Number(opt("rollback-wait", 60));
const SESSIONS_WAIT_S = 20;
const DRY = flag("dry-run");
const FORCE = flag("force");
const RECORD = !flag("no-record");
const SERVICE = `dev.claude-talk-to-figma.relay${PORT === 3055 ? "" : `-${PORT}`}`;
const SERVICE_PLIST = path.join(os.homedir(), "Library", "LaunchAgents", `${SERVICE}.plist`);
const SERVICE_DOMAIN = `gui/${process.getuid?.()}`;
const STATUS_URL = `http://127.0.0.1:${PORT}/status`;
const WHO = process.env.ORCA_AGENT_SESSION_ID
  ? `orca_session_id:${process.env.ORCA_AGENT_SESSION_ID}`
  : process.env.CLAUDE_CODE_SESSION_ID
    ? `claude_session_id:${process.env.CLAUDE_CODE_SESSION_ID}`
    : `${os.userInfo().username}@${os.hostname()}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(msg);

class Refused extends Error {}

async function getStatus() {
  try {
    const res = await fetch(STATUS_URL, { signal: AbortSignal.timeout(3000) });
    return await res.json();
  } catch {
    return null;
  }
}

function summarize(status) {
  const q = status.queue || {};
  const channels = status.channels || null;
  const agents = channels ? channels.reduce((n, c) => n + c.agents, 0) : q.agentCount || 0;
  const queued = (q.channels || []).reduce((n, c) => n + c.queueDepth, 0);
  const processing = (q.channels || []).some((c) => c.isProcessing);
  const pluginChannels = channels
    ? channels.filter((c) => c.plugins > 0).map((c) => c.channel)
    : (q.channels || []).map((c) => c.channel);
  return {
    agents,
    pending: q.pendingRequests || 0,
    queued,
    processing,
    commandsSeen: status.stats?.queuedCommands ?? 0,
    pluginCount: q.pluginCount || 0,
    connections: status.stats?.activeConnections ?? 0,
    pluginChannels,
    channels,
  };
}

function describe(s) {
  const per = s.channels
    ? s.channels.map((c) => `${c.channel}: ${c.agents} agent(s), ${c.plugins} plugin(s)`).join("; ") || "no channels"
    : `agentCount=${s.agents} pluginCount=${s.pluginCount} (old relay: no per-channel counts)`;
  return `${per}. In flight: ${s.pending} request(s), ${s.queued} queued${s.processing ? ", one processing" : ""}. ` +
    `Open connections: ${s.connections}.`;
}

const inFlight = (s) => s.pending > 0 || s.queued > 0 || s.processing;

const agentInFlight = (status, s) =>
  status && status.queue && Array.isArray(status.queue.channels)
    ? status.queue.channels.some((c) => agentWorkOn(status, c.channel))
    : inFlight(s);

function listening() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: PORT });
    const done = (v) => {
      socket.destroy();
      resolve(v);
    };
    socket.setTimeout(2000, () => done(true));
    socket.on("connect", () => done(true));
    socket.on("error", () => done(false));
  });
}

async function relayState() {
  const status = await getStatus();
  if (status) return { state: "up", status, s: summarize(status) };
  return { state: (await listening()) ? "unresponsive" : "down", status: null, s: null };
}

class QuietWatch {
  quietSince = null;
  lastSeen = null;
  down = false;
  agents = 0;
  waited = 0;
  reason = null;
  last = null;

  async poll({ ownCommands = 0 } = {}) {
    const { state, status, s } = await relayState();
    const now = Date.now();
    this.last = s;
    this.down = state === "down";
    if (state !== "up") {
      this.quietSince = null;
      this.lastSeen = null;
      this.reason = this.down ? null : "the relay is running but does not answer /status";
      return;
    }
    this.agents = s.agents;
    const expected = this.lastSeen === null ? null : this.lastSeen + ownCommands;
    if (agentInFlight(status, s)) {
      this.quietSince = null;
      this.reason = "commands are in flight";
    } else {
      if (this.quietSince === null || s.commandsSeen !== expected) this.quietSince = now;
      this.reason = `the relay has not been seen quiet for ${IDLE_S} s`;
    }
    this.lastSeen = s.commandsSeen;
  }

  get quiet() {
    return this.down || (this.quietSince !== null && Date.now() - this.quietSince >= IDLE_S * 1000);
  }

  async wait() {
    const started = Date.now();
    await this.poll();
    while (!this.quiet && Date.now() - started < WAIT_S * 1000 + 500) {
      const left = this.quietSince === null ? 1000 : IDLE_S * 1000 - (Date.now() - this.quietSince);
      await sleep(Math.min(5000, Math.max(100, left)));
      await this.poll();
    }
    this.waited += Math.round((Date.now() - started) / 1000);
    return this.quiet;
  }
}

function sh(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

const git = (...args) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitOk = (...args) => {
  try {
    git(...args);
    return true;
  } catch {
    return false;
  }
};

function relayProcess() {
  const pid = sh("lsof", ["-nP", `-iTCP:${PORT}`, "-sTCP:LISTEN", "-t"]).split("\n")[0];
  if (!pid) return null;
  const command = sh("ps", ["-o", "command=", "-p", pid]);
  const cwd = (sh("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"]).split("\n").find((l) => l.startsWith("n")) || "n").slice(1);
  const scriptArg = command.split(/\s+/).find((a) => /socket\.c?js$/.test(a));
  const resolved = scriptArg ? path.resolve(cwd || "/", scriptArg) : null;
  const script = resolved && fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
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

function build() {
  log("Building (bun run build)…");
  bun(["run", "build"]);
}

function bun(args) {
  const bin = findBun();
  if (!bin) throw new Error("bun not found");
  execFileSync(bin, args, { cwd: REPO, stdio: ["ignore", "ignore", "inherit"] });
}

const portFree = async () => !(await listening());

// WHY: agent apps find what a session left running by the variables it inherited, and kill it when the session closes.
function relayEnv() {
  if (process.platform === "win32") return { ...process.env, FIGMA_SOCKET_PORT: String(PORT) };
  const keep = Object.entries(process.env).filter(([k]) =>
    ["HOME", "TMPDIR", "USER", "LOGNAME", "LANG", "BUN_INSTALL"].includes(k) || k.startsWith("FIGMA_SOCKET_"));
  return { ...Object.fromEntries(keep), FIGMA_SOCKET_PORT: String(PORT) };
}

const LAUNCHCTL_TIMEOUT_MS = Number(process.env.FIGMA_RESTART_LAUNCHCTL_TIMEOUT_MS) || 15_000;

// EXTERNAL: kickstart blocks for up to 10 s when the job has just run, and forever when launchd cannot run it at all.
function launchctl(...args) {
  try {
    execFileSync("launchctl", args, { stdio: ["ignore", "ignore", "pipe"], timeout: LAUNCHCTL_TIMEOUT_MS, killSignal: "SIGKILL" });
  } catch (e) {
    throw new Error(e.code === "ETIMEDOUT"
      ? `launchctl ${args[0]} did not finish in ${LAUNCHCTL_TIMEOUT_MS / 1000} s`
      : (e.stderr || e.message).toString().trim());
  }
}

// WHY: launchd opens this file again on every try and never limits it; a relay that cannot start would fill it for weeks.
const RUN_CAPPED = 'if [ "$(wc -c < "$3")" -gt 1000000 ]; then mv -f "$3" "$3.1"; fi; exec "$1" run "$2"';

function servicePlist(bin) {
  const xml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // WHY: the service outlives its installer, whose TMPDIR may belong to a session.
  const tmp = path.resolve(sh("getconf", ["DARWIN_USER_TEMP_DIR"]) || os.tmpdir());
  const out = path.join(tmp, path.basename(LOG));
  const env = Object.entries({ ...relayEnv(), TMPDIR: tmp });
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>${xml(RUN_CAPPED)}</string>
    <string>relay</string>
    <string>${xml(bin)}</string>
    <string>${xml(path.join(REPO, "dist", "socket.js"))}</string>
    <string>${xml(out)}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(REPO)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${env.map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${xml(out)}</string>
  <key>StandardErrorPath</key><string>${xml(out)}</string>
</dict>
</plist>
`;
}

const serviceInstalled = () => fs.existsSync(SERVICE_PLIST);

function serviceState() {
  const out = sh("launchctl", ["print", `${SERVICE_DOMAIN}/${SERVICE}`]);
  return { loaded: out !== "", pid: Number(/^\s*pid = (\d+)/m.exec(out)?.[1]) || null };
}

function startService() {
  const bin = /<string>relay<\/string>\s*<string>(.*)<\/string>/.exec(fs.readFileSync(SERVICE_PLIST, "utf8"))?.[1]
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  if (bin && !fs.existsSync(bin)) throw new Error(`the bun it runs, ${bin}, is gone`);
  if (serviceState().loaded) launchctl("kickstart", `${SERVICE_DOMAIN}/${SERVICE}`);
  else launchctl("bootstrap", SERVICE_DOMAIN, SERVICE_PLIST);
}

async function unloadService() {
  if (!serviceState().loaded) return;
  launchctl("bootout", `${SERVICE_DOMAIN}/${SERVICE}`);
  for (let i = 0; i < 40 && serviceState().loaded; i++) await sleep(250);
}

const relayGone = async (pid) => (await portFree()) || ![pid, undefined].includes(relayProcess()?.pid);


async function restartRelay(proc) {
  const bin = findBun();
  if (!bin) throw new Error("bun not found (the relay needs Bun)");
  const socketJs = path.join(REPO, "dist", "socket.js");
  if (!fs.existsSync(socketJs)) throw new Error(`${socketJs} missing; run bun run build`);
  if (proc) {
    log(`Stopping relay pid ${proc.pid} (${proc.command})`);
    process.kill(proc.pid, "SIGTERM");
    for (let i = 0; i < 40 && !(await relayGone(proc.pid)); i++) await sleep(250);
    if (!(await relayGone(proc.pid))) {
      log("Relay did not stop in 10 s; sending SIGKILL");
      try { process.kill(proc.pid, "SIGKILL"); } catch {}
      await sleep(500);
    }
  }
  let how = "detached";
  if (serviceInstalled()) {
    try {
      startService();
      how = `launchd ${SERVICE}`;
    } catch (e) {
      log(`launchd could not start ${SERVICE} (${e.message}); starting the relay detached. Nothing restarts it if it dies. To repair it: node scripts/figma-restart.mjs install-service --repo ${REPO} --wait 900`);
    }
  }
  if (how === "detached") {
    const out = fs.openSync(LOG, "a");
    spawn(bin, ["run", socketJs], { detached: true, stdio: ["ignore", out, out], cwd: REPO, env: relayEnv() }).unref();
  }
  // EXTERNAL: launchd waits 10 s before it starts again a job that ran for less than that.
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    if (await getStatus()) {
      log(`Relay started: pid ${relayProcess()?.pid ?? "?"}, port ${PORT}, ${how}, log ${LOG}`);
      return;
    }
  }
  throw new Error(`relay did not answer ${STATUS_URL} within 20 s; see ${LOG}`);
}

const COMMAND_TIMEOUT_MS = (() => {
  const value = Number(process.env.FIGMA_SOCKET_COMMAND_TIMEOUT_MS);
  return Number.isInteger(value) && value >= 90_000 ? value : 120_000;
})();
const ownBusy = new Map();
const mutePlugins = new Set();

function channelLoad(status, channel) {
  const entry = ((status && status.queue && status.queue.channels) || []).find((c) => c.channel === channel);
  return entry ? { queued: entry.queueDepth, processing: entry.isProcessing } : { queued: 0, processing: false };
}

function agentWorkOn(status, channel) {
  const { queued, processing } = channelLoad(status, channel);
  const own = ownBusy.get(channel);
  const ours = processing && own !== undefined && Date.now() < own ? 1 : 0;
  return queued + (processing ? 1 : 0) - ours > 0;
}

async function pingPlugin(channel, timeoutMs = 4000) {
  const before = await getStatus();
  const idle = !before || (() => {
    const load = channelLoad(before, channel);
    return !load.processing && load.queued === 0;
  })();
  const out = await sendPing(channel, timeoutMs);
  if (out.result) ownBusy.delete(channel);
  else if (idle && out.sent) ownBusy.set(channel, Date.now() + COMMAND_TIMEOUT_MS + 3000);
  return out;
}

function sendPing(channel, timeoutMs) {
  return new Promise((resolve) => {
    let ws;
    let sent = 0;
    const done = (result) => {
      clearTimeout(timer);
      try { ws.close(); } catch {}
      resolve({ sent, result });
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    const joinId = randomUUID();
    const pingId = randomUUID();
    try {
      ws = new WebSocketClient(`ws://127.0.0.1:${PORT}`);
    } catch {
      return done(null);
    }
    ws.onerror = () => done(null);
    ws.onopen = () =>
      ws.send(JSON.stringify({ id: joinId, type: "join", channel, sessionId: `figma-restart_${process.pid}_${randomUUID()}` }));
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data).message; } catch { return; }
      if (!m || typeof m !== "object") return;
      if (m.id === joinId) {
        ws.send(JSON.stringify({ id: pingId, type: "message", channel, message: { id: pingId, command: "ping", params: { commandId: pingId } } }));
        sent = 1;
      } else if (m.id === pingId && !m.command) {
        done(m.error || m.result?.error ? null : m.result);
      }
    };
  });
}

function startedAfter(startedAt, notBefore) {
  const time = Date.parse(String(startedAt ?? ""));
  return Number.isFinite(time) && time >= notBefore;
}

async function waitForPlugin(channel, notStartedAt, notBefore = null) {
  const until = Date.now() + PING_TIMEOUT_S * 1000;
  let old = null;
  while (Date.now() < until) {
    const { result } = await pingPlugin(channel);
    if (result) {
      if (notStartedAt) {
        if (result.startedAt !== notStartedAt) return { answer: result, old: null };
      } else if (notBefore === null || startedAfter(result.startedAt, notBefore)) {
        return { answer: result, old: null };
      }
      old = result;
    }
    await sleep(1000);
  }
  return { answer: null, old };
}

function checkMcpStarts() {
  const serverJs = path.join(REPO, "dist", "talk_to_figma_mcp", "server.js");
  return new Promise((resolve, reject) => {
    // WHY: without FIGMA_KEEPER=0 it would start the published version instead of the one just built.
    const child = spawn(process.execPath, [serverJs, "--port=1"], {
      cwd: REPO,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, FIGMA_SOCKET_AUTOSTART: "0", FIGMA_PLUGIN_AUTOLAUNCH: "0", FIGMA_KEEPER: "0" },
    });
    let out = "";
    let err = "";
    let tools = null;
    let problem = "it exited before answering";
    const stop = (why) => {
      problem = why;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop("it did not answer initialize and tools/list within 20 s"), 20_000);
    const send = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
    child.stdin.on("error", () => {});
    child.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
    child.stdout.on("data", (d) => {
      out += d;
      const lines = out.split("\n");
      out = lines.pop();
      for (const line of lines) {
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.error) return stop(`it answered with an error: ${m.error.message}`);
        if (m.id === 1) {
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/list", params: {} });
        } else if (m.id === 2) {
          tools = m.result?.tools?.length || 0;
          stop("it lists no tools");
        }
      }
    });
    child.on("error", (e) => stop(e.message));
    child.on("close", () => {
      clearTimeout(timer);
      if (tools) {
        log(`MCP server starts and lists ${tools} tools.`);
        return resolve();
      }
      const cause = err.split("\n").find((l) => /error/i.test(l))?.trim();
      reject(new Error(`the built MCP server does not start: ${problem}${cause ? ` (${cause})` : ""}`));
    });
    send({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "figma-restart", version: "1" } } });
  });
}

function screenState() {
  const forced = process.env.FIGMA_RESTART_SCREEN_LOCKED;
  if (forced) {
    const value = forced.startsWith("file:") ? fs.readFileSync(forced.slice(5), "utf8").trim() : forced;
    return value === "1" ? "locked" : value === "0" ? "unlocked" : "unknown";
  }
  if (process.platform !== "darwin") return "unlocked";
  try {
    const out = execFileSync("ioreg", ["-n", "Root", "-d1", "-a"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
    if (/<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(out)) return "locked";
    return out.includes("<plist") ? "unlocked" : "unknown";
  } catch {
    return "unknown";
  }
}

function menuBlocked() {
  const state = screenState();
  if (state === "unlocked") return null;
  return state === "locked"
    ? "the screen is locked and the Figma menu cannot be used"
    : "could not read whether the screen is locked (ioreg failed or gave no answer), and the Figma menu needs it unlocked";
}

async function waitForReload(channel, since) {
  const until = Date.now() + RELOAD_WAIT_S * 1000;
  for (;;) {
    const { result } = await pingPlugin(channel);
    if (result && startedAfter(result.startedAt, since)) return result;
    if (Date.now() >= until) return null;
    await sleep(500);
  }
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

const LIVE_DIR = path.join(REPO, ".figma-live");
const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
};
const publishedVersion = () => readJson(path.join(LIVE_DIR, "current.json"));

const SESSIONS_DIR = path.join(LIVE_DIR, "sessions");

function openSessions() {
  const serverJs = path.join(REPO, "dist", "talk_to_figma_mcp", "server.js");
  const current = publishedVersion();
  const servers = sh("ps", ["-axo", "pid=,command="]).split("\n")
    .map((l) => l.trim().match(/^(\d+)\s+(.*server\.js.*)$/)).filter(Boolean);
  const open = servers.flatMap(([, pid, command]) => {
    const s = readJson(path.join(SESSIONS_DIR, `${pid}.json`));
    if (s) return [{ ...s, state: s.id === current?.id ? "current" : "behind" }];
    return command.includes(` ${serverJs}`) ? [{ pid: Number(pid), state: "manual" }] : [];
  });
  const files = fs.existsSync(SESSIONS_DIR) ? fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith(".json")) : [];
  const ended = files.map((f) => readJson(path.join(SESSIONS_DIR, f))).filter((s) => s?.ended).map((s) => ({ ...s, state: "ended" }));
  return [...open.filter((s) => !s.ended), ...ended];
}

function describeSessions(list) {
  const current = publishedVersion();
  const count = (state) => list.filter((s) => s.state === state).length;
  const ended = count("ended");
  const label = { current: "", behind: " (behind)", ended: " (ENDED: its server failed)" };
  const rows = list.map((s) => s.state === "manual"
    ? `  pid ${s.pid}: opened before sessions updated by themselves; it keeps the build it started with until it is restarted`
    : `  pid ${s.pid}: ${s.sha.slice(0, 12)}${label[s.state]}, channel ${s.channel ?? "none"}, ${s.cwd}${s.session ? `, session ${s.session}` : ""}${s.note ? `. ${s.note}` : ""}`);
  return [
    `Published version: ${current ? `${current.sha.slice(0, 12)} (${current.at})` : "none"}.`,
    `Open sessions: ${list.length - ended}. On it: ${count("current")}, behind: ${count("behind")}, need one restart by hand: ${count("manual")}.${ended ? ` Ended by a failure since the last publish: ${ended}.` : ""}`,
    ...rows,
  ].join("\n");
}

function publishMcp(sha) {
  const built = fs.readFileSync(path.join(REPO, "dist", "talk_to_figma_mcp", "tools-server.js"));
  const lock = path.join(REPO, "bun.lock");
  // WHY: the id is the content, so a deploy that does not change the server does not restart it in every session.
  const hash = createHash("sha256").update(built);
  if (fs.existsSync(lock)) hash.update(fs.readFileSync(lock));
  const id = hash.digest("hex").slice(0, 16);
  const versions = path.join(LIVE_DIR, "versions");
  const server = path.join("versions", id, "server.js");
  fs.mkdirSync(path.join(versions, id), { recursive: true });
  // WHY: it ignores itself, so the checkout stays clean even on a commit whose .gitignore does not know it.
  fs.writeFileSync(path.join(LIVE_DIR, ".gitignore"), "*\n");
  const writeWhole = (file, data) => {
    fs.writeFileSync(`${file}.tmp`, data);
    fs.renameSync(`${file}.tmp`, file);
  };
  writeWhole(path.join(LIVE_DIR, server), built);
  const previous = publishedVersion();
  writeWhole(path.join(LIVE_DIR, "current.json"), `${JSON.stringify({ id, sha, at: new Date().toISOString(), server }, null, 2)}\n`);
  const open = openSessions().filter((s) => s.state !== "ended");
  const used = new Set([id, previous?.id, ...open.flatMap((s) => [s.id, s.previous])]);
  for (const old of fs.readdirSync(versions)) {
    if (!used.has(old)) fs.rmSync(path.join(versions, old), { recursive: true, force: true });
  }
  if (!fs.existsSync(SESSIONS_DIR)) return;
  for (const file of fs.readdirSync(SESSIONS_DIR)) {
    if (!open.some((s) => file === `${s.pid}.json`)) fs.rmSync(path.join(SESSIONS_DIR, file), { force: true });
  }
}

async function updateSessions(sha) {
  try {
    publishMcp(sha);
  } catch (e) {
    log(`The deploy is done, but the MCP server was not published to the open sessions: ${e.message}. Run deploy again to publish it.`);
    return;
  }
  const until = Date.now() + SESSIONS_WAIT_S * 1000;
  let list = openSessions();
  while (list.some((s) => s.state === "behind") && Date.now() < until) {
    await sleep(500);
    list = openSessions();
  }
  log(describeSessions(list));
}

function takeLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(LOCK, String(process.pid), { flag: "wx" });
      process.on("exit", () => { try { fs.unlinkSync(LOCK); } catch {} });
      return null;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    const pid = Number(fs.readFileSync(LOCK, "utf8"));
    try {
      process.kill(pid, 0);
      return pid;
    } catch {
      fs.rmSync(LOCK, { force: true });
    }
  }
  return "unknown";
}

function checkRelayOrigin(proc) {
  const socketJs = path.join(REPO, "dist", "socket.js");
  if (target !== "install-service" && serviceInstalled() && !fs.readFileSync(SERVICE_PLIST, "utf8").includes(`<string>${socketJs}</string>`)) {
    throw new Refused(`launchd keeps the relay of another checkout (${SERVICE_PLIST}). Pass --repo <that checkout>, or run install-service from this one.`);
  }
  if (proc?.script && proc.script !== path.join(REPO, "dist", "socket.js") && !flag("here")) {
    throw new Refused(
      `the running relay comes from ${proc.script}, not ${REPO}. ` +
      `Pass --repo <that checkout>, or --here to move the relay to this one.`
    );
  }
}

async function ensureQuiet(watch) {
  if (await watch.wait()) return;
  if (FORCE) {
    log(`--force: going ahead although ${watch.reason}. Agents with a command in flight must check whether it applied before retrying (docs/restarting.md).`);
    watch.forced = true;
    return;
  }
  throw new Refused(`${watch.reason} (waited ${watch.waited} s).${watch.last ? ` ${describe(watch.last)}` : ""} Nothing was restarted; try again later or pass --wait <s>.`);
}

async function settleQuiet(watch, sent) {
  if (watch.forced) return;
  await watch.poll({ ownCommands: sent });
  if (!watch.quiet) await ensureQuiet(watch);
}

async function quietBaseline(watch) {
  await ensureQuiet(watch);
  const { status, s } = await relayState();
  const connected = status ? s.pluginChannels.filter((ch) => !ONLY_CHANNEL || ch === ONLY_CHANNEL) : [];
  const startedAt = {};
  const answering = [];
  let sent = 0;
  for (const ch of connected) {
    const ping = await pingPlugin(ch);
    sent += ping.sent;
    if (!ping.result) {
      log(`Plugin ${ch}: connected but does not answer ping; its answer is not required after the restart.`);
      continue;
    }
    answering.push(ch);
    startedAt[ch] = ping.result.startedAt;
  }
  await settleQuiet(watch, sent);
  return { connected, answering, startedAt };
}

async function restartPieces({ relay, reopen, expect, startedAt = {}, since = null, onRestart = () => {} }) {
  if (relay) {
    const proc = relayProcess();
    if (!proc && (await listening())) throw new Error(`something listens on port ${PORT} but its process could not be found`);
    onRestart({ relay: true });
    await restartRelay(proc);
  }
  const failed = new Set();
  const reasons = [];
  const reloaded = new Set();
  const reopenedAt = {};
  const fail = (ch, message) => {
    failed.add(ch);
    reasons.push(message);
    log(`Plugin ${ch}: ${message}`);
  };
  for (const ch of reopen) onRestart({ plugin: ch });
  if (since !== null && reopen.length) {
    const waited = await Promise.all(reopen.map((ch) => waitForReload(ch, since)));
    reopen.forEach((ch, i) => {
      if (!waited[i]) return;
      reloaded.add(ch);
      log(`Plugin ${ch}: reloaded by itself after the files changed (started ${waited[i].startedAt}); the menu and the screen were not used.`);
    });
  }
  for (const ch of reopen) {
    if (reloaded.has(ch)) continue;
    const blocked = menuBlocked();
    if (blocked) {
      fail(ch, since !== null ? `did not reload by itself within ${RELOAD_WAIT_S} s after code.js changed, and ${blocked}.` : `${blocked}.`);
      continue;
    }
    reopenedAt[ch] = Date.now();
    try {
      log(`Plugin ${ch}: ${relaunchPlugin(ch)}`);
    } catch (e) {
      fail(ch, `reopen failed: ${(e.stderr || e.message || String(e)).toString().trim()}`);
    }
  }
  for (const ch of expect) {
    if (failed.has(ch) || reloaded.has(ch)) continue;
    const { answer: r, old } = await waitForPlugin(ch, reopen.includes(ch) ? startedAt[ch] : null, reopen.includes(ch) ? reopenedAt[ch] : null);
    if (r) log(`Plugin ${ch}: answers ping (file "${r.fileName}", started ${r.startedAt ?? "unknown"}).`);
    else {
      mutePlugins.add(ch);
      fail(ch, old
        ? `only the copy from before the reopen answered within ${PING_TIMEOUT_S} s (started ${old.startedAt ?? "unknown"}); the new one never showed up.`
        : `no answer within ${PING_TIMEOUT_S} s.`);
    }
  }
  const checked = [...new Set([...reopen, ...expect])];
  if (!checked.length) log("No plugin was answering before: nothing to check. Agents' first command autolaunches the plugin.");
  const ok = failed.size === 0;
  const answered = checked.filter((ch) => !failed.has(ch));
  return { ok, answered, ping: checked.length ? (ok ? "ok" : "fail") : "skipped", reason: reasons[0] };
}

function nextTag(prefix) {
  const d = new Date();
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  gitOk("fetch", "-q", "origin", "--tags");
  const taken = git("tag", "-l", `${prefix}-${day}-*`).split("\n").filter(Boolean)
    .map((t) => Number(t.split("-").pop())).filter(Number.isFinite);
  return `${prefix}-${day}-${taken.length ? Math.max(...taken) + 1 : 1}`;
}

function yaml(fields) {
  return Object.entries(fields)
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? `[${v.join(", ")}]` : v}`)
    .join("\n");
}

function record(prefix, sha, title, fields) {
  if (!RECORD || DRY) return;
  try {
    const tag = nextTag(prefix);
    git("tag", "-a", tag, sha, "-m", `${title}\n\n${yaml({ at: new Date().toISOString(), who: WHO, ...fields })}`);
    git("push", "-q", "origin", tag);
    log(`Recorded ${tag}.`);
  } catch (e) {
    log(`Could not record the ${prefix} tag: ${(e.stderr || e.message || String(e)).toString().trim()}`);
  }
}

const deployStatePath = () => path.resolve(REPO, git("rev-parse", "--git-path", "figma-deploy.json"));

function readDeployState() {
  try {
    return JSON.parse(fs.readFileSync(deployStatePath(), "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return { deployed: null, pending: null };
    throw new Error(`cannot read ${deployStatePath()}: ${e.message}`);
  }
}

function writeDeployState(state) {
  const file = deployStatePath();
  const unverified = "unverified" in state ? state.unverified : readDeployState().unverified;
  const next = { ...state, at: new Date().toISOString() };
  delete next.unverified;
  if (unverified && unverified.length) next.unverified = unverified;
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

function checkoutOnMain() {
  if (!gitOk("rev-parse", "HEAD")) return null;
  const head = git("rev-parse", "HEAD");
  const onMain = git("rev-parse", "--abbrev-ref", "HEAD") === "main"
    && !git("status", "--porcelain")
    && gitOk("merge-base", "--is-ancestor", head, REF);
  return onMain ? head : null;
}

async function restartTarget(state, proc) {
  const doRelay = target === "relay" || target === "all";
  const doPlugin = target === "plugin" || target === "all";
  const built = !flag("no-build");
  if (doRelay) checkRelayOrigin(proc);
  const blocked = doPlugin && !DRY ? menuBlocked() : null;
  if (blocked) throw new Refused(`${blocked}. Reopening the plugin needs it. Nothing was changed; unlock the screen and try again.`);
  if (DRY) {
    log(`Dry run. Would: wait for ${IDLE_S} s of quiet; ${built ? "bun run build; check the MCP server starts; " : ""}` +
      `${doRelay ? `restart the relay from ${REPO}/dist/socket.js; ` : ""}` +
      `${doPlugin ? "reopen the plugin; " : ""}check the plugin answers.`);
    return 0;
  }
  const watch = new QuietWatch();
  await ensureQuiet(watch);
  if (built) {
    build();
    await checkMcpStarts();
  }
  const before = await quietBaseline(watch);
  const stored = readDeployState();
  const droppedNow = (stored.unverified || []).filter((ch) => DROP_UNVERIFIED.includes(ch));
  const unverifiedNow = (stored.unverified || []).filter((ch) => !droppedNow.includes(ch));
  if (droppedNow.length) {
    log(`--drop-unverified: ${droppedNow.join(", ")} removed from the unverified list at the request of ${WHO}; they will not be reopened or checked.`);
    writeDeployState({ ...stored, unverified: unverifiedNow });
  }
  const wanted = ONLY_CHANNEL ? [ONLY_CHANNEL] : before.connected.length ? before.connected : rememberedChannels();
  const reopen = doPlugin ? [...new Set([...wanted, ...unverifiedNow.filter((ch) => !ONLY_CHANNEL || ch === ONLY_CHANNEL)])] : [];
  const result = await restartPieces({
    relay: doRelay,
    reopen,
    expect: doPlugin ? [...new Set([...reopen, ...before.answering])] : before.answering,
    startedAt: before.startedAt,
  });
  if (doPlugin && stored.unverified) {
    writeDeployState({ ...readDeployState(), unverified: unverifiedNow.filter((ch) => !result.answered.includes(ch)) });
  }
  const head = checkoutOnMain();
  if (!head) {
    log(`Not recorded: ${REPO} is not a clean main on ${REF}.`);
    return result.ok ? 0 : 1;
  }
  record("restart", head, `restart ${target}`, {
    what: target,
    sha: head.slice(0, 12),
    waited_s: watch.waited,
    agents_at_restart: watch.agents,
    forced: Boolean(watch.forced),
    ping: result.ping,
    ...(droppedNow.length ? { dropped_unverified: droppedNow.join(", ") } : {}),
  });
  if (target === "all" && built && result.ok) {
    writeDeployState({ deployed: head, pending: null });
    log(`${head.slice(0, 12)} is now the last completed deploy of ${REPO}.`);
    await updateSessions(head);
  }
  return result.ok ? 0 : 1;
}

async function startIfDown(state, holder) {
  if (state !== "down" || holder) {
    for (let i = 0; i < 120 && !(await getStatus()); i++) await sleep(250);
    if (!(await getStatus())) throw new Error(`the relay does not answer ${STATUS_URL}${holder ? ` (another figma-restart, pid ${holder}, is running)` : ""}`);
    log("The relay is running: nothing to start.");
    return 0;
  }
  checkRelayOrigin(null);
  if (DRY) log("Dry run. Would start the relay.");
  else await restartRelay(null);
  return 0;
}

async function changeService(proc) {
  const install = target === "install-service";
  if (sh("launchctl", ["version"]) === "") throw new Refused("there is no launchd here (macOS only).");
  const bin = findBun();
  if (!bin) throw new Error("bun not found (the relay needs Bun)");
  if (!install && !serviceInstalled()) throw new Refused(`${SERVICE_PLIST} is not installed.`);
  checkRelayOrigin(proc);
  if (DRY) {
    log(`Dry run. Would wait for ${IDLE_S} s of quiet, ${install ? `write ${SERVICE_PLIST} and restart the relay under launchd` : `remove ${SERVICE_PLIST} and restart the relay detached`}.${install ? `\n${servicePlist(bin)}` : ""}`);
    return 0;
  }
  const watch = new QuietWatch();
  const before = await quietBaseline(watch);
  const remove = async () => {
    await unloadService();
    fs.rmSync(SERVICE_PLIST, { force: true });
  };
  const restart = () => restartPieces({ relay: true, reopen: [], expect: before.answering });
  let result;
  if (install) {
    await unloadService();
    fs.mkdirSync(path.dirname(SERVICE_PLIST), { recursive: true });
    fs.writeFileSync(SERVICE_PLIST, servicePlist(bin));
    try {
      result = await restart();
      if (serviceState().pid !== relayProcess()?.pid) throw new Error(`the relay on port ${PORT} is not the one launchd started`);
    } catch (e) {
      log(`install-service failed: ${e.message}. Removing the service and starting the relay detached.`);
      await remove();
      await restartRelay(relayProcess());
      return 1;
    }
    log(`Installed ${SERVICE_PLIST}: launchd keeps the relay running, also after a reboot.`);
  } else {
    await remove();
    result = await restart();
    log(`Removed ${SERVICE_PLIST}. The relay runs detached: nothing restarts it if it dies.`);
  }
  const head = checkoutOnMain();
  if (head) record("restart", head, target, { what: target, sha: head.slice(0, 12), waited_s: watch.waited, agents_at_restart: watch.agents, forced: Boolean(watch.forced), ping: result.ping });
  return result.ok ? 0 : 1;
}

function changedPieces(from, to) {
  const files = git("diff", "--name-only", from, to).split("\n").filter(Boolean);
  const pluginFiles = files.filter((f) => f.startsWith("src/claude_mcp_plugin/"));
  return {
    reloadsByItself: pluginFiles.length > 0 && pluginFiles.every((f) => f === "src/claude_mcp_plugin/code.js"),
    relay: files.includes("src/socket.ts"),
    plugin: files.some((f) => f.startsWith("src/claude_mcp_plugin/")),
    mcp: files.some((f) => f.startsWith("src/talk_to_figma_mcp/")),
    install: files.some((f) => f === "package.json" || f === "bun.lock"),
  };
}

function prsBetween(from, to) {
  const found = git("log", "--format=%s", `${from}..${to}`).split("\n")
    .map((s) => s.match(/\(#(\d+)\)\s*$/) || s.match(/^Merge pull request #(\d+) /)).filter(Boolean).map((m) => Number(m[1]));
  return [...new Set(found)].reverse();
}

const fixedRollbacks = (text) =>
  [...(text || "").matchAll(/^Fixes-Rollback:[ \t]*(rollback-\d{8}-\d+(?:[ \t,]+rollback-\d{8}-\d+)*)[ \t\r]*$/gim)]
    .flatMap((m) => m[1].split(/[ \t,]+/));

function unresolvedRollbacks(from, to) {
  const isIn = (sha, ref) => gitOk("merge-base", "--is-ancestor", sha, ref);
  return git("for-each-ref", "--format=%(refname:short) %(*objectname)", "refs/tags/rollback-*")
    .split("\n").filter(Boolean).map((l) => l.split(" "))
    .filter(([tag, sha]) => {
      if (RETRY.includes(tag) || !sha || !isIn(sha, to) || isIn(sha, from)) return false;
      return !fixedRollbacks(git("log", "--format=%B", `${sha}..${to}`)).includes(tag);
    })
    .map(([tag]) => tag);
}

function moveTo(sha, install, how) {
  if (how === "forward") git("merge", "--ff-only", "-q", sha);
  else git("reset", "-q", "--hard", sha);
  if (install) bun(["install", "--frozen-lockfile"]);
  build();
}

class RollbackWaiting extends Error {}

function movingBackTouchesLivePieces(pending) {
  return changedPieces(pending.from, pending.to).plugin || pending.restarted.relay;
}

async function calmBeforeMove(pending) {
  if (!movingBackTouchesLivePieces(pending)) return;
  const photo = Object.keys(pending.snapshot || {});
  const protectedChannels = async () => {
    const { status, s } = await relayState();
    if (!status) return [];
    return photo.filter((ch) => s.pluginChannels.includes(ch) && !mutePlugins.has(ch) && agentWorkOn(status, ch));
  };
  let busy = await protectedChannels();
  if (!busy.length) return;
  log(`A command from an agent is in flight on ${busy.join(", ")}. Moving the files back reloads the plugin and would cut it; waiting up to ${ROLLBACK_WAIT_S} s for it to finish.`);
  const until = Date.now() + ROLLBACK_WAIT_S * 1000;
  while (busy.length && Date.now() < until) {
    await sleep(500);
    busy = await protectedChannels();
  }
  if (!busy.length) return;
  pending.deferred = (pending.deferred || 0) + 1;
  pending.step = "rollback";
  writeDeployState({ deployed: pending.from, pending });
  throw new RollbackWaiting(
    `A command from an agent was still in flight on ${busy.join(", ")} after ${ROLLBACK_WAIT_S} s. Putting ${pending.from.slice(0, 12)} back moves the plugin files and reloads the plugin, which would cut it, so nothing was moved: ` +
    `${REPO} stays on ${pending.to.slice(0, 12)}. Run deploy again: it finishes this rollback first, before deploying anything.`
  );
}

async function putBack(pending) {
  await calmBeforeMove(pending);
  const since = Date.now();
  try {
    moveTo(pending.from, pending.install, "back");
  } catch (e) {
    throw new Error(`the rollback to ${pending.from.slice(0, 12)} did not finish: ${(e.stderr || e.message).toString().trim()}. Run deploy again to finish it`);
  }
  if (!pending.restarted.relay && !pending.restarted.plugins.length) {
    log("Nothing had been restarted, so nothing is restarted now.");
    return { ping: "skipped", answered: [] };
  }
  try {
    const back = await restartPieces({
      relay: pending.restarted.relay,
      reopen: pending.restarted.plugins,
      expect: pending.expect,
      startedAt: pending.mid || {},
      since: pending.autoReload ? since : null,
    });
    return { ping: back.ping, answered: back.answered };
  } catch (e) {
    return { ping: `error: ${(e.message || String(e)).split("\n")[0]}`, answered: [] };
  }
}

function fileChangeMoment(head, to) {
  const code = "src/claude_mcp_plugin/code.js";
  if (git("diff", "--name-only", head, to).split("\n").includes(code)) return Date.now();
  try {
    return Math.floor(fs.statSync(path.join(REPO, code)).mtimeMs);
  } catch {
    return Date.now();
  }
}

async function reloadedPlugins(pending, prior, waitForChange) {
  const changed = [];
  const mid = {};
  for (const ch of Object.keys(pending.snapshot || {})) {
    const answerBy = Date.now() + Math.min(PING_TIMEOUT_S, 10) * 1000;
    const changeBy = Date.now() + (waitForChange ? RELOAD_WAIT_S * 1000 : 0);
    let result = null;
    for (;;) {
      ({ result } = await pingPlugin(ch));
      if (result && result.startedAt !== pending.snapshot[ch]) break;
      if (result && Date.now() >= changeBy) break;
      if (!result && Date.now() >= answerBy) break;
      await sleep(500);
    }
    if (result && result.startedAt === pending.snapshot[ch]) continue;
    changed.push(ch);
    if (result) mid[ch] = result.startedAt;
  }
  pending.mid = mid;
  pending.restarted.plugins = [...new Set([...prior, ...changed])];
}

async function rollback(pending) {
  pending.step = "rollback";
  writeDeployState({ deployed: pending.from, pending });
  if (pending.undoOnly) log(`Putting ${pending.from.slice(0, 12)} back.`);
  else log(`Deploy failed: ${pending.reason}. Rolling back to ${pending.from.slice(0, 12)}.`);
  const outcome = await putBack(pending);
  const unverified = pending.restarted.plugins.filter((ch) => !outcome.answered.includes(ch));
  if (pending.undoOnly) {
    writeDeployState({ deployed: pending.from, pending: null, unverified });
    throw new Refused(`${pending.reason.replace("Nothing was restarted; try again", "The deploy was undone; try again")} Plugin(s) ${pending.restarted.plugins.join(", ")} had reloaded with the new code while the deploy waited; they were put back (ping after that: ${outcome.ping}).`);
  }
  record("rollback", pending.to, `rollback of ${pending.to.slice(0, 12)}`, {
    ...pending.fields,
    ping: pending.ping,
    rollback: true,
    restarted: [pending.restarted.relay && "relay", ...pending.restarted.plugins.map((ch) => `plugin ${ch}`)].filter(Boolean),
    reason: JSON.stringify(pending.reason.split("\n")[0]),
    rollback_ping: outcome.ping,
    ...(pending.deferred ? { rollback_deferred: pending.deferred } : {}),
    ...(pending.dropped ? { dropped_unverified: pending.dropped } : {}),
  });
  writeDeployState({ deployed: pending.from, pending: null, unverified });
  return 1;
}

async function deploy(state, proc) {
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  if (branch !== "main") throw new Refused(`${REPO} is on "${branch}"; deploy only moves a checkout on main.`);
  if (git("status", "--porcelain")) throw new Refused(`${REPO} has uncommitted changes; commit them through a PR or remove them first.`);
  git("fetch", "-q", "origin", "--tags");
  const stored = readDeployState();
  const { deployed: from, pending: left } = stored;
  const dropped = (stored.unverified || []).filter((ch) => DROP_UNVERIFIED.includes(ch));
  const unverified = (stored.unverified || []).filter((ch) => !dropped.includes(ch));
  if (dropped.length) {
    log(`--drop-unverified: ${dropped.join(", ")} removed from the unverified list at the request of ${WHO}; they will not be reopened or checked.`);
    if (!DRY) writeDeployState({ ...stored, unverified });
  }
  if (!from) {
    throw new Refused(`${REPO} has no completed deploy to start from. The first time is by hand: bun install, then figma-restart.mjs all (docs/ops.md).`);
  }
  if (left?.step === "rollback") {
    log(left.deferred
      ? `A rollback of ${left.to.slice(0, 12)} was postponed; finishing the postponed rollback before deploying anything.`
      : `The rollback of ${left.to.slice(0, 12)} was interrupted; finishing it.`);
    if (dropped.length) left.dropped = dropped.join(", ");
    if (DRY) return 0;
    return rollback(left);
  }
  const head = git("rev-parse", "HEAD");
  const to = git("rev-parse", `${REF}^{commit}`);
  if (from === to && head === to && !left && !unverified.length) {
    log(`Nothing to deploy: ${to.slice(0, 12)} is the last completed deploy.`);
    if (!DRY && publishedVersion()?.sha !== to) {
      build();
      await checkMcpStarts();
      await updateSessions(to);
    }
    return 0;
  }
  if (left) log(`The deploy of ${left.to.slice(0, 12)} was interrupted; deploying again from ${from.slice(0, 12)}.`);
  for (const [sha, what] of [[head, "is at"], [from, "last deployed"]]) {
    if (!gitOk("merge-base", "--is-ancestor", sha, to)) {
      throw new Refused(`${REPO} ${what} ${sha.slice(0, 12)}, which is not in ${REF}; fix that by hand.`);
    }
  }
  const blocked = unresolvedRollbacks(from, to);
  if (blocked.length) {
    throw new Refused(
      `${REF} still has what was rolled back in ${blocked.join(", ")}. Merge a fix or a revert whose PR body has:\n` +
      `${blocked.map((tag) => `Fixes-Rollback: ${tag}`).join("\n")}\n` +
      `If the cause was not the commit, run deploy with ${blocked.map((tag) => `--retry ${tag}`).join(" ")}.`
    );
  }

  const pieces = changedPieces(from, to);
  const restarted = left?.restarted ?? { relay: false, plugins: [] };
  pieces.relay ||= restarted.relay;
  pieces.plugin ||= restarted.plugins.length > 0 || unverified.length > 0;
  pieces.install ||= Boolean(left?.install);
  const prs = prsBetween(from, to);
  const restarts = { relay: pieces.relay && state !== "down", plugin: pieces.plugin && state !== "down" };
  const needsQuiet = restarts.relay || restarts.plugin;
  const autoReload = restarts.plugin && pieces.reloadsByItself && !left && !unverified.length;
  const what = [pieces.relay && "relay", pieces.plugin && "plugin", pieces.mcp && "mcp"].filter(Boolean);
  const changes = pieces.install && !pieces.mcp ? [...what, "dependencies"] : what;
  log(`Deploy ${from.slice(0, 12)} → ${to.slice(0, 12)} (PRs ${prs.map((n) => `#${n}`).join(", ") || "none"}). Changes: ${changes.join(", ") || "no running piece"}.`);
  if (restarts.relay) checkRelayOrigin(proc);
  if (DRY) {
    log(`Dry run. Would: fast-forward to ${to.slice(0, 12)}; ${pieces.install ? "bun install; " : ""}bun run build; check the MCP server starts; ` +
      `${needsQuiet ? `wait for ${IDLE_S} s of quiet; ` : ""}${restarts.relay ? "restart the relay; " : ""}${restarts.plugin ? (autoReload ? `wait up to ${RELOAD_WAIT_S} s for the connected plugins to reload by themselves, then reopen the ones that did not; ` : "reopen the connected plugins; ") : ""}tag live-*.`);
    return 0;
  }

  const watch = new QuietWatch();
  const menuNeeded = async () => {
    if (!restarts.plugin || autoReload) return false;
    const now = await relayState();
    return Boolean(unverified.length || (now.s && now.s.pluginChannels.filter((ch) => !ONLY_CHANNEL || ch === ONLY_CHANNEL).length));
  };
  const requireMenu = async () => {
    const blocked = (await menuNeeded()) ? menuBlocked() : null;
    if (blocked) throw new Refused(`${blocked}, and this deploy needs the menu to reload the plugin. Nothing was moved; unlock the screen and try again.`);
  };
  await requireMenu();
  let before = { connected: [], answering: [], startedAt: {} };
  if (needsQuiet) {
    before = await quietBaseline(watch);
    await requireMenu();
  }
  const priorPlugins = [...new Set([...restarted.plugins, ...unverified])];
  const toCheck = restarts.plugin ? [...new Set([...before.answering, ...unverified])] : before.answering;
  if (restarts.plugin) restarted.plugins = [...new Set([...priorPlugins, ...toCheck])];
  const pending = {
    autoReload,
    step: "deploy",
    from,
    to,
    install: pieces.install,
    restarted,
    expect: toCheck,
    snapshot: before.startedAt,
    mid: {},
    ping: "skipped",
    reason: null,
    fields: {},
    dropped: dropped.length ? dropped.join(", ") : null,
  };
  const describeDeploy = () => ({
    what: what.length ? what.join("+") : "none",
    from: from.slice(0, 12),
    to: to.slice(0, 12),
    prs,
    waited_s: watch.waited,
    agents_at_restart: watch.agents,
    forced: Boolean(watch.forced),
  });
  writeDeployState({ deployed: from, pending });

  let waitedForReload = false;
  let answered = [];
  try {
    const since = fileChangeMoment(head, to);
    moveTo(to, pieces.install, "forward");
    await checkMcpStarts();
    if (needsQuiet) {
      await settleQuiet(watch, 0);
      waitedForReload = autoReload;
      const result = await restartPieces({
        relay: restarts.relay,
        reopen: restarts.plugin ? toCheck : [],
        expect: toCheck,
        startedAt: before.startedAt,
        since: autoReload ? since : null,
        onRestart: ({ relay }) => {
          if (relay) pending.restarted.relay = true;
          writeDeployState({ deployed: from, pending });
        },
      });
      pending.ping = result.ping;
      answered = result.answered;
      if (!result.ok) throw new Error(`the plugin did not answer ping after the restart${result.reason ? `: ${result.reason}` : ""}`);
    }
  } catch (e) {
    if (restarts.plugin) await reloadedPlugins(pending, priorPlugins, autoReload && !waitedForReload);
    if (e instanceof Refused) {
      if (!pending.restarted.relay && !pending.restarted.plugins.length) {
        log(`The relay did not go quiet after the build. Putting ${from.slice(0, 12)} back; no plugin or relay had restarted.`);
        moveTo(from, pieces.install, "back");
        writeDeployState({ deployed: from, pending: null });
        throw e;
      }
      log(`The relay did not go quiet after the build, but plugin(s) ${pending.restarted.plugins.join(", ") || "-"} had already reloaded with the new code. Putting ${from.slice(0, 12)} back and restoring them.`);
      pending.undoOnly = true;
      pending.reason = e.message;
      pending.fields = describeDeploy();
      return rollback(pending);
    }
    pending.reason = (e.stderr || e.message || String(e)).toString().trim();
    pending.fields = describeDeploy();
    return rollback(pending);
  }

  record("live", to, `deploy ${to.slice(0, 12)}`, { ...describeDeploy(), mcp_start: "ok", ping: pending.ping, rollback: false, ...(dropped.length ? { dropped_unverified: dropped.join(", ") } : {}) });
  writeDeployState({ deployed: to, pending: null, unverified: unverified.filter((ch) => !answered.includes(ch)) });
  await updateSessions(to);
  return 0;
}

async function main() {
  if (target === "sessions") {
    log(describeSessions(openSessions()));
    return 0;
  }
  const { state, s } = await relayState();
  const proc = relayProcess();
  log(`Relay ${STATUS_URL}: ${state === "down" ? "down" : `${state} (pid ${proc?.pid ?? "?"}, ${proc?.script ?? proc?.command ?? "?"})`}`);
  if (s) log(describe(s));
  log(`Checkout: ${REPO}`);
  if (serviceInstalled()) {
    const service = serviceState();
    log(`Service ${SERVICE}: ${!service.loaded ? "installed but not loaded" : service.pid && service.pid === proc?.pid ? "keeps this relay running" : "loaded, but this relay is not its own"}`);
  } else log(`Service ${SERVICE}: not installed; nothing restarts the relay if it dies.`);
  if (target === "status") return 0;

  const holder = takeLock();
  if (target === "start") return startIfDown(state, holder);
  if (holder) throw new Refused(`another figma-restart (pid ${holder}) is running.`);
  if (target.endsWith("-service")) return changeService(proc);
  return target === "deploy" ? deploy(state, proc) : restartTarget(state, proc);
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    if (e instanceof Refused) {
      console.error(`Refused: ${e.message}`);
      process.exit(2);
    }
    console.error(`figma-restart failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
