import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHarness, MockNode } from "../helpers/plugin-harness";
import { registerDocumentTools } from "../../src/talk_to_figma_mcp/tools/document-tools";

jest.mock("../../src/talk_to_figma_mcp/utils/websocket", () => ({
  sendCommandToFigma: jest.fn().mockResolvedValue({}),
  joinChannel: jest.fn(),
}));

type Harness = ReturnType<typeof createHarness>;
const box = (name: string, x = 0) => ({ name, x, y: 5, width: 100.126, height: 50 });

function smallFile(options: Parameters<typeof createHarness>[0] = {}) {
  const h = createHarness(options);
  const section = h.mk("1:1", "SECTION", box("Checkout"));
  const nested = h.mk("1:2", "SECTION", box("Errors"));
  const screen = h.mk("1:3", "FRAME", box("Pay", 10));
  screen.appendChild(h.mk("1:4", "TEXT", { name: "Inside a frame" }));
  h.pageA.appendChild(section);
  section.appendChild(nested);
  nested.appendChild(screen);
  h.pageA.appendChild(h.mk("1:5", "RECTANGLE", box("Loose")));
  h.pageB.appendChild(h.mk("2:1", "SECTION", box("Home")));
  return h;
}

function fill(h: Harness, parent: MockNode, prefix: string, count: number) {
  for (let i = 0; i < count; i++) parent.appendChild(h.mk(`${prefix}:${i}`, "FRAME", box(`Screen ${prefix} ${i}`, i)));
}

const ids = (result: any) => result.rows.map((row: any[]) => row[0]);

async function readAll(h: Harness, params: Record<string, unknown>) {
  const all: string[] = [];
  let cursor: string | null = null;
  let calls = 0;
  do {
    const part: any = await h.run("get_outline", { ...params, cursor });
    all.push(...ids(part));
    cursor = part.nextCursor;
    calls++;
  } while (cursor && calls < 100);
  return { all, calls };
}

