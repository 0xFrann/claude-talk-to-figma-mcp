import { spawn, ChildProcess } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import WebSocket from "ws";

const SOURCE = path.join(__dirname, "../../src/socket.ts");
const MAX_BYTES = 20_000;
let workdir: string;
let stdoutFile: string;
let port: number;
let relay: ChildProcess | undefined;
let sockets: WebSocket[] = [];

const freePort = () => new Promise<number>((resolve) => {
  const server = net.createServer();
  server.listen(0, "127.0.0.1", () => {
    const { port: found } = server.address() as net.AddressInfo;
    server.close(() => resolve(found));
  });
});

const connect = () => new Promise<WebSocket>((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  ws.once("open", () => { sockets.push(ws); resolve(ws); });
  ws.once("error", reject);
});

const waitFor = async (check: () => boolean | Promise<boolean>) => {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting");
};

const logFile = () => path.join(workdir, `claude-talk-to-figma-relay-${port}.log`);
const readLog = () => fs.readFileSync(logFile(), "utf8");

async function startRelay(script: string, logDir = workdir) {
  const out = fs.openSync(stdoutFile, "a");
  relay = spawn("bun", ["run", script], {
    env: { ...process.env, FIGMA_SOCKET_PORT: String(port), FIGMA_SOCKET_LOG_DIR: logDir },
    stdio: ["ignore", out, out],
  });
  fs.closeSync(out);
  await waitFor(() => connect().then(() => true, () => false));
}

function smallLogScript() {
  const small = fs.readFileSync(SOURCE, "utf8").replace("LOG_MAX_BYTES = 5 * 1024 * 1024", `LOG_MAX_BYTES = ${MAX_BYTES}`);
  expect(small).toContain(`LOG_MAX_BYTES = ${MAX_BYTES};`);
  const script = path.join(workdir, "socket.ts");
  fs.writeFileSync(script, small);
  return script;
}

const reply = (ws: WebSocket) => new Promise<any>((resolve) => ws.once("message", (data) => resolve(JSON.parse(String(data)))));

const join = async (channel: string) => {
  const ws = await connect();
  const joined = new Promise<void>((resolve) => ws.on("message", (data) => {
    if (JSON.parse(String(data)).message?.id === `join-${channel}`) resolve();
  }));
  ws.send(JSON.stringify({ type: "join", channel, id: `join-${channel}` }));
  await joined;
  return ws;
};

const sendNotes = async (ws: WebSocket, count: number, afterEach = () => {}) => {
  for (let i = 0; i < count; i++) {
    const echoed = reply(ws);
    ws.send(JSON.stringify({ type: "message", channel: "busy", message: { id: `note-${i}` } }));
    await echoed;
    afterEach();
  }
};

beforeEach(async () => {
  port = await freePort();
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-log-"));
  stdoutFile = path.join(workdir, "stdout.log");
});

afterEach(async () => {
  sockets.forEach((socket) => socket.terminate());
  sockets = [];
  if (relay) {
    const exited = new Promise((resolve) => relay!.once("exit", resolve));
    relay.kill("SIGKILL");
    await exited;
    relay = undefined;
  }
  fs.rmSync(workdir, { recursive: true, force: true });
});

describe("relay log: content", () => {
  it("writes one short line for a large message, without its content", async () => {
    await startRelay(SOURCE);
    const plugin = await join("big");
    const agent = await join("big");
    const secret = "PAYLOAD".repeat(300_000);
    plugin.on("message", (data) => {
      if (JSON.parse(String(data)).message?.command !== "get_node_info") return;
      plugin.send(JSON.stringify({ type: "message", channel: "big", message: { id: "req-1", result: { secret } } }));
    });
    const answered = new Promise<any>((resolve) => agent.on("message", (data) => {
      const { message } = JSON.parse(String(data));
      if (message?.id === "req-1" && message.result) resolve(message.result);
    }));
    agent.send(JSON.stringify({ type: "message", channel: "big", message: { id: "req-1", command: "get_node_info", params: { note: "PAYLOAD" } } }));
    expect((await answered).secret).toHaveLength(secret.length);

    const log = readLog();
    expect(log).not.toContain("PAYLOAD");
    expect(log).toMatch(/Message from client_\w+: channel big, id req-1, command get_node_info, \d+ bytes\n/);
    expect(log).toMatch(/Message from client_\w+: channel big, id req-1, result, 21\d{5} bytes\n/);
    expect(log.length).toBeLessThan(5_000);
  }, 20000);

  it("does not quote a message that is not JSON", async () => {
    await startRelay(SOURCE);
    const ws = await join("broken");
    const answer = reply(ws);
    ws.send("PAYLOAD".repeat(1000));
    expect(await answer).toMatchObject({ type: "error" });
    expect(readLog()).toMatch(/Error handling message from client_\w+ \(7000 bytes\): not valid JSON/);
    expect(readLog()).not.toContain("PAYLOAD");
  }, 20000);

  it("keeps the code and reason of a disconnection, with its time", async () => {
    await startRelay(SOURCE);
    (await join("bye")).close(4001, "going away");
    await waitFor(() => /^\d{4}-\d\d-\d\dT[\d:.]+Z \[INFO\] WebSocket closed for client \w+: Code 4001, Reason: going away$/m.test(readLog()));
  }, 20000);
});

