#!/usr/bin/env node
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = `figma-restart: load a change into the running relay, plugin or live checkout without cutting off other agents.

  node scripts/figma-restart.mjs status    who is connected and whether anything is in flight
  node scripts/figma-restart.mjs relay     build, restart the relay, check the plugin answers
  node scripts/figma-restart.mjs plugin    build, reopen the Figma plugin, check it answers
  node scripts/figma-restart.mjs all       relay and plugin
  node scripts/figma-restart.mjs deploy    move the live checkout to origin/main, build, restart what changed,
                                           roll back if the plugin stops answering, tag live-*/rollback-*

Options:
  --repo <dir>     checkout to act on (default FIGMA_LIVE_CHECKOUT, else this script's checkout)
  --idle <s>       seconds without commands before a restart (default 120)
  --wait <s>       give up after <s> seconds of waiting for quiet (default: --idle)
  --channel <id>   plugin channel to restart and check (default: every channel with a plugin)
  --ref <ref>      what deploy moves to (default origin/main)
  --no-build       skip bun run build (relay, plugin, all)
  --no-record      do not tag the deploy or restart
  --here           allow moving the relay to --repo when it runs from another checkout
  --force          restart even with commands in flight (only with Franco's go)
  --dry-run        say what would happen, change nothing
  --port <n>       relay port (default FIGMA_SOCKET_PORT or 3055)

Exit codes: 0 done, 2 refused or deferred (nothing changed), 1 failed. See docs/restarting.md and docs/ops.md.`;

const SCRIPT_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE_DIR = path.join(os.homedir(), ".claude-talk-to-figma");
const LOCK = path.join(STATE_DIR, "restart.lock");
const LOG = path.join(os.tmpdir(), "claude-talk-to-figma-socket.log");

const argv = process.argv.slice(2);
const VALUE_OPTS = ["--wait", "--idle", "--channel", "--port", "--repo", "--ref"];
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const positional = argv.filter((a, i) => !a.startsWith("--") && !VALUE_OPTS.includes(argv[i - 1]));
const target = positional[0] || "status";
const TARGETS = ["relay", "plugin", "all", "status", "deploy", "help"];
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
const DRY = flag("dry-run");
const FORCE = flag("force");
const RECORD = !flag("no-record");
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

