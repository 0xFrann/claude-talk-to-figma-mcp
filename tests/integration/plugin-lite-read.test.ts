import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHarness } from "../helpers/plugin-harness";
import { registerDocumentTools } from "../../src/talk_to_figma_mcp/tools/document-tools";

jest.mock("../../src/talk_to_figma_mcp/utils/websocket", () => ({
  sendCommandToFigma: jest.fn().mockResolvedValue({}),
  joinChannel: jest.fn(),
}));

const click = (destinationId: string) => ({
  trigger: { type: "ON_CLICK" },
  actions: [{ type: "NODE", destinationId, navigation: "NAVIGATE", transition: null, preserveScrollPosition: false }],
});

function bigFrame(h: ReturnType<typeof createHarness>, id = "5:1", n = 800) {
  const root = h.mk(id, "FRAME", { x: 0, y: 0, width: 100, height: 100 });
  for (let i = 0; i < n; i++) {
    const c = h.mk(`${id}-c${i}`, "FRAME", { x: i, y: 0, width: 10, height: 10 });
    root.appendChild(c);
    c.appendChild(h.mk(`${id}-g${i}`, "RECTANGLE", {}));
  }
  return root;
}

describe("plugin: lite read keeps prototype links", () => {
  it("returns reactions as interactions with the same trigger and actions", async () => {
    const h = createHarness();
    const root = bigFrame(h);
    h.registry.get("5:1-c3")!.reactions = [click("9:9")];
    const doc = await h.run("get_node_info", { nodeId: "5:1", depth: 1 });
    expect(doc.serializedBy).toBe("lite");
    expect(doc.children[3].interactions).toEqual([click("9:9")]);
    expect(doc.children[4].interactions).toBeUndefined();
    expect(doc.interactionsSource).toBe("reactions");
  });

  it("turns a legacy single action into actions", async () => {
    const h = createHarness();
    bigFrame(h);
    const legacy = { trigger: { type: "ON_CLICK" }, action: click("9:9").actions[0] };
    h.registry.get("5:1-c1")!.reactions = [legacy];
    const doc = await h.run("get_node_info", { nodeId: "5:1", depth: 1 });
    expect(doc.children[1].interactions).toEqual([click("9:9")]);
  });

  it("reads the links of the root itself", async () => {
    const h = createHarness();
    const root = bigFrame(h);
    root.reactions = [click("9:8")];
    const doc = await h.run("get_node_info", { nodeId: "5:1", depth: 0 });
    expect(doc.interactions).toEqual([click("9:8")]);
  });

  it("keeps a VECTOR that has links and reports the ones it skips", async () => {
    const h = createHarness();
    const root = bigFrame(h);
    root.appendChild(h.mk("5:v1", "VECTOR", { reactions: [click("9:7")] }));
    root.appendChild(h.mk("5:v2", "VECTOR", { reactions: [] }));
    root.appendChild(h.mk("5:v3", "VECTOR", {}));
    const doc = await h.run("get_node_info", { nodeId: "5:1", depth: 1 });
    const ids = doc.children.map((c: any) => c.id);
    expect(ids).toContain("5:v1");
    expect(ids).not.toContain("5:v2");
    expect(doc.children.find((c: any) => c.id === "5:v1").interactions).toEqual([click("9:7")]);
    expect(doc.skipped).toEqual({ VECTOR: 2 });
  });

  it("keeps a linked VECTOR beyond depth as a stub with its links", async () => {
    const h = createHarness();
    const root = bigFrame(h);
    const c0 = h.registry.get("5:1-c0")!;
    c0.appendChild(h.mk("5:v1", "VECTOR", { reactions: [click("9:7")] }));
    const doc = await h.run("get_node_info", { nodeId: "5:1", depth: 1 });
    const stub = doc.children[0].children.find((c: any) => c.id === "5:v1");
    expect(stub).toMatchObject({ id: "5:v1", type: "VECTOR", interactions: [click("9:7")] });
    expect(root.children.length).toBe(800);
  });

  it("does not report skipped when nothing was skipped", async () => {
    const h = createHarness();
    bigFrame(h);
    const doc = await h.run("get_node_info", { nodeId: "5:1", depth: 1 });
    expect(doc.skipped).toBeUndefined();
  });

  it("leaves the exportAsync path as it was", async () => {
    const h = createHarness();
    const root = h.mk("1:1", "FRAME", {});
    root.exportAsync = async () => ({ document: { id: "1:1", type: "FRAME", interactions: [click("9:9")] } });
    root.reactions = [click("9:9")];
    const doc = await h.run("get_node_info", { nodeId: "1:1" });
    expect(doc.interactions).toEqual([click("9:9")]);
    expect(doc.interactionsSource).toBeUndefined();
    expect(doc.serializedBy).toBeUndefined();
  });
});