describe("relay log: files", () => {
  it("rotates to one .1 file at the limit while it runs, and leaves stdout with the start line", async () => {
    await startRelay(smallLogScript());
    let largest = 0;
    await sendNotes(await join("busy"), 1000, () => {
      largest = Math.max(largest, fs.statSync(logFile()).size);
    });
    expect(largest).toBeGreaterThan(MAX_BYTES / 2);
    expect(largest).toBeLessThanOrEqual(MAX_BYTES);
    expect(fs.statSync(`${logFile()}.1`).size).toBeLessThanOrEqual(MAX_BYTES);
    expect(fs.readdirSync(workdir).filter((name) => name.includes("relay-")).sort())
      .toEqual([path.basename(logFile()), `${path.basename(logFile())}.1`]);
    const kept = fs.readFileSync(`${logFile()}.1`, "utf8") + readLog();
    const ids = [...kept.matchAll(/id note-(\d+),/g)].map((match) => Number(match[1]));
    expect(ids).toEqual(ids.map((_, i) => 1000 - ids.length + i));
    expect(ids.length).toBeGreaterThan(50);
    expect(fs.readFileSync(stdoutFile, "utf8")).toMatch(/^\S+ \[INFO\] .*running on port \d+, log: .*, pid \d+, started by pid \d+\n$/);
  }, 30000);

  it("never touches a file over the limit that a launcher put on stdout", async () => {
    const foreign = "someone else's line\n".repeat(600_000);
    fs.writeFileSync(stdoutFile, foreign);
    await startRelay(smallLogScript());
    await sendNotes(await join("busy"), 300);
    expect(fs.existsSync(`${logFile()}.1`)).toBe(true);
    const after = fs.readFileSync(stdoutFile, "utf8");
    expect(after.startsWith(foreign)).toBe(true);
    expect(after.length - foreign.length).toBeLessThan(1000);
  }, 30000);

  it("moves the lines of the relay before it to .1 instead of dropping them", async () => {
    const earlier = "earlier relay\n".repeat(MAX_BYTES / 14);
    fs.writeFileSync(logFile(), earlier);
    await startRelay(smallLogScript());
    expect(fs.readFileSync(`${logFile()}.1`, "utf8").startsWith(earlier)).toBe(true);
    expect(readLog()).toContain("running on port");
  }, 20000);

  it("does not write in the log of the relay that already has the port", async () => {
    await startRelay(SOURCE);
    const before = readLog();
    const second = spawn("bun", ["run", SOURCE], {
      env: { ...process.env, FIGMA_SOCKET_PORT: String(port), FIGMA_SOCKET_LOG_DIR: workdir, FIGMA_SOCKET_COMMAND_TIMEOUT_MS: "1" },
      stdio: "ignore",
    });
    expect(await new Promise((resolve) => second.once("exit", resolve))).not.toBe(0);
    expect(readLog().slice(before.length)).not.toMatch(/Ignoring|running on port|was killed/);
  }, 20000);

  it.each(["SIGTERM", "SIGINT"] as const)("writes one line for %s, and the next relay does not call it a kill", async (signal) => {
    await startRelay(SOURCE);
    relay!.kill(signal);
    await new Promise((resolve) => relay!.once("exit", resolve));
    expect(readLog()).toContain(`${signal}: closing`);
    await startRelay(SOURCE);
    expect(readLog()).not.toContain("was killed");
  }, 20000);

  it("survives SIGHUP when it was started with nohup", async () => {
    relay = spawn("nohup", ["bun", "run", SOURCE], {
      env: { ...process.env, FIGMA_SOCKET_PORT: String(port), FIGMA_SOCKET_LOG_DIR: workdir },
      stdio: ["ignore", "ignore", "ignore"],
    });
    await waitFor(() => connect().then(() => true, () => false));
    relay.kill("SIGHUP");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(relay.exitCode ?? relay.signalCode).toBeNull();
    await connect();
  }, 20000);

  it("says that the relay before it was killed", async () => {
    await startRelay(SOURCE);
    relay!.kill("SIGKILL");
    await new Promise((resolve) => relay!.once("exit", resolve));
    await startRelay(SOURCE);
    expect(readLog()).toMatch(/\[WARN\] The relay before this one was killed \(SIGKILL, SIGHUP\) or crashed: .* at \d{4}-\d\d-\d\dT[\d:.]+Z/);
  }, 20000);

  it("keeps working when the log cannot be written, and says it once", async () => {
    await startRelay(SOURCE, path.join(workdir, "missing"));
    await sendNotes(await join("busy"), 20);
    expect(fs.readFileSync(stdoutFile, "utf8").match(/Cannot write the relay log/g)).toHaveLength(1);
  }, 20000);
});