describe("plugin: get_outline", () => {
  it("lists pages, nested sections and what sits directly in them, loading each page", async () => {
    const h = smallFile();
    const r: any = await h.run("get_outline", {});
    expect(r.columns).toEqual(["id", "name", "type", "parent", "x", "y", "width", "height", "children"]);
    expect(r.rows).toEqual([
      ["0:1", "Current", "PAGE", "0:0", null, null, null, null, 2],
      ["1:1", "Checkout", "SECTION", "0:1", 0, 5, 100.13, 50, 1],
      ["1:2", "Errors", "SECTION", "1:1", 0, 5, 100.13, 50, 1],
      ["1:3", "Pay", "FRAME", "1:2", 10, 5, 100.13, 50, 1],
      ["1:5", "Loose", "RECTANGLE", "0:1", 0, 5, 100.13, 50, 0],
      ["0:2", "Other", "PAGE", "0:0", null, null, null, null, 1],
      ["2:1", "Home", "SECTION", "0:2", 0, 5, 100.13, 50, 0],
    ]);
    expect(r).toMatchObject({ complete: true, nextCursor: null });
    expect(r.missing).toBeUndefined();
    expect(Math.abs(Date.now() - Date.parse(r.scannedAt))).toBeLessThan(5000);
  });

  it("reads Figma again on every call", async () => {
    const h = smallFile();
    await h.run("get_outline", {});
    h.registry.get("1:5")!.name = "Renamed";
    const r: any = await h.run("get_outline", { nameContains: "renamed" });
    expect(ids(r)).toEqual(["1:5"]);
  });

  it("lists the pages without loading them, with unknown children as null", async () => {
    for (const params of [{ types: ["PAGE"] }, { types: ["page"] }, { parentId: "0:0" }]) {
      const h = smallFile();
      const r: any = await h.run("get_outline", params);
      expect(r.rows.map((row: any[]) => [row[0], row[8]])).toEqual([["0:1", 2], ["0:2", null]]);
      expect(h.pageB.loaded).toBe(false);
    }
  });

  it("filters by page, parent, type and name", async () => {
    const h = smallFile();
    const get = async (params: any) => ids(await h.run("get_outline", params));
    expect(await get({ pageId: "0:1", types: ["SECTION"] })).toEqual(["1:1", "1:2"]);
    expect(h.pageB.loaded).toBe(false);
    expect(await get({ parentId: "0:1" })).toEqual(["1:1", "1:5"]);
    expect(await get({ parentId: "1:1" })).toEqual(["1:2"]);
    expect(await get({ types: ["SECTION"], nameContains: "HOME" })).toEqual(["2:1"]);
  });

  it("explains a scope it cannot read", async () => {
    const h = smallFile();
    await expect(h.run("get_outline", { pageId: "9:9" })).rejects.toThrow("Page not found with ID: 9:9");
    await expect(h.run("get_outline", { parentId: "9:9" })).rejects.toThrow("Node not found with ID: 9:9");
    await expect(h.run("get_outline", { parentId: "1:3" })).rejects.toThrow(/is a FRAME.*get_node_children/);
    await expect(h.run("get_outline", { parentId: "1:1", pageId: "0:2" })).rejects.toThrow(/is on page 0:1, not on 0:2/);
    await expect(h.run("get_outline", { cursor: "zzz" })).rejects.toThrow(/Invalid cursor/);
  });

  it("says what is missing from a very large answer and gives all of it with the cursor", async () => {
    const h = createHarness();
    fill(h, h.pageA, "5", 3000);
    fill(h, h.pageB, "6", 1500);
    const r: any = await h.run("get_outline", {});
    expect(JSON.stringify(r.rows).length).toBeLessThanOrEqual(96001);
    expect(r.complete).toBe(false);
    expect(r.missing).toMatchObject({ rowsInPage: 3001 - r.rows.length, page: "0:1", pagesNotRead: 1 });
    expect(r.missing.how).toMatch(/nextCursor/);
    expect(h.pageB.loaded).toBe(false);
    const { all, calls } = await readAll(h, {});
    expect(all).toHaveLength(4502);
    expect(new Set(all).size).toBe(4502);
    expect(calls).toBeLessThan(6);
  });

  it("pages with limit under any filter, without repeating or losing rows", async () => {
    const h = smallFile();
    const whole = ids(await h.run("get_outline", {}));
    for (const limit of [1, 2, 3, 5]) expect((await readAll(h, { limit })).all).toEqual(whole);
    expect((await readAll(h, { limit: 1, types: ["SECTION"] })).all).toEqual(["1:1", "1:2", "2:1"]);
    expect((await readAll(h, { limit: 1, parentId: "0:1" })).all).toEqual(["1:1", "1:5"]);
    expect((await readAll(h, { limit: 1, types: ["PAGE"] })).all).toEqual(["0:1", "0:2"]);
  });

  it("refuses to continue when the file changed before the cursor", async () => {
    const changes: ((h: Harness) => void)[] = [
      (h) => h.registry.get("1:5")!.remove(),
      (h) => h.pageA.insertChild(0, h.mk("7:7", "FRAME", box("New"))),
      (h) => { h.registry.get("1:2")!.remove(); h.pageA.insertChild(0, h.mk("7:7", "FRAME", box("New"))); },
      (h) => { h.figma.root.children = [h.pageB]; },
    ];
    for (const change of changes) {
      const h = smallFile();
      const { nextCursor }: any = await h.run("get_outline", { limit: 4 });
      change(h);
      await expect(h.run("get_outline", { cursor: nextCursor })).rejects.toThrow(/CURSOR_STALE/);
    }
  });

  it("stops between pages when loading takes too long, and continues from there", async () => {
    let now = 1000;
    const FakeDate: any = class extends Date { constructor(v?: number) { super(v ?? now); } static now() { return now; } };
    const h = smallFile({ Date: FakeDate });
    const load = h.pageA.loadAsync;
    h.pageA.loadAsync = async () => { now += 11000; return load(); };
    const r: any = await h.run("get_outline", { nameContains: "home" });
    expect(r).toMatchObject({ rows: [], complete: false, scanMs: 11000, missing: { rowsInPage: 0, page: "0:2", pagesNotRead: 1 } });
    expect(h.pageB.loaded).toBe(false);
    const rest: any = await h.run("get_outline", { nameContains: "home", cursor: r.nextCursor });
    expect(ids(rest)).toEqual(["2:1"]);
    expect(rest.complete).toBe(true);
  });
});

describe("MCP: get_outline", () => {
  function setup() {
    const server = new McpServer({ name: "t", version: "1" }, { capabilities: { tools: {} } });
    const spy = jest.spyOn(server, "tool");
    registerDocumentTools(server);
    const [, description, shape, handler] = spy.mock.calls.find((c: any[]) => c[0] === "get_outline") as any[];
    const send: jest.Mock = require("../../src/talk_to_figma_mcp/utils/websocket").sendCommandToFigma;
    send.mockReset();
    return { description, schema: z.object(shape), handler, send };
  }

  it("says it is for finding and planning, not for approving or checking a write", () => {
    const { description } = setup();
    expect(description).toMatch(/find things and to plan/);
    expect(description).toMatch(/Do not use it to approve or to check something before or after a write/);
  });

  it("accepts filters that arrive as strings and passes the answer through", async () => {
    const { schema, handler, send } = setup();
    const answer = { complete: true, rows: [["1:1", "A", "SECTION", "0:1", 0, 0, 1, 1, 0]], nextCursor: null };
    send.mockResolvedValue(answer);
    const res = await handler(schema.parse({ pageId: "0:1", types: "[\"SECTION\"]", limit: "5" }), {});
    expect(send.mock.calls[0].slice(0, 2)).toEqual(["get_outline", { pageId: "0:1", types: ["SECTION"], limit: 5 }]);
    expect(JSON.parse(res.content[0].text)).toEqual(answer);
    expect(schema.safeParse({ limit: 0 }).success).toBe(false);
  });

  it("returns errors as text", async () => {
    const { handler, send } = setup();
    send.mockRejectedValue(new Error("Page not found with ID: 9:9"));
    expect((await handler({ pageId: "9:9" }, {})).content[0].text).toBe("Error getting outline: Page not found with ID: 9:9");
  });
});
