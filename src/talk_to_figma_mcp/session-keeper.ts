#!/usr/bin/env node

/**
 * What Claude starts, once per session (built as dist/talk_to_figma_mcp/server.js).
 *
 * It keeps the session's stdio open and runs the real server (server.ts) as a child, from the
 * version that the last finished deploy published in <checkout>/.figma-live. When a deploy
 * publishes another one, it swaps the child: same session, same channel, new tools.
 * Without a published version (a worktree, a package install), or with FIGMA_KEEPER=0, it just runs
 * the server next to it.
 *
 * Open sessions keep the copy of this file they started with, so keep it small and without
 * dependencies. See docs/one-version.md.
 */

import { spawn, ChildProcess } from "child_process";
import fs from "fs";
import path from "path";
import { pathToFileURL } from "url";

interface Version {
  id: string;
  sha: string;
  at: string;
  server: string;
}
type Message = Record<string, any>;

const KEEPER_VERSION = 1;
const POLL_MS = 2_000;
const HANDSHAKE_MS = 15_000;
const REJOIN_MS = 5_000;
const FIRST_RETRY_MS = 30_000;
const RETRY_MS = 300_000;
const QUICK_DEATH_MS = 10_000;
const REPEATED_DEATH_MS = 600_000;
// WHY: longer than any real call. One command to Figma gives up after 5 minutes without news, and a
// call can queue, reopen the plugin and send more than one. The keeper can't see that progress.
const CALL_LIMIT_MS = 1_800_000;
const INIT_ID = "figma-keeper-initialize";
const TOOLS_ID = "figma-keeper-tools";

const ENTRY = fs.realpathSync(process.argv[1]);
const DIST = path.resolve(path.dirname(ENTRY), "..");
const LIVE = path.resolve(DIST, "..", ".figma-live");
const STATE_FILE = path.join(LIVE, "sessions", `${process.pid}.json`);

const log = (text: string) => process.stderr.write(`[INFO] Session keeper: ${text}\n`);
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

function published(): Version | null {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(LIVE, "current.json"), "utf8"));
    return v && v.id && v.server ? v : null;
  } catch {
    return null;
  }
}

/** Splits a stream into lines on "\n" only. */
// WHY: readline also splits on U+2028, which is Figma's soft line break and travels unescaped in JSON.
function onLines(stream: NodeJS.ReadableStream, handle: (line: string) => void) {
  let parts: Buffer[] = [];
  stream.on("data", (data: Buffer) => {
    let from = 0;
    for (let at = data.indexOf(10); at >= 0; at = data.indexOf(10, from)) {
      parts.push(data.subarray(from, at));
      const line = Buffer.concat(parts).toString("utf8");
      parts = [];
      from = at + 1;
      if (line.trim()) handle(line);
    }
    if (from < data.length) parts.push(data.subarray(from));
  });
}

class Server {
  readonly process: ChildProcess;
  onLine: (line: string, message: Message) => void = () => {};
  onChannel: (channel: string | null) => void = () => {};
  onExit: (how: string) => void = () => {};
  private exited: Promise<never>;
  private ready: Promise<void>;

  constructor(readonly version: Version, channel: string | null) {
    this.process = spawn(process.execPath, [path.join(LIVE, version.server), ...process.argv.slice(2)], {
      stdio: ["pipe", "pipe", "inherit", "ipc"],
      env: {
        ...process.env,
        FIGMA_KEEPER_CHILD: "1",
        FIGMA_KEEPER_CHANNEL: channel ?? "",
        FIGMA_SOCKET_SCRIPT: path.join(DIST, "socket.js"),
      },
    });
    this.process.stdin!.on("error", () => {});
    this.exited = new Promise((_, reject) => {
      this.process.on("error", (e) => reject(e));
      // WHY: "exit" can come before the last answers in the pipe; "close" comes after them.
      this.process.on("close", (code, signal) => {
        reject(new Error(`it exited (${signal ?? `code ${code}`})`));
        this.onExit(signal ?? `code ${code}`);
      });
    });
    this.exited.catch(() => {});
    this.ready = new Promise((resolve) => {
      this.process.on("message", (m: Message) => {
        if (m.ready) resolve();
        if ("channel" in m) this.onChannel(m.channel);
      });
    });
    onLines(this.process.stdout!, (line) => {
      try {
        this.onLine(line, JSON.parse(line));
      } catch {
        log(`ignored a line from the server that is not JSON: ${line.slice(0, 100)}`);
      }
    });
  }

