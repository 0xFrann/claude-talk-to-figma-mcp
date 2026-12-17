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
    const page: any = h.mk("7:1", "PAGE", { loadAsync: jest.fn(async () => { page.loaded = true; }) });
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

function chain(h: ReturnType<typeof createHarness>, prefix: string, len: number) {
  const root = h.mk(`${prefix}:0`, "FRAME", { x: 0, y: 0, width: 1, height: 1 });
  let cur = root;
  for (let i = 1; i <= len; i++) {
    const c = h.mk(`${prefix}:${i}`, "FRAME", { x: 0, y: 0, width: 1, height: 1 });
    cur.appendChild(c);
    cur = c;
  }
  return root;
}

function countNodes(doc: any): number {
  return 1 + (doc.children || []).reduce((n: number, c: any) => n + (c.fills !== undefined || c.localPosition ? countNodes(c) : 0), 0);
}

describe("plugin: node budget enforced during the walk", () => {
  it("lite path with depth 50 stops at the budget with stubs and truncated flag", async () => {
    const h = createHarness();
    // 100 branches x 30 deep = 3000 nodes > budget 2000 and > limit 1500
    const root = h.mk("9:0", "FRAME", { x: 0, y: 0, width: 1, height: 1 });
    for (let b = 0; b < 100; b++) {
      let cur: any = root;
      for (let d = 0; d < 30; d++) {
        const c = h.mk(`9:${b}-${d}`, "FRAME", { x: 0, y: 0, width: 1, height: 1 });
        cur.appendChild(c);
        cur = c;
      }
    }
    const doc = await h.run("get_node_info", { nodeId: "9:0", depth: 50 });
    expect(doc.serializedBy).toBe("lite");
    expect(doc.truncated).toBe(true);
    expect(doc.truncatedReason).toMatch(/node budget 2000 reached; use get_node_children/);
    let full = 0, stubs = 0;
    const walk = (d: any) => {
      if (d.localPosition) full++; else stubs++;
      (d.children || []).forEach(walk);
    };
    walk(doc);
    expect(full).toBe(2000);
    expect(stubs).toBeGreaterThan(0);
  });

  it("export path prunes with the budget too (never keeps more than the budget)", async () => {
    const h = createHarness();
    const root = h.mk("1:1", "FRAME", {});
    for (let i = 0; i < 1200; i++) root.appendChild(h.mk(`k${i}`, "FRAME", {}));
    // exported doc has 1 + 1200 + 1200 = 2401 nodes (> budget 2000, descendants of the mock < limit 1500)
    const kids = Array.from({ length: 1200 }, (_, i) => ({ id: `k${i}`, type: "FRAME", name: "k", children: [{ id: `g${i}`, type: "TEXT", name: "g", fills: [] }], fills: [] }));
    root.exportAsync = async () => ({ document: { id: "1:1", type: "FRAME", children: kids, fills: [] } });
    const doc = await h.run("get_node_info", { nodeId: "1:1", depth: 50 });
    expect(doc.serializedBy).toBeUndefined();
    expect(doc.truncated).toBe(true);
    expect(doc.truncatedReason).toMatch(/node budget 2000/);
    const kept = (d: any): number => 1 + (d.children || []).reduce((n: number, c: any) => n + (c.fills !== undefined ? kept(c) : 0), 0);
    expect(kept(doc)).toBe(2000);
  });

  it("budget is shared across get_nodes_info (export path)", async () => {
    const h = createHarness();
    const mk = (id: string) => {
      const n = h.mk(`${id}:0`, "FRAME", {});
      n.exportAsync = async () => ({ document: { id: `${id}:0`, type: "FRAME", fills: [], children: Array.from({ length: 1200 }, (_, i) => ({ id: `${id}${i}`, type: "FRAME", name: "x", fills: [] })) } });
    };
    mk("a"); mk("b");
    const res = await h.run("get_nodes_info", { nodeIds: ["a:0", "b:0"], depth: 5 });
    const full = res.reduce((n: number, r: any) => n + 1 + r.document.children.filter((c: any) => c.fills !== undefined).length, 0);
    expect(full).toBe(2000); // 2 roots + 1998 children across both
    expect(res.some((r: any) => r.document.truncated)).toBe(true);
  });

  it("budget is shared across lite reads in one get_nodes_info", async () => {
    const h = createHarness();
    const mkBig = (p: string) => {
      const r = h.mk(`${p}:0`, "FRAME", { x: 0, y: 0, width: 1, height: 1 });
      for (let i = 0; i < 1600; i++) r.appendChild(h.mk(`${p}:${i + 1}`, "FRAME", { x: 0, y: 0, width: 1, height: 1 }));
      return r;
    };
    mkBig("p"); mkBig("q");
    const res = await h.run("get_nodes_info", { nodeIds: ["p:0", "q:0"], depth: 3 });
    const full = res.reduce((n: number, r: any) => n + 1 + r.document.children.filter((c: any) => c.localPosition).length, 0);
    expect(full).toBe(2000);
    expect(res.every((r: any) => r.document.truncated || r.document.children.every((c: any) => c.localPosition))).toBe(true);
    expect(res.some((r: any) => r.document.truncated)).toBe(true);
  });

  it("descendant counter stops at the cap on a huge tree", async () => {
    const h = createHarness();
    const root = h.mk("8:0", "FRAME", {});
    let touched = 0;
    const kids: any[] = [];
    for (let i = 0; i < 5000; i++) kids.push(h.mk(`8:${i + 1}`, "FRAME", {}));
    kids.forEach((k) => {
      Object.defineProperty(k, "children", { get() { touched++; return []; }, configurable: true });
      root.appendChild(k);
    });
    root.exportAsync = jest.fn();
    await h.run("get_node_info", { nodeId: "8:0", depth: 0 });
    expect(root.exportAsync).not.toHaveBeenCalled();
    expect(touched).toBeLessThan(1600 + 5000 * 0 + 1); // never walks beyond ~limit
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
    const page: any = h.mk("7:1", "PAGE", { loadAsync: jest.fn(async () => { page.loaded = true; }) });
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

describe("plugin: scan_text_nodes highlight is opt-in", () => {
  it("does not touch fills or wait by default", async () => {
    const timers: number[] = [];
    const recordingSetTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      timers.push(ms ?? 0);
      return setTimeout(fn, ms, ...args);
    }) as typeof setTimeout;
    const h = createHarness({ setTimeout: recordingSetTimeout });
    const root = h.mk("3:1", "FRAME", {});
    const writes: any[] = [];
    for (let i = 0; i < 5; i++) {
      const t = h.mk(`3:${10 + i}`, "TEXT", { characters: "x", fontSize: 10, fontName: { family: "Inter", style: "Regular" } });
      let fills: any[] = [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }];
      Object.defineProperty(t, "fills", { get: () => fills, set: (v) => { writes.push(v); fills = v; } });
      root.appendChild(t);
    }
    await h.run("scan_text_nodes", { nodeId: "3:1", useChunking: true, chunkSize: 2 });
    await h.run("scan_text_nodes", { nodeId: "3:1", useChunking: false });
    expect(writes).toHaveLength(0);
    expect(timers).toEqual([]);
  });

  it("highlight:true changes fills and restores them", async () => {
    const h = createHarness();
    const root = h.mk("3:1", "FRAME", {});
    const t = h.mk("3:2", "TEXT", { characters: "x", fontSize: 10, fontName: { family: "Inter", style: "Regular" } });
    const orig = [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }];
    let fills: any[] = orig;
    const writes: any[] = [];
    Object.defineProperty(t, "fills", { get: () => fills, set: (v) => { writes.push(v); fills = v; } });
    root.appendChild(t);
    await h.run("scan_text_nodes", { nodeId: "3:1", useChunking: false, highlight: true });
    expect(writes).toHaveLength(2);
    expect(fills).toEqual(orig);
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
    expect(mockSend).toHaveBeenLastCalledWith("scan_text_nodes", expect.objectContaining({ nodeId: "1:1", maxResults: 7, highlight: false }));
    await call("scan_text_nodes", { nodeId: "1:1", highlight: true });
    expect(mockSend).toHaveBeenLastCalledWith("scan_text_nodes", expect.objectContaining({ highlight: true }));
  });
});