function manualTimers() {
  const pending: Array<() => void> = [];
  // the one of 1 s only matters if the UI does not answer
  const fake: any = (cb: () => void, ms: number) => { if (ms < 1000) pending.push(cb); return pending.length; };
  return { fake, pending };
}

async function settle() {
  // the turn of the UI takes one of these; what waits for it goes on in the next
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe("plugin: skipInvisibleInstanceChildren does not leak between reads", () => {
  it("counts the same descendants whatever the flag was left at", async () => {
    const h = createHarness();
    const root = h.mk("5:1", "FRAME", { x: 0, y: 0, width: 1, height: 1 });
    const all: any[] = [];
    for (let i = 0; i < 1600; i++) all.push(h.mk(`5:${i + 10}`, "RECTANGLE", {}));
    Object.defineProperty(root, "children", {
      get: () => (h.figma.skipInvisibleInstanceChildren ? all.slice(0, 5) : all),
    });
    root.exportAsync = jest.fn(async () => ({ document: { id: "5:1", type: "FRAME" } }));
    h.figma.skipInvisibleInstanceChildren = true;
    const doc = await h.run("get_node_info", { nodeId: "5:1", depth: 0 });
    expect(doc.serializedBy).toBe("lite");
    expect(root.exportAsync).not.toHaveBeenCalled();
    expect(h.figma.skipInvisibleInstanceChildren).toBe(true);
  });

  it("find_nodes gives the flag back while it waits for its turn", async () => {
    const t = manualTimers();
    const h = createHarness({ setTimeout: t.fake });
    const root = h.mk("1:0", "FRAME");
    for (let i = 0; i < 1200; i++) root.appendChild(h.mk(`2:${i}`, "RECTANGLE"));
    h.figma.skipInvisibleInstanceChildren = false;
    const run = h.run("find_nodes", { rootId: "1:0", limit: 1000 });
    await settle();
    expect(t.pending.length).toBe(1);
    expect(h.figma.skipInvisibleInstanceChildren).toBe(false);
    while (t.pending.length) { t.pending.shift()!(); await settle(); }
    await run;
    expect(h.figma.skipInvisibleInstanceChildren).toBe(false);
  });

  it("two overlapping find_nodes leave the flag as they found it", async () => {
    const t = manualTimers();
    const h = createHarness({ setTimeout: t.fake });
    const root = h.mk("1:0", "FRAME");
    for (let i = 0; i < 1200; i++) root.appendChild(h.mk(`2:${i}`, "RECTANGLE"));
    h.figma.skipInvisibleInstanceChildren = false;
    const a = h.run("find_nodes", { rootId: "1:0", limit: 1000 });
    await settle();
    const b = h.run("find_nodes", { rootId: "1:0", limit: 1000 });
    await settle();
    expect(h.figma.skipInvisibleInstanceChildren).toBe(false);
    t.pending.shift()!();
    await settle();
    await a;
    expect(h.figma.skipInvisibleInstanceChildren).toBe(false);
    while (t.pending.length) { t.pending.shift()!(); await settle(); }
    await b;
    expect(h.figma.skipInvisibleInstanceChildren).toBe(false);
  });

  it("a read that runs while find_nodes waits sees the plugin's own value", async () => {
    const t = manualTimers();
    const h = createHarness({ setTimeout: t.fake });
    const root = h.mk("1:0", "FRAME");
    for (let i = 0; i < 1200; i++) root.appendChild(h.mk(`2:${i}`, "RECTANGLE"));
    const other = h.mk("7:1", "FRAME", { x: 0, y: 0, width: 1, height: 1 });
    const seen: boolean[] = [];
    Object.defineProperty(other, "children", { get: () => { seen.push(h.figma.skipInvisibleInstanceChildren); return []; } });
    other.exportAsync = async () => ({ document: { id: "7:1", type: "FRAME" } });
    h.figma.skipInvisibleInstanceChildren = false;
    const run = h.run("find_nodes", { rootId: "1:0", limit: 1000 });
    await settle();
    await h.run("get_node_info", { nodeId: "7:1", depth: 0 });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((v) => v === false)).toBe(true);
    while (t.pending.length) { t.pending.shift()!(); await settle(); }
    await run;
  });
});

