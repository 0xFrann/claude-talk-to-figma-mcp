import { createHarness } from "../helpers/plugin-harness";

function textNode(h: ReturnType<typeof createHarness>) {
  const fills: any[] = [];
  h.figma.loadFontAsync = async () => {};
  return h.mk("1:1", "TEXT", {
    characters: "hello world",
    textTruncation: "DISABLED",
    maxLines: null,
    getRangeAllFontNames: () => [{ family: "Inter", style: "Regular" }],
    setRangeFills(start: number, end: number, paint: any[]) { fills.push({ start, end, paint }); },
    getRangeFills: (start: number, end: number) => fills.find((f) => f.start === start && f.end === end)?.paint ?? [],
  });
}

describe("plugin: text truncation and range colors", () => {
  it("sets maxLines, implying ENDING, and colors a range", async () => {
    const h = createHarness();
    const node = textNode(h);
    const result = await h.run("set_text_properties", { nodeId: "1:1", maxLines: 1, ranges: [{ start: 0, end: 5, color: { r: 1, g: 0, b: 0 } }] });
    expect(node.textTruncation).toBe("ENDING");
    expect(result.maxLines).toBe(1);
    expect(result.applied["ranges.0.color.r"]).toBe(1);
  });

  it("rejects a range outside the text before writing anything", async () => {
    const h = createHarness();
    const node = textNode(h);
    await expect(h.run("set_text_properties", { nodeId: "1:1", maxLines: 1, ranges: [{ start: 0, end: 50, color: { r: 1, g: 0, b: 0 } }] })).rejects.toThrow(/Invalid range/);
    expect(node.maxLines).toBeNull();
  });
});

describe("plugin: node gaps", () => {
  it("resizes a section without constraints", async () => {
    const h = createHarness();
    h.mk("1:1", "SECTION", {
      width: 100, height: 100,
      resizeWithoutConstraints(this: any, w: number, ht: number) { this.width = w; this.height = ht; },
    });
    const result = await h.run("resize_node", { nodeId: "1:1", width: 600, height: 400 });
    expect(result.applied).toEqual({ width: 600, height: 400 });
  });

  it("returns the key of a component", async () => {
    const h = createHarness();
    h.mk("1:1", "COMPONENT", { key: "abc", exportAsync: async () => ({ document: { id: "1:1", type: "COMPONENT", name: "C" } }) });
    const doc = await h.run("get_node_info", { nodeId: "1:1" });
    expect(doc.component.key).toBe("abc");
  });

  it("merges arcData on an ellipse", async () => {
    const h = createHarness();
    const node = h.mk("1:1", "ELLIPSE", { arcData: { startingAngle: 0, endingAngle: 6.28, innerRadius: 0 } });
    await h.run("set_node_properties", { nodeId: "1:1", arcData: { innerRadius: 0.5 } });
    expect(node.arcData).toEqual({ startingAngle: 0, endingAngle: 6.28, innerRadius: 0.5 });
  });

  it("exposes only instances", async () => {
    const h = createHarness();
    h.mk("1:1", "FRAME");
    h.mk("1:2", "INSTANCE", { isExposedInstance: false });
    await expect(h.run("set_node_properties", { nodeId: "1:1", isExposedInstance: true })).rejects.toThrow(/Only instances/);
    const result = await h.run("set_node_properties", { nodeId: "1:2", isExposedInstance: true });
    expect(result.isExposedInstance).toBe(true);
  });

  it("switches a frame to a grid", async () => {
    const h = createHarness();
    const node = h.mk("1:1", "FRAME", { layoutMode: "NONE" });
    await h.run("set_auto_layout", { nodeId: "1:1", layoutMode: "GRID", gridRowCount: 2, gridColumnCount: 3 });
    expect([node.layoutMode, node.gridRowCount, node.gridColumnCount]).toEqual(["GRID", 2, 3]);
  });
});
