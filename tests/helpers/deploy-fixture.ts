import { ChildProcess, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const ROOT = path.resolve(__dirname, "../..");
const CHANNEL = "testchan";

const BUILD = `import fs from "node:fs";
const dir = process.env.FIXTURE_DIR;
fs.appendFileSync(dir + "/builds", "build\\n");
while (fs.existsSync(dir + "/hold-build")) await Bun.sleep(50);
if (fs.existsSync("src/broken")) {
  if (fs.existsSync(dir + "/hold-after-failure")) fs.writeFileSync(dir + "/hold-build", "");
  console.error("broken build");
  process.exit(1);
}
fs.rmSync("dist", { recursive: true, force: true });
const r = await Bun.build({ entrypoints: ["src/socket.ts"], outdir: "dist", target: "bun" });
if (!r.success) process.exit(1);
fs.cpSync("src/talk_to_figma_mcp", "dist/talk_to_figma_mcp", { recursive: true });
`;

const SERVER = `import readline from "node:readline";
const answers = {
  initialize: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } },
  "tools/list": { tools: [{ name: "ping", inputSchema: { type: "object" } }] },
};
readline.createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (answers[m.method]) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: answers[m.method] }) + "\\n");
});
`;

const RELAUNCH = `import fs from "node:fs";
fs.appendFileSync(process.env.FIXTURE_DIR + "/relaunched", process.argv[2] + "\\n");
console.log("reopened " + process.argv[2]);
`;

// Enough of launchctl for one job: bootstrap and kickstart start it, KeepAlive brings it back, bootout ends it.
const LAUNCHCTL = `#!/bin/sh
S="$FIXTURE_DIR/service"
echo "$*" >> "$FIXTURE_DIR/launchctl-calls"
case "$1" in
  version) echo fake ;;
  print) [ -f "$S" ] || exit 113; echo "	pid = $(cat "$S.pid" 2>/dev/null)" ;;
  kickstart) [ -f "$FIXTURE_DIR/launchctl-hangs" ] && exec sleep 300; [ -f "$S" ] || exit 113; rm -f "$S.paused" ;;
  bootstrap)
    [ -f "$FIXTURE_DIR/launchctl-fails" ] && { echo "Bootstrap failed: 5" >&2; exit 5; }
    touch "$S"
    shift 2
    sed -n '/<array>/,/<\\/array>/s/.*<string>\\(.*\\)<\\/string>/\\1/p' "$1" | sed 's/&lt;/</g;s/&gt;/>/g;s/&amp;/\\&/g' > "$S.args"
    shift
    while IFS= read -r arg; do set -- "$@" "$arg"; done < "$S.args"
    env -i HOME="$HOME" PATH="$PATH" TMPDIR="$TMPDIR" FIGMA_SOCKET_PORT="$FIGMA_SOCKET_PORT" sh -c '
      while [ -f "$0" ]; do [ -f "$0.paused" ] && { sleep 0.1; continue; }; "$@" >> "$TMPDIR/claude-talk-to-figma-socket.log" 2>&1 & echo $! > "$0.pid"; wait $!; sleep 0.2; done' "$S" "$@" > /dev/null 2>&1 & ;;
  bootout) rm -f "$S"; kill "$(cat "$S.pid")"; sleep 0.5 ;;
esac
`;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(what: string, check: () => T | Promise<T>, ms = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

export interface Run {
  child: ChildProcess;
  output: () => string;
  done: Promise<{ code: number | null; out: string }>;
}

export class DeployFixture {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "figma-deploy-")));
  live = path.join(this.dir, "live");
  private dev = path.join(this.dir, "dev");
  private origin = path.join(this.dir, "origin.git");
  private clients: { stop: () => void }[] = [];
  private runs: ChildProcess[] = [];
  port = 0;
  env: NodeJS.ProcessEnv = {};

  async setup() {
    this.port = await freePort();
    if (this.port === 3055) throw new Error("the tests never use the live relay's port");
    const home = path.join(this.dir, "home");
    fs.mkdirSync(home);
    fs.mkdirSync(path.join(this.dir, "bin"));
    fs.writeFileSync(path.join(this.dir, "bin/launchctl"), LAUNCHCTL, { mode: 0o755 });
    fs.writeFileSync(path.join(this.dir, "bin/getconf"), '#!/bin/sh\necho "$FIXTURE_DIR/"\n', { mode: 0o755 });
    this.env = {
      ...process.env,
      HOME: home,
      TMPDIR: this.dir,
      PATH: `${path.join(this.dir, "bin")}:${process.env.PATH}`,
      ORCA_PROVIDER_TREE: "the-session-that-ran-this",
      FIXTURE_DIR: this.dir,
      FIGMA_RESTART_SCREEN_LOCKED: "0",
      FIGMA_SOCKET_PORT: String(this.port),
      ORCA_AGENT_SESSION_ID: "11111111-1111-4111-8111-111111111111",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    };
    delete this.env.FIGMA_LIVE_CHECKOUT;
    this.git(this.dir, "init", "-q", "--bare", "-b", "main", this.origin);
    this.git(this.dir, "init", "-q", "-b", "main", this.dev);
    this.git(this.dev, "remote", "add", "origin", this.origin);
    this.commit("chore(test): start", {
      "package.json": JSON.stringify({ type: "module", scripts: { build: "bun build.mjs" } }),
      ".gitignore": "dist\n",
      "build.mjs": BUILD,
      "src/socket.ts": fs.readFileSync(path.join(ROOT, "src/socket.ts"), "utf8"),
      "src/talk_to_figma_mcp/server.js": SERVER,
      "src/talk_to_figma_mcp/tools-server.js": SERVER,
      "src/talk_to_figma_mcp/relaunch-plugin.js": RELAUNCH,
      "src/claude_mcp_plugin/code.js": "1;\n",
    });
    this.git(this.dir, "clone", "-q", this.origin, this.live);
    execFileSync("bun", ["run", "build"], { cwd: this.live, env: this.env, stdio: "ignore" });
    fs.rmSync(path.join(this.dir, "builds"));
  }

  git(cwd: string, ...args: string[]) {
    return execFileSync("git", args, { cwd, env: this.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  }

  commit(message: string, files: Record<string, string | null>) {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(this.dev, name);
      if (text === null) fs.rmSync(file);
      else {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
      }
    }
    this.git(this.dev, "add", "-A");
    this.git(this.dev, "commit", "-q", "-m", message);
    this.git(this.dev, "push", "-q", "origin", "HEAD:main");
    return this.git(this.dev, "rev-parse", "HEAD");
  }

  relayChange(message = "fix(relay): change (#1)") {
    const now = fs.readFileSync(path.join(this.dev, "src/socket.ts"), "utf8");
    return this.commit(message, { "src/socket.ts": `${now}\n` });
  }

  head = () => this.git(this.live, "rev-parse", "HEAD");
  tags = (prefix: string) => this.git(this.origin, "tag", "-l", `${prefix}-*`).split("\n").filter(Boolean);
  tagText = (tag: string) => this.git(this.origin, "tag", "-l", "-n30", tag);
  builds = () => this.lines("builds").length;
  relaunched = () => this.lines("relaunched");
  hold = () => fs.writeFileSync(path.join(this.dir, "hold-build"), "");
  holdAfterFailure = () => fs.writeFileSync(path.join(this.dir, "hold-after-failure"), "");
  release = () => fs.rmSync(path.join(this.dir, "hold-build"), { force: true });

  private lines(name: string) {
    const file = path.join(this.dir, name);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  }

  markDeployed(sha = this.head()) {
    fs.writeFileSync(path.join(this.live, ".git/figma-deploy.json"), JSON.stringify({ deployed: sha, pending: null }));
  }

  deployState = () => JSON.parse(fs.readFileSync(path.join(this.live, ".git/figma-deploy.json"), "utf8"));

  servicePlist = () => path.join(this.env.HOME!, `Library/LaunchAgents/dev.claude-talk-to-figma.relay-${this.port}.plist`);
  pauseService = () => fs.writeFileSync(path.join(this.dir, "service.paused"), "");
  launchctlCalls = () => this.lines("launchctl-calls");
  launchctlHangs = () => fs.writeFileSync(path.join(this.dir, "launchctl-hangs"), "");
  launchctlFails = () => fs.writeFileSync(path.join(this.dir, "launchctl-fails"), "");

  async autostart() {
    const code = `const { ensureSocketServer } = await import(${JSON.stringify(path.join(ROOT, "src/talk_to_figma_mcp/utils/socket-autostart.ts"))}); await ensureSocketServer(${this.port}); process.exit(0);`;
    const child = spawn("bun", ["-e", code], { env: { ...this.env, FIGMA_SOCKET_SCRIPT: path.join(this.live, "dist/socket.js") }, stdio: "ignore" });
    await new Promise((resolve) => child.once("exit", resolve));
  }

  relayInherited(name: string) {
    return execFileSync("ps", ["eww", "-o", "command=", "-p", String(this.relayPid())], { encoding: "utf8" }).includes(`${name}=`);
  }

  rememberChannel(channel = CHANNEL) {
    const dir = path.join(this.env.HOME!, ".claude-talk-to-figma");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "files.json"), JSON.stringify({ [channel]: { fileName: "fake" } }));
  }

  relayPid() {
    try {
      const out = execFileSync("lsof", ["-nP", `-iTCP:${this.port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" });
      return Number(out.split("\n")[0]) || null;
    } catch {
      return null;
    }
  }

  async startRelay() {
    const child = spawn("bun", ["run", path.join(this.live, "dist/socket.js")], { cwd: this.live, env: this.env, stdio: "ignore" });
    await until("the relay", () => fetch(`http://127.0.0.1:${this.port}/status`).then(() => true, () => false));
    return child.pid!;
  }

  run(...args: string[]): Run {
    const child = spawn(
      process.execPath,
      [path.join(ROOT, "scripts/figma-restart.mjs"), ...args, "--repo", this.live, "--port", String(this.port), "--ping-timeout", "4", ...(args.includes("--reload-wait") ? [] : ["--reload-wait", "2"])],
      { env: this.env, detached: true, stdio: ["ignore", "pipe", "pipe"] }
    );
    this.runs.push(child);
    let out = "";
    child.stdout!.on("data", (d) => { out += d; });
    child.stderr!.on("data", (d) => { out += d; });
    const done = new Promise<{ code: number | null; out: string }>((resolve) =>
      child.on("close", (code) => resolve({ code, out })));
    return { child, output: () => out, done };
  }

  kill(run: Run) {
    process.kill(-run.child.pid!, "SIGKILL");
    return run.done;
  }

  async plugin(channel = CHANNEL) {
    const p = new FakePlugin(this, channel);
    this.clients.push(p);
    await until("the plugin", () => p.joined);
    return p;
  }

  async agent() {
    const a = new FakeAgent(this.port);
    this.clients.push(a);
    await until("the agent", () => a.joined);
    return a;
  }

  async teardown() {
    this.release();
    for (const c of this.clients) c.stop();
    for (const r of this.runs) {
      try { process.kill(-r.pid!, "SIGKILL"); } catch {}
    }
    fs.rmSync(path.join(this.dir, "service"), { force: true });
    await sleep(300);
    const pid = this.relayPid();
    if (pid && pid !== process.pid) {
      process.kill(pid, "SIGKILL");
      await until("the relay to stop", () => !this.relayPid());
    }
    fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

class FakePlugin {
  joined = false;
  answers = true;
  comesBack = true;
  frozenStartedAt?: string;
  autoReload: boolean | number[] = false;
  dieAt: number[] = [];
  reviveOnRelaunch = false;
  private codeText: string;
  codeChanges = 0;
  held: (() => void)[] = [];
  startedAt = new Date().toISOString();
  private ws?: WebSocket;
  private stopped = false;
  private timer: NodeJS.Timeout;

  constructor(private fixture: DeployFixture, private channel: string = CHANNEL) {
    this.connect();
    let seen = 0;
    const code = path.join(fixture.live, "src/claude_mcp_plugin/code.js");
    this.codeText = fs.readFileSync(code, "utf8");
    this.timer = setInterval(() => {
      // WHY: git removes the file, creates it empty and then writes it, so its date changes twice in one checkout.
      // Counting dates made one reload look like two, and a plugin that had to stay dead came back. The text changes once.
      let text = "";
      try {
        text = fs.readFileSync(code, "utf8");
      } catch {
        // git took the file away and has not created it again yet
      }
      if (text && text !== this.codeText) {
        this.codeText = text;
        this.codeChanges++;
        const reloads = this.autoReload === true || (Array.isArray(this.autoReload) && this.autoReload.includes(this.codeChanges));
        if (reloads) {
          this.startedAt = new Date().toISOString();
          if (this.dieAt.includes(this.codeChanges)) {
            this.comesBack = false;
            this.ws?.terminate();
          } else if (!this.comesBack) {
            this.comesBack = true;
            this.connect();
          }
        }
      }
      const n = fixture.relaunched().length;
      if (n > seen) {
        this.startedAt = new Date().toISOString();
        if (this.reviveOnRelaunch && !this.comesBack) this.revive();
      }
      seen = n;
    }, 50);
  }

  private connect() {
    if (this.stopped) return;
    const ws = new WebSocket(`ws://127.0.0.1:${this.fixture.port}`);
    this.ws = ws;
    ws.on("open", () => ws.send(JSON.stringify({ id: "join", type: "join", channel: this.channel })));
    ws.on("message", (raw: any) => {
      const m = JSON.parse(raw.toString()).message;
      if (m?.id === "join") this.joined = true;
      if (!m?.command || !this.answers) return;
      const reply = (result: unknown) =>
        ws.send(JSON.stringify({ type: "message", channel: this.channel, message: { id: m.id, result } }));
      if (m.command === "ping") reply({ status: "ok", fileName: "fake", startedAt: this.frozenStartedAt ?? this.startedAt });
      else this.held.push(() => reply({ ok: true }));
    });
    ws.on("error", () => {});
    ws.on("close", () => {
      this.joined = false;
      if (this.comesBack) setTimeout(() => this.connect(), 200);
    });
  }

  revive() {
    this.comesBack = true;
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.ws?.terminate();
  }
}

class FakeAgent {
  joined = false;
  closeCode: number | null = null;
  results: Record<string, any> = {};
  private ws: WebSocket;
  private n = 0;

  constructor(port: number) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}`);
    this.ws.on("open", () => this.ws.send(JSON.stringify({ id: "join", type: "join", channel: CHANNEL, sessionId: "fake-agent" })));
    this.ws.on("message", (raw: any) => {
      const m = JSON.parse(raw.toString()).message;
      if (m?.id === "join") this.joined = true;
      else if (m?.id && !m.command) this.results[m.id] = m;
    });
    this.ws.on("error", () => {});
    this.ws.on("close", (code: number) => { this.closeCode = code; });
  }

  send(command: string) {
    const id = `cmd-${this.n++}`;
    this.ws.send(JSON.stringify({ id, type: "message", channel: CHANNEL, message: { id, command, params: {} } }));
    return id;
  }

  stop() {
    this.ws.terminate();
  }
}