describe("plugin: execute-command keeps the reason of a rejection", () => {
  async function failWith(reason: unknown, command = "get_node_info") {
    const h = createHarness();
    h.figma.getNodeByIdAsync = async () => { throw reason; };
    const posts: any[] = [];
    h.figma.ui.postMessage = (m: any) => posts.push(m);
    await h.figma.ui.onmessage({ type: "execute-command", id: "r1", command, params: { nodeId: "1:1" } });
    return posts.filter((m) => m.type === "command-error")[0];
  }

  it("passes the text of a rejected string", async () => {
    expect(await failWith("Node is gone")).toEqual({ type: "command-error", id: "r1", error: "Node is gone" });
  });

  it("still passes an Error message", async () => {
    expect((await failWith(new Error("bad id"))).error).toBe("bad id");
  });

  it("names the command when there is no text", async () => {
    expect((await failWith(undefined)).error).toBe("Command get_node_info failed without a message");
    expect((await failWith(null)).error).toBe("Command get_node_info failed without a message");
    expect((await failWith("")).error).toBe("Command get_node_info failed without a message");
    expect((await failWith(new Error(""))).error).toBe("Command get_node_info failed without a message");
  });

  it("uses the object's own text when it has no message or fields", async () => {
    expect((await failWith({ toString: () => "font not loaded" })).error).toBe("font not loaded");
  });

  it("serialises an object rejection", async () => {
    expect((await failWith({ code: 7 })).error).toBe('{"code":7}');
  });
});

const tools: Record<string, { schema: z.ZodObject<any>; handler: Function }> = {};
beforeAll(() => {
  const server = new McpServer({ name: "t", version: "1" }, { capabilities: { tools: {} } });
  const orig = server.tool.bind(server);
  jest.spyOn(server, "tool").mockImplementation((...args: any[]) => {
    if (args.length === 4) tools[args[0]] = { schema: z.object(args[2]), handler: args[3] };
    return (orig as any)(...args);
  });
  registerDocumentTools(server);
});

async function throughTool(name: string, args: any, pluginAnswer: any) {
  const send = require("../../src/talk_to_figma_mcp/utils/websocket").sendCommandToFigma as jest.Mock;
  send.mockReset();
  send.mockResolvedValue(pluginAnswer);
  const out = await tools[name].handler(tools[name].schema.parse(args), { meta: {} });
  return JSON.parse(out.content[0].text);
}