  send(line: string) {
    this.process.stdin!.write(`${line}\n`);
  }

  /** Repeats the session's initialize handshake and returns the tools this version has. */
  async handshake(initialize: Message): Promise<Message[]> {
    const ask = (request: Message) =>
      new Promise<Message>((resolve, reject) => {
        this.onLine = (_, m) => {
          if (m.id !== request.id) return;
          if (m.error) reject(new Error(`it answered ${request.method} with an error: ${m.error.message}`));
          else resolve(m.result);
        };
        this.send(JSON.stringify({ jsonrpc: "2.0", ...request }));
      });
    let timer: NodeJS.Timeout;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`it did not answer within ${HANDSHAKE_MS / 1000} s`)), HANDSHAKE_MS);
    });
    const steps = async () => {
      await ask({ ...initialize, id: INIT_ID });
      this.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
      const { tools } = await ask({ id: TOOLS_ID, method: "tools/list", params: {} });
      if (!tools?.length) throw new Error("it lists no tools");
      return tools as Message[];
    };
    try {
      return await Promise.race([steps(), this.exited, late]);
    } finally {
      clearTimeout(timer!);
    }
  }

  /** Resolves when the server is back on its channel, or after a while if the relay is away. */
  async backOnChannel() {
    await Promise.race([this.ready, this.exited, new Promise<void>((r) => setTimeout(r, REJOIN_MS))]);
  }

  stop() {
    this.onLine = () => {};
    this.onExit = () => {};
    this.process.kill("SIGKILL");
  }
}

class Keeper {
  private server!: Server;
  private alive = true;
  private channel: string | null = null;
  private initialize: Message | null = null;
  private initialized = false;
  private pending = new Map<string | number, { method: string; since: number }>();
  private held: string[] | null = null;
  private waiting = false;
  // Schemas by tool name: what the running server has, and what the client last read.
  private tools = new Map<string, Message>();
  private seen = new Map<string, Message>();
  private changed = new Set<string>();
  // The version before the last swap, to go back to, and when the running one started and last died.
  private previous: Version | null = null;
  private usedAt = 0;
  private diedAt = 0;
  private failure: { key: string; times: number; retryAt: number; why: string } | null = null;
  // The version this session went back from. The id is its content, so publishing the same again changes nothing.
  private rejected: { id: string; why: string } | null = null;
  private lastState = "";

