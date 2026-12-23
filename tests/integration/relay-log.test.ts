import { spawn, ChildProcess } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import WebSocket from "ws";

const SOURCE = path.join(__dirname, "../../src/socket.ts");
const MAX_BYTES = 20_000;
let workdir: string;
let logFile: string;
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

const readLog = () => fs.readFileSync(logFile, "utf8");

async function startRelay(script: string) {
  port = await freePort();
  const out = fs.openSync(logFile, "a");
  relay = spawn("bun", ["run", script], {
    env: { ...process.env, FIGMA_SOCKET_PORT: String(port) },
    stdio: ["ignore", out, out],
  });
  fs.closeSync(out);
  await waitFor(() => connect().then(() => true, () => false));
}

function smallLogScript() {
  const source = fs.readFileSync(SOURCE, "utf8");
  const small = source
    .replace("LOG_MAX_BYTES = 10 * 1024 * 1024", `LOG_MAX_BYTES = ${MAX_BYTES}`)
    .replace("LOG_KEEP_BYTES = 1024 * 1024", "LOG_KEEP_BYTES = 2_000");
  expect(small).toContain(`LOG_MAX_BYTES = ${MAX_BYTES};`);
  expect(small).toContain("LOG_KEEP_BYTES = 2_000;");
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

beforeEach(() => {
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-log-"));
  logFile = path.join(workdir, "relay.log");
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

describe("relay log: size", () => {
  it("never passes the limit while the relay runs, and keeps the last lines", async () => {
    await startRelay(smallLogScript());
    const ws = await join("busy");
    let largest = 0;
    for (let i = 0; i < 1000; i++) {
      const echoed = reply(ws);
      ws.send(JSON.stringify({ type: "message", channel: "busy", message: { id: `note-${i}` } }));
      await echoed;
      largest = Math.max(largest, fs.statSync(logFile).size);
    }
    expect(largest).toBeGreaterThan(MAX_BYTES / 2);
    expect(largest).toBeLessThanOrEqual(MAX_BYTES);
    const log = readLog();
    expect(log).toContain(`Log reached ${MAX_BYTES} bytes`);
    expect(log).toContain("id note-999,");
    expect(log).toContain("id note-990,");
    expect(log).not.toContain("id note-0,");
  }, 30000);

  it("empties a file that was already over the limit when it starts", async () => {
    fs.writeFileSync(logFile, "old line\n".repeat(MAX_BYTES));
    await startRelay(smallLogScript());
    expect(fs.statSync(logFile).size).toBeLessThanOrEqual(MAX_BYTES);
    expect(readLog()).toContain("server running on port");
    expect(readLog()).not.toContain("old line");
  }, 20000);
});