describe("get_node_info and get_nodes_info keep the prototype links", () => {
  it("shows the links of a big frame to whoever uses the tool", async () => {
    const h = createHarness();
    const root = bigFrame(h);
    h.registry.get("5:1-c3")!.reactions = [click("9:9")];
    root.appendChild(h.mk("5:v1", "VECTOR", { reactions: [click("9:7")] }));
    root.appendChild(h.mk("5:v2", "VECTOR", {}));
    const answer = await h.run("get_node_info", { nodeId: "5:1", depth: 1 });
    const seen = await throughTool("get_node_info", { nodeId: "5:1", depth: 1 }, answer);
    expect(seen.interactionsSource).toBe("reactions");
    expect(seen.skipped).toEqual({ VECTOR: 1 });
    expect(seen.children[3].interactions).toEqual([click("9:9")]);
    expect(seen.children.find((c: any) => c.id === "5:v1").interactions).toEqual([click("9:7")]);
    expect(seen.children.find((c: any) => c.id === "5:v2")).toBeUndefined();
  });

  it("shows the links of a small frame, including a linked VECTOR", async () => {
    const h = createHarness();
    const root = h.mk("1:1", "FRAME", { reactions: [click("9:1")] });
    root.exportAsync = async () => ({
      document: {
        id: "1:1", type: "FRAME", name: "R", interactions: [click("9:1")],
        children: [
          { id: "1:2", type: "FRAME", name: "A", interactions: [click("9:2")] },
          { id: "1:3", type: "VECTOR", name: "V", interactions: [click("9:3")] },
          { id: "1:4", type: "VECTOR", name: "W" },
        ],
      },
    });
    const answer = await h.run("get_node_info", { nodeId: "1:1", depth: 1 });
    const seen = await throughTool("get_node_info", { nodeId: "1:1", depth: 1 }, answer);
    expect(seen.interactions).toEqual([click("9:1")]);
    expect(seen.children.map((c: any) => c.id)).toEqual(["1:2", "1:3"]);
    expect(seen.children[0].interactions).toEqual([click("9:2")]);
    expect(seen.children[1].interactions).toEqual([click("9:3")]);
    expect(seen.skipped).toEqual({ VECTOR: 1 });
  });

  it("keeps the links of the layers left as stubs when the node budget runs out", async () => {
    const h = createHarness();
    const filler = Array.from({ length: 1400 }, (_, i) => ({ id: `f${i}`, type: "RECTANGLE", name: "f" }));
    const frame = (id: string, children: any[]) => {
      const node = h.mk(id, "FRAME", {});
      node.exportAsync = async () => ({ document: { id, type: "FRAME", name: id, children } });
    };
    frame("1:1", filler);
    frame("2:1", [
      ...filler,
      { id: "2:2", type: "FRAME", name: "A", interactions: [click("9:2")] },
      { id: "2:3", type: "VECTOR", name: "V", interactions: [click("9:3")] },
    ]);
    const answer = await h.run("get_nodes_info", { nodeIds: ["1:1", "2:1"] });
    const second = answer[1].document;
    expect(second.truncated).toBe(true);
    expect(second.children.find((c: any) => c.id === "2:2").interactions).toEqual([click("9:2")]);
    expect(second.children.find((c: any) => c.id === "2:3").interactions).toEqual([click("9:3")]);
  });

  it("gives the same stubs beyond depth in both reads", async () => {
    const small = createHarness();
    const sroot = small.mk("1:1", "FRAME", {});
    sroot.exportAsync = async () => ({
      document: {
        id: "1:1", type: "FRAME", name: "R",
        children: [{
          id: "1:2", type: "FRAME", name: "A",
          children: [
            { id: "1:3", type: "RECTANGLE", name: "B", interactions: [click("9:3")] },
            { id: "1:4", type: "VECTOR", name: "V", interactions: [click("9:4")] },
            { id: "1:5", type: "VECTOR", name: "W" },
          ],
        }],
      },
    });
    const sdoc = await small.run("get_node_info", { nodeId: "1:1", depth: 1 });
    const big = createHarness();
    const broot = bigFrame(big, "5:1", 800);
    const a = big.registry.get("5:1-c0")!;
    a.appendChild(big.mk("5:b", "RECTANGLE", { name: "B", reactions: [click("9:3")] }));
    a.appendChild(big.mk("5:v", "VECTOR", { name: "V", reactions: [click("9:4")] }));
    a.appendChild(big.mk("5:w", "VECTOR", { name: "W" }));
    const bdoc = await big.run("get_node_info", { nodeId: "5:1", depth: 1 });
    const shape = (doc: any) => doc.children[0].children
      .filter((c: any) => c.type !== "RECTANGLE" || c.interactions)
      .map((c: any) => ({ type: c.type, interactions: c.interactions }));
    expect(shape(bdoc).filter((c: any) => c.interactions)).toEqual(shape(sdoc).filter((c: any) => c.interactions));
    expect(sdoc.children[0].children.some((c: any) => c.name === "W")).toBe(false);
    expect(bdoc.children[0].children.some((c: any) => c.name === "W")).toBe(false);
    expect(sdoc.skipped).toEqual({ VECTOR: 1 });
    expect(bdoc.skipped).toEqual({ VECTOR: 1 });
    const viaTool = await throughTool("get_node_info", { nodeId: "1:1", depth: 1 }, sdoc);
    expect(viaTool.children[0].children.map((c: any) => c.interactions)).toEqual([[click("9:3")], [click("9:4")]]);
    expect(broot.children.length).toBe(800);
  });

  it("says so when the reactions cannot be read", async () => {
    const h = createHarness();
    bigFrame(h);
    const bad = h.registry.get("5:1-c2")!;
    Object.defineProperty(bad, "reactions", { get: () => { throw new Error("no access to reactions"); } });
    const answer = await h.run("get_node_info", { nodeId: "5:1", depth: 1 });
    expect(answer.children[2].interactionsError).toBe("no access to reactions");
    expect(answer.children[2].interactions).toBeUndefined();
    const seen = await throughTool("get_node_info", { nodeId: "5:1", depth: 1 }, answer);
    expect(seen.children[2].interactionsError).toBe("no access to reactions");
  });

  it("keeps a VECTOR whose reactions cannot be read", async () => {
    const h = createHarness();
    const root = bigFrame(h);
    const vec = h.mk("5:v1", "VECTOR", {});
    Object.defineProperty(vec, "reactions", { get: () => { throw new Error("no access to reactions"); } });
    root.appendChild(vec);
    const answer = await h.run("get_node_info", { nodeId: "5:1", depth: 1 });
    expect(answer.children.find((c: any) => c.id === "5:v1").interactionsError).toBe("no access to reactions");
  });

  it("passes the links through get_nodes_info", async () => {
    const h = createHarness();
    bigFrame(h);
    h.registry.get("5:1-c1")!.reactions = [click("9:9")];
    const answer = await h.run("get_nodes_info", { nodeIds: ["5:1"], depth: 1 });
    const seen = await throughTool("get_nodes_info", { nodeIds: ["5:1"], depth: 1 }, answer);
    expect(seen[0].children[1].interactions).toEqual([click("9:9")]);
    expect(seen[0].interactionsSource).toBe("reactions");
  });
});