  start(version: Version) {
    this.use(new Server(version, null));
    onLines(process.stdin, (line) => this.fromClient(line));
    const leave = () => this.leave();
    process.stdin.on("end", leave);
    process.stdout.on("error", leave);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, leave);
    setInterval(() => this.update(), POLL_MS);
    this.saveState();
  }

  private use(server: Server) {
    this.server = server;
    this.alive = true;
    this.usedAt = Date.now();
    server.onLine = (line, m) => this.fromServer(line, m);
    server.onChannel = (channel) => {
      this.channel = channel;
      this.saveState();
    };
    server.onExit = (how) => this.serverDied(how);
  }

  private toClient(message: Message) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  private fromClient(line: string) {
    if (this.held) {
      this.held.push(line);
      return;
    }
    let m: Message = {};
    try {
      m = JSON.parse(line);
    } catch {
      // The server answers what it can't parse.
    }
    if (m.method === "initialize") this.initialize = m;
    if (m.method === "notifications/initialized") this.initialized = true;
    if (m.method === "notifications/cancelled") this.pending.delete(m.params?.requestId);
    if (m.method === "tools/call") {
      const problem = this.outdatedCall(m.params ?? {});
      if (problem) {
        this.toClient({ id: m.id, result: { isError: true, content: [{ type: "text", text: problem }] } });
        return;
      }
    }
    if (m.method && m.id !== undefined) this.pending.set(m.id, { method: m.method, since: Date.now() });
    this.server.send(line);
  }

  private fromServer(line: string, m: Message) {
    if (!m.method && m.id != null) {
      if (!this.pending.has(m.id)) return; // cancelled, or already answered with an error
      if (this.pending.get(m.id)!.method === "tools/list" && m.result?.tools) {
        this.tools = schemas(m.result.tools);
        this.seen = new Map(this.tools);
      }
      this.pending.delete(m.id);
    }
    process.stdout.write(`${line}\n`);
    if (this.waiting && !this.pending.size) this.update();
  }

  /** A call written for the definition of another version: say so instead of running it. */
  private outdatedCall({ name, arguments: args }: Message): string | null {
    const now = this.tools.get(name);
    const before = this.seen.get(name);
    const build = short(this.server.version);
    if (!now) {
      return before ? `Error: ${name} no longer exists: the Figma MCP server was updated to ${build}. Nothing was sent to Figma. List the tools again.` : null;
    }
    const accepted = `It now takes: ${JSON.stringify(now)}`;
    if (before && JSON.stringify(before) !== JSON.stringify(now)) {
      this.seen.set(name, now); // the error carries the definition, for clients that don't list the tools again
      return `Error: ${name} changed: the Figma MCP server was updated to ${build}. Nothing was sent to Figma. Check the call and repeat it. ${accepted}`;
    }
    if (!this.changed.has(name) || !now.properties) return null;
    const unknown = Object.keys(args ?? {}).filter((key) => !(key in now.properties));
    if (!unknown.length) return null;
    return `Error: ${name} does not take ${unknown.join(", ")} since the Figma MCP server was updated to ${build}. Nothing was sent to Figma. ${accepted}`;
  }

  private async update() {
    const next = published();
    if (!next || this.held || !this.initialized) return;
    if (this.rejected && this.rejected.id !== next.id) this.rejected = null;
    if (next.id === this.server.version.id) {
      this.failure = null;
      this.saveState();
      return;
    }
    if (this.rejected) return;
    const key = `${next.id} ${next.at}`;
    if (this.failure?.key !== key) this.failure = null;
    if (this.failure && Date.now() < this.failure.retryAt) return;
    const stuck = [...this.pending.values()].every((call) => Date.now() - call.since >= CALL_LIMIT_MS);
    this.waiting = this.pending.size > 0 && !stuck;
    if (this.waiting) {
      this.saveState("waiting for a call in flight to finish");
      return;
    }
    this.failPending(`did not answer in ${CALL_LIMIT_MS / 60_000} minutes and the server is being updated`);
    await this.holding(async () => {
      const old = this.server.version;
      try {
        await this.replace(next);
        this.previous = old;
        this.diedAt = 0;
        this.failure = null;
        log(`now runs ${short(next)}`);
      } catch (error) {
        const times = (this.failure?.times ?? 0) + 1;
        this.failure = { key, times, retryAt: Date.now() + (times === 1 ? FIRST_RETRY_MS : RETRY_MS), why: reason(error) };
        log(`${short(next)} does not start: ${reason(error)}. Still on ${short(old)}`);
        if (!this.alive) await this.recover("it stopped while the next version was starting");
      }
    });
    this.saveState();
  }

  /** Keeps the client's messages until `work` ends, so they reach the server that is left. */
  private async holding(work: () => Promise<void>) {
    this.held = [];
    await work();
    const held = this.held;
    this.held = null;
    for (const line of held) this.fromClient(line);
  }

  // INVARIANT: called with no call in flight and inside holding(), so one server at a time talks to
  // the client and the channel can't change halfway.
  private async replace(version: Version) {
    const next = new Server(version, this.channel);
    try {
      const list = await next.handshake(this.initialize!);
      await next.backOnChannel();
      const tools = schemas(list);
      for (const [name, schema] of tools) {
        const old = this.tools.get(name);
        if (old && JSON.stringify(old) !== JSON.stringify(schema)) this.changed.add(name);
      }
      this.server.stop();
      this.use(next);
      this.tools = tools;
      this.toClient({ method: "notifications/tools/list_changed" });
      this.toClient({ method: "notifications/prompts/list_changed" });
    } catch (error) {
      next.stop();
      throw error;
    }
  }

  private failPending(what: string) {
    for (const id of this.pending.keys()) {
      this.toClient({
        id,
        error: { code: -32000, message: `This call to the Figma MCP server ${what}. Check in Figma whether it applied before repeating it.` },
      });
    }
    this.pending.clear();
  }

  private async serverDied(how: string) {
    this.alive = false;
    this.failPending("was cut: the server stopped during this call");
    if (this.held) return;
    if (!this.initialized) return this.leave(`${short(this.server.version)} stopped (${how}) before the session started`);
    await this.holding(() => this.recover(`it stopped (${how})`));
    this.saveState();
  }

  /**
   * The server is dead. Starts the same version again after a first late death; after a quick or a
   * repeated one, goes back to the version before the last swap. There is one way back, so a session
   * whose previous version fails too ends instead of going round.
   */
  private async recover(why: string) {
    const broken = this.server.version;
    const now = Date.now();
    const again = now - this.usedAt >= QUICK_DEATH_MS && now - this.diedAt >= REPEATED_DEATH_MS;
    this.diedAt = now;
    if (again) {
      log(`${short(broken)}: ${why}; starting it again`);
      try {
        return await this.replace(broken);
      } catch (error) {
        why += `, and it does not start again: ${reason(error)}`;
      }
    }
    const back = this.previous;
    if (!back) return this.leave(`${short(broken)}: ${why}, and there is no earlier version to go back to`);
    this.previous = null;
    this.diedAt = 0;
    this.rejected = { id: broken.id, why: `went back from ${short(broken)}: ${why}` };
    log(`${this.rejected.why}. Starting ${short(back)}`);
    await this.replace(back).catch((error) =>
      this.leave(`${short(broken)}: ${why}, and the version before it, ${short(back)}, does not start: ${reason(error)}`));
  }

  private saveState(note?: string, ended = false) {
    note ??= this.rejected?.why ?? (this.failure ? `could not start the published version: ${this.failure.why}` : undefined);
    const state = JSON.stringify({
      pid: process.pid,
      keeper: KEEPER_VERSION,
      id: this.server.version.id,
      sha: this.server.version.sha,
      serverPid: this.server.process.pid,
      channel: this.channel,
      cwd: process.cwd(),
      session: process.env.ORCA_AGENT_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || null,
      previous: this.previous?.id ?? null,
      note: note ?? null,
      ended,
    });
    if (state === this.lastState) return;
    this.lastState = state;
    try {
      fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
      fs.writeFileSync(`${STATE_FILE}.tmp`, state);
      fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
    } catch (error) {
      log(`could not write ${STATE_FILE}: ${reason(error)}`);
    }
  }

  /** Ends the session. With a problem, its state file stays so that `sessions` can say what happened. */
  private leave(problem?: string): never {
    this.server.stop();
    if (problem) {
      log(`the session ends: ${problem}`);
      this.saveState(problem, true);
    } else fs.rmSync(STATE_FILE, { force: true });
    process.exit(problem ? 1 : 0);
  }
}

const short = (version: Version) => version.sha.slice(0, 12);

function schemas(tools: Message[]) {
  return new Map<string, Message>(tools.map((t) => [t.name, t.inputSchema ?? {}]));
}

const version = process.env.FIGMA_KEEPER === "0" ? null : published();
if (version) new Keeper().start(version);
else {
  const sibling = path.join(path.dirname(ENTRY), `tools-server${path.extname(ENTRY)}`);
  import(pathToFileURL(sibling).href).catch((error) => {
    process.stderr.write(`[ERROR] Could not start ${sibling}: ${reason(error)}\n`);
    process.exit(1);
  });
}
