import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHarness } from "../helpers/plugin-harness";
import { registerDocumentTools } from "../../src/talk_to_figma_mcp/tools/document-tools";

jest.mock("../../src/talk_to_figma_mcp/utils/websocket", () => ({
  sendCommandToFigma: jest.fn().mockResolvedValue({}),
  joinChannel: jest.fn(),
}));

function bigTree(h: ReturnType<typeof createHarness>, rootId: string, type: string, n: number) {
  const root = h.mk(rootId, type, { x: 0, y: 0, width: 100, height: 100 });
  for (let i = 0; i < n; i++) {
    const c = h.mk(`${rootId}-c${i}`, "FRAME", { x: i, y: 2, width: 10, height: 10, fills: [], strokes: [] });
    root.appendChild(c);
    const g = h.mk(`${rootId}-g${i}`, "TEXT", { characters: "hi", fontSize: 12, fontName: { family: "Inter", style: "Regular" } });
    c.appendChild(g);
  }
  return root;
}

describe("plugin: depth applied before serializing", () => {
  it("small subtree: exportAsync path, children beyond depth become stubs", async () => {
    const h = createHarness();
    const root = h.mk("1:1", "FRAME", { x: 1, y: 2, width: 5, height: 5 });
    root.exportAsync = jest.fn(async () => ({
      document: {
        id: "1:1", type: "FRAME", name: "R",
        children: [{ id: "1:2", type: "FRAME", name: "A", fills: [1], children: [{ id: "1:3", type: "TEXT", name: "T" }] }],
      },
    }));
    const doc = await h.run("get_node_info", { nodeId: "1:1", depth: 1 });
    expect(root.exportAsync).toHaveBeenCalledTimes(1);
    expect(doc.serializedBy).toBeUndefined();
    expect(doc.localPosition).toEqual({ x: 1, y: 2 });
    expect(doc.children[0].fills).toEqual([1]);
    expect(doc.children[0].children).toEqual([{ id: "1:3", name: "T", type: "TEXT" }]);
    const d0 = await h.run("get_node_info", { nodeId: "1:1", depth: 0 });
    expect(d0.children).toEqual([{ id: "1:2", name: "A", type: "FRAME" }]);
  });

  it("small subtree without depth is unpruned (unchanged)", async () => {
    const h = createHarness();
    const root = h.mk("1:1", "FRAME", {});
    const exported = { document: { id: "1:1", type: "FRAME", children: [{ id: "1:2", type: "FRAME", children: [{ id: "1:3", type: "TEXT" }] }] } };
    root.exportAsync = async () => exported;
    const doc = await h.run("get_node_info", { nodeId: "1:1" });
    expect(doc.children[0].children[0].id).toBe("1:3");
    expect(doc.children[0].children[0].name).toBeUndefined();
  });

  it("subtree above the limit: no exportAsync, lite doc with stubs and flags", async () => {
    const h = createHarness();
    const root = bigTree(h, "5:1", "FRAME", 800); // 1600 descendants
    root.fills = [{ type: "SOLID", color: { r: 1, g: 0, b: 0 }, opacity: 0.5 }];
    root.cornerRadius = h.figma.mixed = Symbol("mixed");
    root.exportAsync = jest.fn();
    const doc = await h.run("get_node_info", { nodeId: "5:1", depth: 1 });
    expect(root.exportAsync).not.toHaveBeenCalled();
    expect(doc.serializedBy).toBe("lite");
    expect(doc.descendantCountExceeds).toBe(1500);
    expect(doc.childCount).toBe(800);
    expect(doc.fills[0]).toMatchObject({ type: "SOLID", color: { r: 1, g: 0, b: 0, a: 0.5 } });
    expect(doc.cornerRadius).toBe("mixed");
    expect(doc.localPosition).toEqual({ x: 0, y: 0 });
    expect(doc.children).toHaveLength(800);
    expect(doc.children[0].type).toBe("FRAME");
    expect(doc.children[0].children).toEqual([{ id: "5:1-g0", name: "TEXT 5:1-g0", type: "TEXT" }]);
    const d0 = await h.run("get_node_info", { nodeId: "5:1", depth: 0 });
    expect(Object.keys(d0.children[0]).sort()).toEqual(["id", "name", "type"]);
  });

  it("lite TEXT serialization", async () => {
    const h = createHarness();
    const root = bigTree(h, "5:1", "FRAME", 800);
    const doc = await h.run("get_node_info", { nodeId: "5:1", depth: 2 });
    const t = doc.children[0].children[0];
    expect(t.characters).toBe("hi");
    expect(t.style).toMatchObject({ fontFamily: "Inter", fontStyle: "Regular", fontSize: 12 });
    expect(root.exportAsync).toBeUndefined();
  });

  it("PAGE nodes always use the lite path (and are loaded)", async () => {
    const h = createHarness();
    const page = h.mk("7:1", "PAGE", { loadAsync: jest.fn(async () => {}) });
    page.appendChild(h.mk("7:2", "FRAME", { x: 3, y: 4, width: 9, height: 9 }));
    const doc = await h.run("get_node_info", { nodeId: "7:1", depth: 0 });
    expect(page.loadAsync).toHaveBeenCalled();
    expect(doc.serializedBy).toBe("lite");
    expect(doc.descendantCountExceeds).toBeUndefined();
    expect(doc.children).toEqual([{ id: "7:2", name: "FRAME 7:2", type: "FRAME" }]);
  });

  it("get_nodes_info passes depth and uses lite for big nodes", async () => {
    const h = createHarness();
    const root = bigTree(h, "5:1", "FRAME", 800);
    root.exportAsync = jest.fn();
    const res = await h.run("get_nodes_info", { nodeIds: ["5:1"], depth: 0 });
    expect(root.exportAsync).not.toHaveBeenCalled();
    expect(res[0].nodeId).toBe("5:1");
    expect(res[0].document.serializedBy).toBe("lite");
  });
});

