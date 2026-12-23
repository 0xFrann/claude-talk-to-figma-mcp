import { createServer, Server } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

jest.mock("child_process", () => ({ execFile: jest.fn() }));

const CHEQO = "vxKwXYBejXPyg9I9GRVGHE";
const LANDING = "4uajtCixQ6Vj4apyhkvb4p";

type Plugin = { fileKey: string; busy?: boolean };

/** A relay with fake plugins, and a Mac whose Figma starts a plugin on the clicked tab only when unlocked. */
async function setup() {
  const plugins: Record<string, Plugin> = {};
  const mac = { locked: false, tab: "", opened: [] as string[], clicks: 0, startsIn: "" };
  const received: any[] = [];

  const http: Server = createServer((_req, res) => {
    res.end(JSON.stringify({
      queue: { channels: Object.entries(plugins).map(([channel, p]) => ({ channel, queueDepth: 0, isProcessing: !!p.busy })) },
      channels: Object.keys(plugins).map((channel) => ({ channel, plugins: 1 })),
    }));
  });
  const wss = new WebSocketServer({ server: http }).on("connection", (socket) => {
    socket.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      const answer = (message: object) => socket.send(JSON.stringify({ type: "message", message: { id: m.id, ...message } }));
      if (m.type === "join") return answer({ result: `Connected to channel: ${m.channel}` });
      received.push({ channel: m.channel, ...m.message });
      const plugin = plugins[m.channel];
      if (!plugin) return answer({ error: "No Figma plugin connected to this channel" });
      const { expectedFileKey } = m.message.params;
      if (expectedFileKey && expectedFileKey !== plugin.fileKey) return answer({ error: "WRONG_FILE" });
      answer({ result: { status: "ok", fileKey: plugin.fileKey, fileName: "Untitled" } });
    });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));

  process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "connect-file-"));
  process.argv = [...argv.slice(0, 2), `--port=${(http.address() as AddressInfo).port}`];
  Object.defineProperty(process, "platform", { value: "darwin" });
  jest.resetModules();
  jest.doMock("../../src/talk_to_figma_mcp/utils/plugin-autolaunch", () => ({
    ...jest.requireActual("../../src/talk_to_figma_mcp/utils/plugin-autolaunch"),
    sleep: () => new Promise((r) => setTimeout(r, 20)),
  }));

  (require("child_process").execFile as jest.Mock).mockImplementation((cmd: string, args: string[], _o: object, cb: Function) => {
    const script = args.join(" ");
    if (cmd === "ioreg") return cb(null, `<plist><key>CGSSessionScreenIsLocked</key>\n<${mac.locked}/>`, "");
    if (cmd === "open") {
      mac.tab = args[0].split("/").pop()!;
      mac.opened.push(args[0]);
    } else if (script.includes("count of windows")) {
      return cb(null, mac.locked ? "0" : "1", "");
    } else if (script.includes("click menu item")) {
      mac.clicks++;
      if (!mac.locked) plugins[`new${mac.clicks}`] = { fileKey: mac.startsIn || mac.tab };
    }
    cb(null, "", "");
  });

  const websocket = require("../../src/talk_to_figma_mcp/utils/websocket");
  const server = new McpServer({ name: "t", version: "1" }, { capabilities: { tools: {} } });
  const tools: Record<string, Function> = {};
  jest.spyOn(server, "tool").mockImplementation(((...a: any[]) => { tools[a[0]] = a[a.length - 1]; }) as any);
  require("../../src/talk_to_figma_mcp/tools/document-tools").registerDocumentTools(server);
  websocket.connectToFigma(Number(process.argv[2].split("=")[1]));
  for (let i = 0; i < 100; i++) {
    try { await websocket.joinChannel("none"); } catch (e) { if (!/^Not connected/.test((e as Error).message)) break; }
    await new Promise((r) => setTimeout(r, 20));
  }
  received.length = 0;
  mac.opened.length = 0;
  cleanup = async () => {
    // The client reconnects forever: let it see the close with a clock that never fires.
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"] });
    wss.clients.forEach((client) => client.terminate());
    http.closeAllConnections();
    http.close();
    for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
    jest.useRealTimers();
  };
  const connect = async (file: string) => {
    const result = await tools.connect_file({ file });
    return { ...result, text: result.content[0].text as string };
  };
  return { plugins, mac, received, connect, websocket };
}

const argv = process.argv;
const platform = process.platform;
const home = process.env.HOME;
let cleanup = async () => {};
afterEach(async () => {
  await cleanup();
  cleanup = async () => {};
  process.argv = argv;
  process.env.HOME = home;
  Object.defineProperty(process, "platform", { value: platform });
});

