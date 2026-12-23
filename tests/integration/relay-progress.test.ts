import { spawn, ChildProcess } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import WebSocket from "ws";

const TIMEOUT_MS = 1000;
const SOURCE = path.join(__dirname, "../../src/socket.ts");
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

let workdir: string;

const start = (script: string, timeout: string) => {
  const child = spawn("bun", ["run", script], {
    env: { ...process.env, FIGMA_SOCKET_PORT: String(port), FIGMA_SOCKET_COMMAND_TIMEOUT_MS: timeout, FIGMA_SOCKET_LOG_DIR: workdir },
  });
  const output: string[] = [];
  child.stdout!.on("data", (data) => output.push(String(data)));
  child.stderr!.on("data", (data) => output.push(String(data)));
  return { child, output };
};

const stop = (child: ChildProcess) => new Promise((resolve) => {
  child.once("exit", resolve);
  child.kill("SIGKILL");
});

beforeAll(async () => {
  port = await freePort();
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-"));
  const lowered = fs.readFileSync(SOURCE, "utf8").replace("MIN_COMMAND_TIMEOUT_MS = 90_000", "MIN_COMMAND_TIMEOUT_MS = 1");
  fs.writeFileSync(path.join(workdir, "socket.ts"), lowered);
  relay = start(path.join(workdir, "socket.ts"), String(TIMEOUT_MS)).child;
  (await open()).close();
}, 20000);

afterAll(async () => {
  timers.forEach(clearTimeout);
  sockets.forEach((socket) => socket.terminate());
  await stop(relay);
  fs.rmSync(workdir, { recursive: true, force: true });
});

describe("relay: command timeout", () => {
  it("waits past the timeout while the plugin reports progress", async () => {
    await expect(call("busy", 300, TIMEOUT_MS * 2.5)).resolves.toMatchObject({ result: { ok: true } });
  }, 15000);

  it("times out a silent command", async () => {
    await expect(call("silent", null, TIMEOUT_MS * 2.5)).resolves.toMatchObject({ error: expect.stringMatching(/timed out/) });
  }, 15000);
});

describe("relay: FIGMA_SOCKET_COMMAND_TIMEOUT_MS", () => {
  const startupLog = async (value: string) => {
    port = await freePort();
    const { child, output } = start(SOURCE, value);
    (await open()).close();
    await stop(child);
    return output.join("");
  };

  it.each(["-1", "0", "1.5", "0x10", "1e6", "Infinity", "abc", "89999", "2147483648"])(
    "ignores %s, says why and uses 120000",
    async (value) => {
      const log = await startupLog(value);
      expect(log).toContain(`Ignoring FIGMA_SOCKET_COMMAND_TIMEOUT_MS=${value}`);
      expect(log).toContain("Using 120000");
    },
    20000
  );

  it.each(["", "90000", "2147483647"])("accepts '%s'", async (value) => {
    expect(await startupLog(value)).not.toContain("Ignoring");
  }, 20000);

  it("does not time out at once with a value the timer cannot hold", async () => {
    port = await freePort();
    const { child } = start(SOURCE, "Infinity");
    await expect(call("huge", null, 300)).resolves.toMatchObject({ result: { ok: true } });
    await stop(child);
  }, 20000);
});