async function waitUntilQuiet() {
  const started = Date.now();
  const deadline = started + WAIT_S * 1000;
  let status = await getStatus();
  if (!status) return { quiet: true, waited: 0, agents: 0 };
  let s = summarize(status);
  let lastSeen = s.commandsSeen;
  let quietSince = inFlight(s) ? null : started;
  for (;;) {
    const now = Date.now();
    if (quietSince !== null && now - quietSince >= IDLE_S * 1000) {
      return { quiet: true, waited: Math.round((now - started) / 1000), agents: s.agents };
    }
    if (now >= deadline) {
      const reason = inFlight(s)
        ? "commands are in flight"
        : `a command ran less than ${IDLE_S} s ago`;
      return { quiet: false, waited: Math.round((now - started) / 1000), agents: s.agents, reason, s };
    }
    await sleep(Math.min(5000, Math.max(250, IDLE_S * 1000 - (quietSince ? now - quietSince : 0))));
    status = await getStatus();
    if (!status) return { quiet: true, waited: Math.round((Date.now() - started) / 1000), agents: 0 };
    s = summarize(status);
    if (inFlight(s) || s.commandsSeen !== lastSeen) quietSince = null;
    else if (quietSince === null) quietSince = Date.now();
    lastSeen = s.commandsSeen;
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

function bun(args) {
  const bin = findBun();
  if (!bin) throw new Error("bun not found");
  execFileSync(bin, args, { cwd: REPO, stdio: ["ignore", "ignore", "inherit"] });
}

const portFree = async () => !(await getStatus()) && !relayProcess();

async function restartRelay(proc) {
  const bin = findBun();
  if (!bin) throw new Error("bun not found (the relay needs Bun)");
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
  const child = spawn(bin, ["run", socketJs], {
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

function takeLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  try {
    const pid = Number(fs.readFileSync(LOCK, "utf8"));
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        return pid;
      } catch {}
    }
  } catch {}
  fs.writeFileSync(LOCK, String(process.pid));
  process.on("exit", () => { try { fs.unlinkSync(LOCK); } catch {} });
  return null;
}

function checkRelayOrigin(proc) {
  if (proc?.script && proc.script !== path.join(REPO, "dist", "socket.js") && !flag("here")) {
    throw new Refused(
      `the running relay comes from ${proc.script}, not ${REPO}. ` +
      `Pass --repo <that checkout>, or --here to move the relay to this one.`
    );
  }
}

async function ensureQuiet() {
  const q = await waitUntilQuiet();
  if (q.quiet) {
    if (q.waited) log(`Quiet for ${IDLE_S} s (waited ${q.waited} s).`);
    return q;
  }
  if (FORCE) {
    log(`--force: going ahead although ${q.reason}. Agents with a command in flight must check whether it applied before retrying (docs/restarting.md).`);
    return { ...q, forced: true };
  }
  throw new Refused(`${q.reason} (waited ${q.waited} s). ${describe(q.s)} Nothing was changed; try again later or pass --wait <s>.`);
}

async function restartPieces({ relay, plugin, channels, proc, hadStatus }) {
  const startedAt = {};
  if (plugin && hadStatus) {
    for (const ch of channels) startedAt[ch] = (await pingPlugin(ch))?.startedAt;
  }
  if (relay) await restartRelay(hadStatus ? proc : null);
  let ok = true;
  for (const ch of channels) {
    if (plugin) {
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
      notStartedAt: plugin && startedAt[ch] ? startedAt[ch] : undefined,
    });
    if (r) log(`Plugin ${ch}: answers ping (file "${r.fileName}", started ${r.startedAt ?? "unknown"}).`);
    else {
      ok = false;
      log(`Plugin ${ch}: no answer within 45 s.`);
    }
  }
  if (!channels.length) log("No plugin channel known: nothing to check. Agents' first command autolaunches the plugin.");
  return { ok, ping: channels.length ? (ok ? "ok" : "fail") : "skipped" };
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

function pluginChannelsFrom(status) {
  if (ONLY_CHANNEL) return [ONLY_CHANNEL];
  const s = status ? summarize(status) : null;
  return s?.pluginChannels.length ? s.pluginChannels : rememberedChannels();
}

async function restartTarget(status, proc) {
  const doRelay = target === "relay" || target === "all";
  const doPlugin = target === "plugin" || target === "all";
  if (doRelay) checkRelayOrigin(proc);
  const quiet = status ? await ensureQuiet() : { waited: 0, agents: 0 };
  status = await getStatus();
  const channels = pluginChannelsFrom(status);
  if (DRY) {
    log(`Dry run. Would: ${flag("no-build") ? "" : "bun run build; "}` +
      `${doRelay ? `restart the relay from ${REPO}/dist/socket.js; ` : ""}` +
      `${doPlugin ? `reopen the plugin for ${channels.join(", ") || "(no known channel)"}; ` : ""}` +
      `check the plugin answers on ${channels.join(", ") || "(no known channel)"}.`);
    return 0;
  }
  if (!flag("no-build")) {
    log("Building (bun run build)…");
    bun(["run", "build"]);
  }
  const result = await restartPieces({ relay: doRelay, plugin: doPlugin, channels, proc, hadStatus: Boolean(status) });
  const head = gitOk("rev-parse", "HEAD") ? git("rev-parse", "HEAD") : null;
  const onMain = head && gitOk("merge-base", "--is-ancestor", head, REF);
  if (onMain) {
    record("restart", head, `restart ${target}`, {
      what: target,
      sha: head.slice(0, 12),
      waited_s: quiet.waited,
      agents_at_restart: quiet.agents,
      forced: Boolean(quiet.forced),
      ping: result.ping,
    });
  } else if (RECORD) {
    log(`Not recorded: ${REPO} is not on ${REF}.`);
  }
  return result.ok ? 0 : 1;
}

function changedPieces(from, to) {
  const files = git("diff", "--name-only", from, to).split("\n").filter(Boolean);
  return {
    relay: files.includes("src/socket.ts"),
    plugin: files.some((f) => f.startsWith("src/claude_mcp_plugin/")),
    mcp: files.some((f) => f.startsWith("src/talk_to_figma_mcp/")),
    install: files.some((f) => f === "package.json" || f === "bun.lock"),
  };
}

function prsBetween(from, to) {
  return git("log", "--format=%s", `${from}..${to}`).split("\n")
    .map((s) => s.match(/\(#(\d+)\)\s*$/)).filter(Boolean).map((m) => Number(m[1])).reverse();
}

function buildAt(sha, install) {
  git("merge", "--ff-only", "-q", sha);
  if (install) bun(["install"]);
  bun(["run", "build"]);
}

async function deploy(status, proc) {
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  if (branch !== "main") throw new Refused(`${REPO} is on "${branch}"; deploy only moves a checkout on main.`);
  if (git("status", "--porcelain")) throw new Refused(`${REPO} has uncommitted changes; commit them through a PR or remove them first.`);
  git("fetch", "-q", "origin", "--tags");
  const from = git("rev-parse", "HEAD");
  const to = git("rev-parse", REF);
  if (from === to) {
    log(`Nothing to deploy: ${REPO} is already at ${REF} (${to.slice(0, 12)}).`);
    return 0;
  }
  if (!gitOk("merge-base", "--is-ancestor", from, to)) {
    throw new Refused(`${REPO} has commits that are not in ${REF}; fix that by hand.`);
  }
  const pieces = changedPieces(from, to);
  const prs = prsBetween(from, to);
  const restarts = { relay: pieces.relay && Boolean(status || proc), plugin: pieces.plugin };
  const what = [pieces.relay && "relay", pieces.plugin && "plugin", pieces.mcp && "mcp"].filter(Boolean);
  log(`Deploy ${from.slice(0, 12)} → ${to.slice(0, 12)} (PRs ${prs.map((n) => `#${n}`).join(", ") || "none"}). Changes: ${what.join(", ") || "no running piece"}.`);
  if (restarts.relay) checkRelayOrigin(proc);
  const quiet = (restarts.relay || restarts.plugin) && status ? await ensureQuiet() : { waited: 0, agents: status ? summarize(status).agents : 0 };
  status = await getStatus();
  const channels = pluginChannelsFrom(status);
  if (DRY) {
    log(`Dry run. Would: fast-forward to ${to.slice(0, 12)}; ${pieces.install ? "bun install; " : ""}bun run build; ` +
      `${restarts.relay ? "restart the relay; " : ""}${restarts.plugin ? `reopen the plugin for ${channels.join(", ") || "(no known channel)"}; ` : ""}` +
      `tag live-*.`);
    return 0;
  }

  const fields = {
    what: what.length ? what.join("+") : "none",
    from: from.slice(0, 12),
    to: to.slice(0, 12),
    prs,
    waited_s: quiet.waited,
    agents_at_restart: quiet.agents,
    forced: Boolean(quiet.forced),
  };

  let failure = null;
  let result = { ok: true, ping: "skipped" };
  try {
    buildAt(to, pieces.install);
    if (restarts.relay || restarts.plugin) {
      result = await restartPieces({ ...restarts, channels, proc, hadStatus: Boolean(status) });
      if (!result.ok) failure = "the plugin did not answer ping after the restart";
    }
  } catch (e) {
    failure = (e.stderr || e.message || String(e)).toString().trim();
  }

  if (!failure) {
    record("live", to, `deploy ${to.slice(0, 12)}`, { ...fields, ping: result.ping, rollback: false });
    if (pieces.mcp) {
      const mcp = staleMcpServers();
      log(`MCP changes reach each session after /mcp → Reconnect or a new session${mcp ? ` (${mcp.stale} of ${mcp.total} MCP servers run the old build)` : ""}.`);
    }
    return 0;
  }

  log(`Deploy failed: ${failure}. Rolling back to ${from.slice(0, 12)}.`);
  let rollbackPing = "skipped";
  try {
    git("reset", "-q", "--hard", from);
    if (pieces.install) bun(["install"]);
    bun(["run", "build"]);
    if (restarts.relay || restarts.plugin) {
      const proc2 = relayProcess();
      const back = await restartPieces({ ...restarts, channels, proc: proc2, hadStatus: Boolean(await getStatus()) });
      rollbackPing = back.ping;
    }
  } catch (e) {
    rollbackPing = `error: ${(e.message || String(e)).split("\n")[0]}`;
  }
  record("rollback", to, `rollback of ${to.slice(0, 12)}`, {
    ...fields,
    ping: result.ping,
    rollback: true,
    reason: JSON.stringify(failure.split("\n")[0]),
    rollback_ping: rollbackPing,
  });
  return 1;
}

async function main() {
  const status = await getStatus();
  const proc = relayProcess();
  log(`Relay ${STATUS_URL}: ${status ? `up (pid ${proc?.pid ?? "?"}, ${proc?.script ?? proc?.command ?? "?"})` : "down"}`);
  if (status) log(describe(summarize(status)));
  log(`Checkout: ${REPO}`);
  if (target === "status") return 0;

  const holder = takeLock();
  if (holder) throw new Refused(`another figma-restart (pid ${holder}) is running.`);
  return target === "deploy" ? deploy(status, proc) : restartTarget(status, proc);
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