describe("parseFileKey", () => {
  const { parseFileKey } = require("../../src/talk_to_figma_mcp/utils/connect-file");
  it.each([
    [CHEQO],
    [`https://www.figma.com/design/${CHEQO}`],
    [`https://www.figma.com/design/${CHEQO}/Cheqo?node-id=0-1&t=x`],
    [`https://figma.com/board/${CHEQO}/x`],
    [`figma://file/${CHEQO}`],
    [`https://www.figma.com/design/${LANDING}/branch/${CHEQO}/x`],
  ])("reads the key of %s", (link) => expect(parseFileKey(link)).toBe(CHEQO));

  it.each(["Untitled", "zj6iaqhj", `https://evil.com/design/${CHEQO}`, `https://www.figma.com/slides/${CHEQO}`, "https://www.figma.com/files/drafts"])(
    "refuses %s", (link) => expect(() => parseFileKey(link)).toThrow(/not a link/));
});

describe("connect_file", () => {
  it("joins the file by key when another one has the same name, without touching Figma", async () => {
    const t = await setup();
    t.plugins.pcgm5u5y = { fileKey: LANDING };
    t.plugins.zj6iaqhj = { fileKey: CHEQO };
    const result = await t.connect(`https://www.figma.com/design/${CHEQO}`);
    expect(JSON.parse(result.text)).toEqual({ connected: true, channel: "zj6iaqhj", fileKey: CHEQO, fileName: "Untitled" });
    expect(t.mac.opened).toEqual([]);
    expect(t.mac.clicks).toBe(0);
  });

  it("opens a file it never saw and joins the channel its plugin made", async () => {
    const t = await setup();
    t.plugins.pcgm5u5y = { fileKey: LANDING };
    const result = await t.connect(CHEQO);
    expect(JSON.parse(result.text)).toMatchObject({ connected: true, channel: "new1", fileKey: CHEQO });
    expect(t.mac.opened).toEqual([`figma://file/${CHEQO}`]);
  });

  it("connects to a running plugin with the screen locked", async () => {
    const t = await setup();
    t.mac.locked = true;
    t.plugins.zj6iaqhj = { fileKey: CHEQO };
    expect(JSON.parse((await t.connect(CHEQO)).text).connected).toBe(true);
  });

  it("does not click with the screen locked, and opens the plugin by itself after the unlock", async () => {
    const t = await setup();
    t.mac.locked = true;
    const result = await t.connect(CHEQO);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/NOT CONNECTED.*screen is locked/);
    expect(t.mac.clicks).toBe(0);
    await expect(t.websocket.sendCommandToFigma("rename_node", {})).rejects.toThrow(/Must join a channel/);
    t.mac.locked = false;
    for (let i = 0; i < 80 && !t.plugins.new1; i++) await new Promise((r) => setTimeout(r, 100));
    expect(t.plugins.new1).toEqual({ fileKey: CHEQO });
  });

  it("does not open the plugin again over one that is busy and may be this file", async () => {
    const t = await setup();
    t.plugins.unknown1 = { fileKey: CHEQO, busy: true };
    expect((await t.connect(CHEQO)).text).toMatch(/unknown1 is busy and may be this file/);
    expect(t.mac.clicks).toBe(0);
  });

  it("does not join when the plugin started in another file", async () => {
    const t = await setup();
    t.mac.startsIn = LANDING;
    const result = await t.connect(CHEQO);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/did not start the plugin in that file/);
    expect(t.websocket.getCurrentChannel()).toBeNull();
  });

  it("sends the joined fileKey with every command, so a plugin in another file refuses it", async () => {
    const t = await setup();
    t.plugins.zj6iaqhj = { fileKey: CHEQO };
    await t.connect(CHEQO);
    await t.websocket.sendCommandToFigma("rename_node", { nodeId: "1:1" });
    expect(t.received[t.received.length - 1]).toMatchObject({ command: "rename_node", params: { nodeId: "1:1", expectedFileKey: CHEQO } });
    t.plugins.zj6iaqhj.fileKey = LANDING;
    await expect(t.websocket.sendCommandToFigma("rename_node", { nodeId: "1:1" })).rejects.toThrow("WRONG_FILE");
  });

  it("join_channel with a channel also binds the file that is there", async () => {
    const t = await setup();
    t.plugins.pcgm5u5y = { fileKey: LANDING };
    await expect(t.websocket.joinChannel("pcgm5u5y", CHEQO)).rejects.toThrow(/not vxKw|WRONG_FILE/);
    expect(await t.websocket.joinChannel("pcgm5u5y")).toMatchObject({ fileKey: LANDING });
    t.plugins.pcgm5u5y.fileKey = CHEQO;
    await expect(t.websocket.sendCommandToFigma("rename_node", {})).rejects.toThrow("WRONG_FILE");
  });
});