describe("plugin: response size guard", () => {
  it("throws a clear error above 8 MB instead of returning", async () => {
    const h = createHarness();
    const root = h.mk("1:1", "FRAME", {});
    root.exportAsync = async () => ({ document: { id: "1:1", type: "FRAME", blob: "x".repeat(9 * 1024 * 1024) } });
    await expect(h.run("get_node_info", { nodeId: "1:1" })).rejects.toThrow(/Response too large \(9\.0 MB\) for get_node_info on 1:1\. Use a lower depth, get_node_children/);
    await expect(h.run("get_nodes_info", { nodeIds: ["1:1"] })).rejects.toThrow(/Response too large .* get_nodes_info on 1:1/);
  });
});

describe("plugin: get_node_children", () => {
  it("pages results with total/offset/limit/hasMore and child fields", async () => {
    const h = createHarness();
    const page = h.mk("7:1", "PAGE", { loadAsync: jest.fn(async () => {}) });
    for (let i = 0; i < 5; i++) {
      const c = h.mk(`7:${10 + i}`, "FRAME", { x: 1.23456, y: 2, width: 10.005, height: 4, visible: i !== 1 });
      page.appendChild(c);
      if (i === 0) c.appendChild(h.mk("7:99", "TEXT", {}));
    }
    const r = await h.run("get_node_children", { nodeId: "7:1", offset: 0, limit: 2 });
    expect(page.loadAsync).toHaveBeenCalled();
    expect(r).toMatchObject({ nodeId: "7:1", type: "PAGE", total: 5, offset: 0, limit: 2, hasMore: true });
    expect(r.children[0]).toEqual({ id: "7:10", name: "FRAME 7:10", type: "FRAME", x: 1.23, y: 2, width: 10.01, height: 4, visible: true, childCount: 1 });
    expect(r.children[1].visible).toBe(false);
    expect(r.children[1].childCount).toBeUndefined();
    const last = await h.run("get_node_children", { nodeId: "7:1", offset: 4, limit: 2 });
    expect(last.children).toHaveLength(1);
    expect(last.hasMore).toBe(false);
  });

  it("defaults to the current page, clamps limit, and lists pages for 0:0", async () => {
    const h = createHarness();
    h.pageA.appendChild(h.mk("2:1", "FRAME", {}));
    const r = await h.run("get_node_children", {});
    expect(r.nodeId).toBe("0:1");
    expect(r.limit).toBe(200);
    expect(r.total).toBe(1);
    expect((await h.run("get_node_children", { nodeId: "", limit: 99999 })).limit).toBe(1000);
    h.figma.root.type = "DOCUMENT";
    h.figma.root.id = "0:0";
    const d = await h.run("get_node_children", { nodeId: "0:0" });
    expect(d.children.map((c: any) => c.id)).toEqual(["0:1", "0:2"]);
  });

  it("errors for unknown nodes", async () => {
    const h = createHarness();
    await expect(h.run("get_node_children", { nodeId: "nope" })).rejects.toThrow(/Node not found/);
  });
});

