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

type Plugin = { fileKey: string; busy?: boolean; startedAt?: string };

/** A relay with fake plugins, and a Mac whose Figma starts a plugin on the clicked tab only when unlocked. */
async function setup() {
  const plugins: Record<string, Plugin> = {};
  // Every file is called "Untitled", like the two real ones this was written for.
  const mac = { locked: false, tab: LANDING, opened: [] as string[], clicks: 0, startsIn: "", stuck: false, startsOn: "", ignoredClicks: 0, onOpen: async () => {} };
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
      answer({ result: { status: "ok", fileKey: plugin.fileKey, fileName: "Untitled", startedAt: plugin.startedAt } });
    });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));

  // WHY: process.env.HOME is a copy inside jest, and os.homedir() would still give the real home.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "connect-file-"));
  process.argv = [...argv.slice(0, 2), `--port=${(http.address() as AddressInfo).port}`];
  Object.defineProperty(process, "platform", { value: "darwin" });
  jest.resetModules();
  jest.doMock("os", () => ({ ...jest.requireActual("os"), homedir: () => home }));
  jest.doMock("../../src/talk_to_figma_mcp/utils/sleep", () => ({ sleep: () => new Promise((r) => setTimeout(r, 1)) }));

  (require("child_process").execFile as jest.Mock).mockImplementation((cmd: string, args: string[], _o: object, cb: Function) => {
    const script = args.join(" ");
    if (cmd === "ioreg") return cb(null, `<plist><key>CGSSessionScreenIsLocked</key>\n<${mac.locked}/>`, "");
    if (cmd === "open") {
      if (args[0] === "-a") return cb(null, "", "");
      if (!mac.stuck) mac.tab = args[0].split("/").pop()!;
      mac.opened.push(args[0]);
      return mac.onOpen().then(() => cb(null, "", ""));
    } else if (script.includes("last menu item")) {
      return cb(null, mac.tab.startsWith("recents") ? "Recents" : "Untitled", "");
    } else if (script.includes("count of windows")) {
      return cb(null, mac.locked ? "0" : "1", "");
    } else if (script.includes("click menu item")) {
      mac.clicks++;
      if (mac.locked || mac.clicks <= mac.ignoredClicks) return cb(null, "", "");
      const fileKey = mac.startsIn || mac.tab;
      const startedAt = new Date().toISOString();
      const running = Object.values(plugins).find((p) => p.fileKey === fileKey);
      if (running) Object.assign(running, { startedAt, busy: false });
      else plugins[mac.startsOn || `new${mac.clicks}`] = { fileKey, startedAt };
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
  return { plugins, mac, received, connect, websocket, home };
}

const argv = process.argv;
const platform = process.platform;
let cleanup = async () => {};
afterEach(async () => {
  await cleanup();
  cleanup = async () => {};
  process.argv = argv;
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
    expect(t.mac.opened).toEqual(["figma://files/recents-and-sharing", `figma://file/${CHEQO}`]);
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(t.home, ".claude-talk-to-figma/files.json"), "utf8")))).toEqual(["pcgm5u5y", "new1"]);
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
    expect(t.plugins.new1).toMatchObject({ fileKey: CHEQO });
  });

  it("does not open the plugin again over one that is busy and may be this file", async () => {
    const t = await setup();
    t.plugins.unknown1 = { fileKey: CHEQO, busy: true };
    expect((await t.connect(CHEQO)).text).toMatch(/unknown1 is busy and may be this file/);
    expect(t.mac.clicks).toBe(0);
  });

  it("does not click when Figma stays on another file, even with the same name", async () => {
    const t = await setup();
    t.plugins.pcgm5u5y = { fileKey: LANDING, busy: true };
    fs.mkdirSync(path.join(t.home, ".claude-talk-to-figma"), { recursive: true });
    fs.writeFileSync(path.join(t.home, ".claude-talk-to-figma/files.json"), JSON.stringify({ pcgm5u5y: { fileKey: LANDING } }));
    t.mac.stuck = true;
    expect((await t.connect(CHEQO)).text).toMatch(/did not bring that file to the front/);
    expect(t.mac.clicks).toBe(0);
  });

  it("does not run a command again in the file the session joined while the plugin was opening", async () => {
    const t = await setup();
    t.plugins.zj6iaqhj = { fileKey: CHEQO };
    t.plugins.pcgm5u5y = { fileKey: LANDING };
    await t.connect(CHEQO);
    delete t.plugins.zj6iaqhj;
    t.mac.startsOn = "zj6iaqhj";
    t.mac.onOpen = async () => { await t.websocket.joinChannel("pcgm5u5y"); };
    await expect(t.websocket.sendCommandToFigma("rename_node", { nodeId: "1:1" })).rejects.toThrow(/rename_node was not run: this session moved/);
    expect(t.received.filter((m) => m.command === "rename_node").map((m) => m.channel)).toEqual(["zj6iaqhj"]);
    expect(t.websocket.getCurrentChannel()).toBe("pcgm5u5y");
  });

  it.each([["idle", false], ["busy", true]])("does not join, nor click again, when the click restarted the %s plugin of another file", async (_, busy) => {
    const t = await setup();
    fs.mkdirSync(path.join(t.home, ".claude-talk-to-figma"), { recursive: true });
    fs.writeFileSync(path.join(t.home, ".claude-talk-to-figma/files.json"), JSON.stringify({ pcgm5u5y: { fileKey: LANDING } }));
    t.plugins.pcgm5u5y = { fileKey: LANDING, startedAt: "2026-01-01T00:00:00.000Z", busy };
    t.mac.startsIn = LANDING;
    const result = await t.connect(CHEQO);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/started in file 4uajtCixQ6Vj4apyhkvb4p \(channel pcgm5u5y\) instead/);
    expect(t.mac.clicks).toBe(1);
    expect(t.websocket.getCurrentChannel()).toBeNull();
  });

  it("does not take a plugin that was only busy before the click for one it restarted", async () => {
    const t = await setup();
    fs.mkdirSync(path.join(t.home, ".claude-talk-to-figma"), { recursive: true });
    fs.writeFileSync(path.join(t.home, ".claude-talk-to-figma/files.json"), JSON.stringify({ pcgm5u5y: { fileKey: LANDING } }));
    t.plugins.pcgm5u5y = { fileKey: LANDING, startedAt: "2026-01-01T00:00:00.000Z", busy: true };
    t.mac.onOpen = async () => { t.plugins.pcgm5u5y.busy = false; };
    t.mac.ignoredClicks = 1; // the file is still loading
    expect(JSON.parse((await t.connect(CHEQO)).text)).toMatchObject({ connected: true, fileKey: CHEQO });
    expect(t.mac.clicks).toBe(2);
  });

  it("takes over a launch lock left by a dead process, and waits for a live one", async () => {
    const t = await setup();
    const lock = path.join(t.home, ".claude-talk-to-figma/launch.lock");
    const { withLaunchLock } = require("../../src/talk_to_figma_mcp/utils/plugin-autolaunch");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "99999999");
    expect(await withLaunchLock(async () => fs.readFileSync(lock, "utf8"))).toBe(String(process.pid));
    expect(fs.readdirSync(path.dirname(lock))).toEqual([]);
    fs.writeFileSync(lock, String(process.pid));
    await expect(withLaunchLock(async () => "ran", 20)).rejects.toThrow(/another session/);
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
