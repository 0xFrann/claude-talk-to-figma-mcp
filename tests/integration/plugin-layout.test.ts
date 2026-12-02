import { createHarness, MockNode } from "../helpers/plugin-harness";

describe("plugin: auto layout sizing", () => {
  it("set_auto_layout applies sizing modes, wrap, counterAxisSpacing, limits", async () => {
    const h = createHarness();
    const frame = h.mk("1:1", "FRAME", {
      layoutMode: "NONE", layoutWrap: "NO_WRAP", minWidth: null, maxWidth: null,
    });
    const r = await h.run("set_auto_layout", {
      nodeId: "1:1", layoutMode: "HORIZONTAL", itemSpacing: 8, counterAxisSpacing: 4,
      layoutWrap: "WRAP", primaryAxisSizingMode: "FIXED", counterAxisSizingMode: "AUTO",
      layoutSizingHorizontal: "HUG", minWidth: 100, maxWidth: null, strokesIncludedInLayout: true,
    });
    expect(frame.layoutMode).toBe("HORIZONTAL");
    expect(frame.counterAxisSpacing).toBe(4);
    expect(frame.layoutWrap).toBe("WRAP");
    expect(frame.primaryAxisSizingMode).toBe("FIXED");
    expect(frame.counterAxisSizingMode).toBe("AUTO");
    expect(frame.layoutSizingHorizontal).toBe("HUG");
    expect(frame.minWidth).toBe(100);
    expect(frame.maxWidth).toBeNull();
    expect(r.counterAxisSizingMode).toBe("AUTO");
  });

  it("set_auto_layout without layoutMode keeps existing auto layout; errors if none", async () => {
    const h = createHarness();
    const f = h.mk("1:1", "FRAME", { layoutMode: "VERTICAL", itemSpacing: 1 });
    await h.run("set_auto_layout", { nodeId: "1:1", itemSpacing: 12 });
    expect(f.itemSpacing).toBe(12);
    h.mk("1:2", "FRAME", { layoutMode: "NONE" });
    await expect(h.run("set_auto_layout", { nodeId: "1:2", itemSpacing: 1 })).rejects.toThrow(/layoutMode/);
  });

  it("set_child_layout sets FILL, grow, align, ABSOLUTE and limits", async () => {
    const h = createHarness();
    const parent = h.mk("1:1", "FRAME", { layoutMode: "VERTICAL" });
    const child = h.mk("1:2", "RECTANGLE", { minHeight: null });
    parent.appendChild(child);
    const r = await h.run("set_child_layout", {
      nodeId: "1:2", layoutSizingHorizontal: "FILL", layoutSizingVertical: "FIXED",
      layoutGrow: 1, layoutAlign: "STRETCH", layoutPositioning: "ABSOLUTE", minHeight: 2,
    });
    expect(child.layoutSizingHorizontal).toBe("FILL");
    expect(child.layoutSizingVertical).toBe("FIXED");
    expect(child.layoutGrow).toBe(1);
    expect(child.layoutAlign).toBe("STRETCH");
    expect(child.layoutPositioning).toBe("ABSOLUTE");
    expect(child.minHeight).toBe(2);
    expect(r.layoutGrow).toBe(1);
  });

  it("set_child_layout rejects FILL outside auto layout and bad values", async () => {
    const h = createHarness();
    const parent = h.mk("1:1", "FRAME", { layoutMode: "NONE" });
    parent.appendChild(h.mk("1:2", "RECTANGLE"));
    await expect(h.run("set_child_layout", { nodeId: "1:2", layoutSizingHorizontal: "FILL" })).rejects.toThrow(/auto layout/);
    // FIXED is allowed anywhere
    await h.run("set_child_layout", { nodeId: "1:2", layoutSizingHorizontal: "FIXED" });
    parent.layoutMode = "HORIZONTAL";
    await expect(h.run("set_child_layout", { nodeId: "1:2", layoutSizingHorizontal: "STRETCH" })).rejects.toThrow(/Invalid/);
  });
});

describe("plugin: stroke style / reads", () => {
  it("set_stroke_style sets dashPattern, per-side weights, align", async () => {
    const h = createHarness();
    const n = h.mk("1:1", "RECTANGLE", {
      strokes: [], dashPattern: [], strokeWeight: 1, strokeTopWeight: 1, strokeBottomWeight: 1,
      strokeLeftWeight: 1, strokeRightWeight: 1, strokeAlign: "CENTER",
    });
    const r = await h.run("set_stroke_style", {
      nodeId: "1:1", dashPattern: [4, 4], strokeBottomWeight: 3, strokeAlign: "INSIDE",
    });
    expect(n.dashPattern).toEqual([4, 4]);
    expect(n.strokeBottomWeight).toBe(3);
    expect(r.strokeAlign).toBe("INSIDE");
    await expect(h.run("set_stroke_style", { nodeId: "1:1", dashPattern: [-1] })).rejects.toThrow(/dashPattern/);
    await h.run("set_stroke_style", { nodeId: "1:1", dashPattern: [] });
    expect(n.dashPattern).toEqual([]);
  });

  it("get_node_info returns layout, stroke and effects extras", async () => {
    const h = createHarness();
    h.mk("1:1", "FRAME", {
      x: 1, y: 2, layoutMode: "HORIZONTAL", paddingTop: 4, paddingBottom: 4, paddingLeft: 8, paddingRight: 8,
      itemSpacing: 6, primaryAxisSizingMode: "AUTO", counterAxisSizingMode: "FIXED",
      layoutSizingHorizontal: "FILL", layoutGrow: 1, layoutAlign: "STRETCH",
      strokeWeight: 2, strokeTopWeight: 2, strokeAlign: "INSIDE", dashPattern: [3, 2],
      effects: [{ type: "DROP_SHADOW", radius: 4 }],
      exportAsync: async () => ({ document: { id: "1:1", type: "FRAME", name: "F" } }),
    });
    const doc = await h.run("get_node_info", { nodeId: "1:1" });
    expect(doc.layout).toMatchObject({
      layoutMode: "HORIZONTAL", paddingLeft: 8, itemSpacing: 6, primaryAxisSizingMode: "AUTO",
      counterAxisSizingMode: "FIXED", layoutSizingHorizontal: "FILL", layoutGrow: 1, layoutAlign: "STRETCH",
    });
    expect(doc.strokeInfo).toMatchObject({ strokeWeight: 2, strokeAlign: "INSIDE", dashPattern: [3, 2] });
    expect(doc.effects).toEqual([{ type: "DROP_SHADOW", radius: 4 }]);
    expect(doc.localPosition).toEqual({ x: 1, y: 2 });
  });
});