describe("plugin: scan_text_nodes maxResults", () => {
  function texts(h: ReturnType<typeof createHarness>, n: number) {
    const root = h.mk("3:1", "FRAME", {});
    for (let i = 0; i < n; i++) {
      root.appendChild(h.mk(`3:${10 + i}`, "TEXT", { characters: `t${i}`, fontSize: 10, fontName: { family: "Inter", style: "Regular" }, fills: [] }));
    }
    return root;
  }

  it("chunked: truncates at maxResults", async () => {
    const h = createHarness();
    texts(h, 6);
    const r = await h.run("scan_text_nodes", { nodeId: "3:1", maxResults: 3, useChunking: true, chunkSize: 2 });
    expect(r.truncated).toBe(true);
    expect(r.count).toBe(3);
    expect(r.textNodes).toHaveLength(3);
  });

  it("non-chunked: truncates at maxResults; not truncated below it", async () => {
    const h = createHarness();
    texts(h, 4);
    const r = await h.run("scan_text_nodes", { nodeId: "3:1", maxResults: 2, useChunking: false });
    expect(r.truncated).toBe(true);
    expect(r.textNodes).toHaveLength(2);
    const all = await h.run("scan_text_nodes", { nodeId: "3:1", useChunking: false });
    expect(all.truncated).toBe(false);
    expect(all.count).toBe(4);
  });
});

describe("MCP: depth reaches the plugin", () => {
  function makeServer() {
    const server = new McpServer({ name: "t", version: "1" }, { capabilities: { tools: {} } });
    const handlers: Record<string, Function> = {};
    const schemas: Record<string, z.ZodObject<any>> = {};
    const orig = server.tool.bind(server);
    jest.spyOn(server, "tool").mockImplementation((...args: any[]) => {
      if (args.length === 4) {
        handlers[args[0]] = args[3];
        schemas[args[0]] = z.object(args[2]);
      }
      return (orig as any)(...args);
    });
    registerDocumentTools(server);
    const mockSend: jest.Mock = require("../../src/talk_to_figma_mcp/utils/websocket").sendCommandToFigma;
    mockSend.mockReset();
    const call = (name: string, args: any) => handlers[name](schemas[name].parse(args), { meta: {} });
    return { call, mockSend };
  }

  it("get_node_info / get_nodes_info send depth (default 1)", async () => {
    const { call, mockSend } = makeServer();
    mockSend.mockResolvedValue({ id: "1:1", name: "n", type: "FRAME", serializedBy: "lite", descendantCountExceeds: 1500, childCount: 3, visible: false });
    const res = await call("get_node_info", { nodeId: "1:1" });
    expect(mockSend).toHaveBeenCalledWith("get_node_info", { nodeId: "1:1", depth: 1 });
    expect(JSON.parse(res.content[0].text)).toMatchObject({ serializedBy: "lite", descendantCountExceeds: 1500, childCount: 3, visible: false });
    await call("get_node_info", { nodeId: "1:1", depth: 0 });
    expect(mockSend).toHaveBeenLastCalledWith("get_node_info", { nodeId: "1:1", depth: 0 });
    mockSend.mockResolvedValue([{ nodeId: "1:1", document: { id: "1:1", name: "n", type: "FRAME" } }]);
    await call("get_nodes_info", { nodeIds: ["1:1"], depth: 2 });
    expect(mockSend).toHaveBeenLastCalledWith("get_nodes_info", { nodeIds: ["1:1"], depth: 2 });
  });

  it("get_node_children and scan_text_nodes maxResults are forwarded", async () => {
    const { call, mockSend } = makeServer();
    mockSend.mockResolvedValue({ total: 0, children: [] });
    await call("get_node_children", { nodeId: "1:1", offset: 5, limit: 10 });
    expect(mockSend).toHaveBeenLastCalledWith("get_node_children", { nodeId: "1:1", offset: 5, limit: 10 });
    await call("scan_text_nodes", { nodeId: "1:1", maxResults: 7 });
    expect(mockSend).toHaveBeenLastCalledWith("scan_text_nodes", expect.objectContaining({ nodeId: "1:1", maxResults: 7 }));
  });
});
