import { createHarness } from "../helpers/plugin-harness";

function bigTree() {
  const h = createHarness();
  const root = h.mk("1:0", "FRAME");
  for (let i = 0; i < 100; i++) {
    const group = h.mk(`2:${i}`, "FRAME");
    root.appendChild(group);
    for (let j = 0; j < 100; j++) group.appendChild(h.mk(`3:${i * 100 + j}`, "RECTANGLE"));
  }
  return h;
}

async function collect(h: ReturnType<typeof createHarness>, params: Record<string, unknown>) {
  const ids: string[] = [];
  let cursor: string | null = null;
  let calls = 0;
  do {
    const page: any = await h.run("find_nodes", { ...params, cursor });
    ids.push(...page.nodes.map((n: any) => n.id));
    cursor = page.nextCursor;
    calls++;
  } while (cursor);
  return { ids, calls };
}

describe("plugin: find_nodes", () => {
  it("visits a 10,000 node tree once across pages, in order", async () => {
    const h = bigTree();
    const { ids, calls } = await collect(h, { rootId: "1:0", limit: 1000 });
    expect(ids).toHaveLength(10101);
    expect(new Set(ids).size).toBe(10101);
    expect(ids.slice(0, 3)).toEqual(["1:0", "2:0", "3:0"]);
    expect(calls).toBeGreaterThan(10);
  });

  it("filters by type and name", async () => {
    const h = createHarness();
    const root = h.mk("1:0", "FRAME");
    root.appendChild(h.mk("1:1", "TEXT", { name: "Title" }));
    root.appendChild(h.mk("1:2", "TEXT", { name: "Body" }));
    const { ids } = await collect(h, { rootId: "1:0", types: ["TEXT"], nameContains: "tit" });
    expect(ids).toEqual(["1:1"]);
  });

  it("returns only nodes with raw values", async () => {
    const h = createHarness();
    const root = h.mk("1:0", "FRAME", { layoutMode: "HORIZONTAL", itemSpacing: 8, boundVariables: { itemSpacing: { id: "V" } } });
    const solid = { type: "SOLID", color: { r: 0, g: 0, b: 0 } };
    root.appendChild(h.mk("1:1", "RECTANGLE", { fills: [solid] }));
    root.appendChild(h.mk("1:2", "RECTANGLE", { fills: [{ ...solid, boundVariables: { color: { id: "V" } } }] }));
    root.appendChild(h.mk("1:3", "RECTANGLE", { fills: [solid], fillStyleId: "S:1" }));
    const page = await h.run("find_nodes", { rootId: "1:0", rawValues: true });
    expect(page.nodes).toEqual([expect.objectContaining({ id: "1:1", raw: ["fills"] })]);
  });

  it("detects a cursor from a changed tree and restores the Figma flag", async () => {
    const h = createHarness();
    const root = h.mk("1:0", "FRAME");
    ["1:1", "1:2", "1:3"].forEach((id) => root.appendChild(h.mk(id, "RECTANGLE")));
    h.figma.skipInvisibleInstanceChildren = false;
    const first = await h.run("find_nodes", { rootId: "1:0", limit: 2 });
    h.registry.get("1:1")!.remove();
    await expect(h.run("find_nodes", { rootId: "1:0", cursor: first.nextCursor })).rejects.toThrow(/CURSOR_STALE/);
    expect(h.figma.skipInvisibleInstanceChildren).toBe(false);
  });

  it("rejects unknown fields", async () => {
    const h = createHarness();
    h.mk("1:0", "FRAME");
    await expect(h.run("find_nodes", { rootId: "1:0", fields: ["exportAsync"] })).rejects.toThrow(/Unknown field/);
  });
});

describe("plugin: find_nodes review fixes", () => {
  it("reports raw values inside mixed text", async () => {
    const h = createHarness();
    const root = h.mk("1:0", "FRAME");
    const solid = { type: "SOLID", color: { r: 0, g: 0, b: 0 } };
    const mixed = Symbol("mixed");
    root.appendChild(h.mk("1:1", "TEXT", {
      fills: mixed, textStyleId: mixed, fontSize: mixed,
      getStyledTextSegments: () => [{ fills: [solid], textStyleId: "" }, { fills: [], textStyleId: "S:1" }],
    }));
    const page = await h.run("find_nodes", { rootId: "1:0", rawValues: true });
    expect(page.nodes[0].raw).toEqual(["fills", "textStyle"]);
  });

  it("walks hidden instance layers only when asked and restores the flag", async () => {
    const h = createHarness();
    const root = h.mk("1:0", "FRAME");
    const seen: boolean[] = [];
    Object.defineProperty(root, "children", { get: () => { seen.push(h.figma.skipInvisibleInstanceChildren); return []; } });
    h.figma.skipInvisibleInstanceChildren = false;
    await h.run("find_nodes", { rootId: "1:0" });
    await h.run("find_nodes", { rootId: "1:0", includeHidden: true });
    expect(seen).toEqual([true, false]);
    expect(h.figma.skipInvisibleInstanceChildren).toBe(false);
  });

  it("yields every 500 nodes and stops after 20,000", async () => {
    const spy = jest.spyOn(global, "setTimeout");
    const h = createHarness();
    const root = h.mk("1:0", "FRAME");
    for (let i = 0; i < 20005; i++) root.appendChild(h.mk(`4:${i}`, "RECTANGLE"));
    const page = await h.run("find_nodes", { rootId: "1:0", types: ["TEXT"] });
    expect(page.scanned).toBe(20000);
    expect(page.nextCursor).not.toBeNull();
    expect(spy.mock.calls.filter((call) => call[1] === 0).length).toBeGreaterThanOrEqual(39);
    spy.mockRestore();
  });

  it("cuts a page by size", async () => {
    const h = createHarness();
    const root = h.mk("1:0", "FRAME");
    for (let i = 0; i < 100; i++) root.appendChild(h.mk(`5:${i}`, "RECTANGLE", { name: "n".repeat(2000) }));
    const page = await h.run("find_nodes", { rootId: "1:0", limit: 1000 });
    expect(JSON.stringify(page).length).toBeLessThan(52 * 1024);
    expect(page.nextCursor).not.toBeNull();
  });
});