describe("find_nodes does not give up the turn without a reason", () => {
  it("two short searches started together leave the flag as it was", async () => {
    const h = createHarness();
    const root = h.mk("1:0", "FRAME");
    for (let i = 0; i < 5; i++) root.appendChild(h.mk(`2:${i}`, "RECTANGLE"));
    h.figma.skipInvisibleInstanceChildren = false;
    const [a, b] = await Promise.all([
      h.run("find_nodes", { rootId: "1:0" }),
      h.run("find_nodes", { rootId: "1:0" }),
    ]);
    expect(a.nodes).toHaveLength(6);
    expect(b.nodes).toHaveLength(6);
    expect(h.figma.skipInvisibleInstanceChildren).toBe(false);
  });

  it("three searches with different hidden settings leave the flag as it was", async () => {
    const h = createHarness();
    const root = h.mk("1:0", "FRAME");
    for (let i = 0; i < 5; i++) root.appendChild(h.mk(`2:${i}`, "RECTANGLE"));
    h.figma.skipInvisibleInstanceChildren = false;
    await Promise.all([
      h.run("find_nodes", { rootId: "1:0" }),
      h.run("find_nodes", { rootId: "1:0", includeHidden: true }),
      h.run("find_nodes", { rootId: "1:0" }),
    ]);
    expect(h.figma.skipInvisibleInstanceChildren).toBe(false);
  });
});
