import { spawn, ChildProcess } from "child_process";
import * as net from "net";
import * as path from "path";
import WebSocket from "ws";

const TIMEOUT_MS = 1000;
let relay: ChildProcess;
let port: number;
const sockets: WebSocket[] = [];
const timers: NodeJS.Timeout[] = [];

const freePort = () => new Promise<number>((resolve) => {
  const server = net.createServer();
  server.listen(0, "127.0.0.1", () => {
    const { port: found } = server.address() as net.AddressInfo;
    server.close(() => resolve(found));
  });
});

const open = async () => {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const socket = await new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        ws.once("open", () => resolve(ws));
        ws.once("error", reject);
      });
      sockets.push(socket);
      return socket;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error("The relay did not start");
};

const join = (ws: WebSocket, channel: string, role?: string) => new Promise<void>((resolve) => {
  ws.once("message", () => resolve());
  ws.send(JSON.stringify({ type: "join", channel, role, id: `join-${channel}` }));
});

async function call(channel: string, progressEveryMs: number | null, finishAfterMs: number) {
  const plugin = await open();
  const agent = await open();
  await join(plugin, channel, "plugin");
  await join(agent, channel);
  const id = `req-${channel}`;
  plugin.on("message", (data) => {
    if (JSON.parse(String(data)).message?.command !== "apply_operations") return;
    const progress = progressEveryMs === null ? null : setInterval(() => {
      plugin.send(JSON.stringify({ id, type: "progress_update", channel, message: { id, type: "progress_update", data: {} } }));
    }, progressEveryMs);
    if (progress) timers.push(progress);
    timers.push(setTimeout(() => {
      if (progress) clearInterval(progress);
      plugin.send(JSON.stringify({ id, type: "message", channel, message: { id, result: { ok: true } } }));
    }, finishAfterMs));
  });
  return new Promise<{ result?: unknown; error?: string }>((resolve) => {
    agent.on("message", (data) => {
      const { message } = JSON.parse(String(data));
      if (message?.id === id && !message.command && (message.result || message.error)) resolve(message);
    });
    agent.send(JSON.stringify({ id, type: "message", channel, message: { id, command: "apply_operations", params: {} } }));
  });
}

beforeAll(async () => {
  port = await freePort();
  relay = spawn("bun", ["run", path.join(__dirname, "../../src/socket.ts")], {
    env: { ...process.env, FIGMA_SOCKET_PORT: String(port), FIGMA_SOCKET_COMMAND_TIMEOUT_MS: String(TIMEOUT_MS) },
    stdio: "ignore",
  });
  (await open()).close();
}, 20000);

afterAll(async () => {
  timers.forEach(clearTimeout);
  sockets.forEach((socket) => socket.terminate());
  await new Promise((resolve) => {
    relay.once("exit", resolve);
    relay.kill("SIGKILL");
  });
});

describe("relay: command timeout", () => {
  it("waits past the timeout while the plugin reports progress", async () => {
    await expect(call("busy", 300, TIMEOUT_MS * 2.5)).resolves.toMatchObject({ result: { ok: true } });
  }, 15000);

  it("times out a silent command", async () => {
    await expect(call("silent", null, TIMEOUT_MS * 2.5)).resolves.toMatchObject({ error: expect.stringMatching(/timed out/) });
  }, 15000);
});
