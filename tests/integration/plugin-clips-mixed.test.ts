import { createHarness } from "../helpers/plugin-harness";

describe("plugin: clipsContent", () => {
  it("create_frame sets and returns clipsContent", async () => {
    const h = createHarness();
    h.figma.createFrame = () => h.mk("9:1", "FRAME", { x: 0, y: 0, width: 1, height: 1, clipsContent: true, strokeWeight: 1, fills: [], strokes: [], resize() {} });
    const r = await h.run("create_frame", { x: 0, y: 0, width: 10, height: 10, parentId: "0:1", clipsContent: false });
    expect(r.clipsContent).toBe(false);
    expect(h.registry.get("9:1")!.clipsContent).toBe(false);
  });

  it("set_auto_layout and set_node_properties set clipsContent; unsupported types throw", async () => {
    const h = createHarness();
    const f = h.mk("1:1", "FRAME", { layoutMode: "VERTICAL", clipsContent: true });
    const r1 = await h.run("set_auto_layout", { nodeId: "1:1", clipsContent: false });
    expect(f.clipsContent).toBe(false);
    expect(r1.clipsContent).toBe(false);
    const r2 = await h.run("set_node_properties", { nodeId: "1:1", clipsContent: true });
    expect(f.clipsContent).toBe(true);
    expect(r2.clipsContent).toBe(true);
    h.mk("1:2", "RECTANGLE", { visible: true, locked: false });
    await expect(h.run("set_node_properties", { nodeId: "1:2", clipsContent: true })).rejects.toThrow(/clipsContent/);
  });

  it("get_node_info returns clipsContent", async () => {
    const h = createHarness();
    const f = h.mk("1:1", "FRAME", { clipsContent: false });
    f.exportAsync = async () => ({ document: { id: "1:1", type: "FRAME" } });
    const doc = await h.run("get_node_info", { nodeId: "1:1" });
    expect(doc.clipsContent).toBe(false);
  });
});

describe("plugin: figma.mixed is returned as \"mixed\"", () => {
  it("set_stroke_style returns mixed strokeWeight instead of a symbol", async () => {
    const h = createHarness();
    const mixed = Symbol("mixed");
    h.figma.mixed = mixed;
    h.mk("1:1", "RECTANGLE", { strokes: [], strokeWeight: mixed, strokeRightWeight: 1 });
    const r = await h.run("set_stroke_style", { nodeId: "1:1", strokeRightWeight: 2 });
    expect(r.strokeWeight).toBe("mixed");
    expect(r.strokeRightWeight).toBe(2);
    expect(() => JSON.stringify(r)).not.toThrow();
    expect(JSON.stringify(r)).toContain('"mixed"');
  });

  it("set_corner_radius and get_node_info report mixed cornerRadius / strokeWeight", async () => {
    const h = createHarness();
    const mixed = Symbol("mixed");
    h.figma.mixed = mixed;
    const n = h.mk("1:1", "RECTANGLE", { cornerRadius: mixed, topLeftRadius: 4, strokeWeight: mixed, strokes: [] });
    n.exportAsync = async () => ({ document: { id: "1:1", type: "RECTANGLE" } });
    const doc = await h.run("get_node_info", { nodeId: "1:1" });
    expect(doc.cornerRadius).toBe("mixed");
    expect(doc.strokeInfo.strokeWeight).toBe("mixed");
    const r = await h.run("set_stroke_color", { nodeId: "1:1", color: { r: 0, g: 0, b: 0 } });
    expect(r.strokeWeight).toBe("mixed");
  });

  it("text fontSize mixed reads as \"mixed\"", async () => {
    const h = createHarness();
    const mixed = Symbol("mixed");
    h.figma.mixed = mixed;
    const t = h.mk("1:1", "TEXT", { fontSize: mixed, fontName: { family: "Inter", style: "Regular" } });
    t.exportAsync = async () => ({ document: { id: "1:1", type: "TEXT" } });
    h.figma.loadFontAsync = async () => {};
    const doc = await h.run("get_node_info", { nodeId: "1:1" });
    expect(doc.fontSize).toBe("mixed");
  });
});
