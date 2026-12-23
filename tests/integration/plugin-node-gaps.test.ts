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

describe("plugin: range colors", () => {
  it("rejects overlapping ranges before writing", async () => {
    const h = createHarness();
    const node = textNode(h);
    const color = { r: 1, g: 0, b: 0 };
    await expect(
      h.run("set_text_properties", { nodeId: "1:1", maxLines: 1, ranges: [{ start: 0, end: 8, color }, { start: 3, end: 8, color }] })
    ).rejects.toThrow(/Ranges overlap/);
    expect(node.maxLines).toBeNull();
  });

  it("fails when a different variable stays bound", async () => {
    const h = createHarness();
    const node = textNode(h);
    node.getRangeFills = () => [{ type: "SOLID", color: { r: 0, g: 0, b: 0 }, boundVariables: { color: { id: "V:old" } } }];
    h.figma.variables = {
      getVariableByIdAsync: async (id: string) => ({ id, name: "accent", resolvedType: "COLOR" }),
      setBoundVariableForPaint: (paint: any) => paint,
      getLocalVariablesAsync: async () => [],
      getLocalVariableCollectionsAsync: async () => [],
      createVariableAlias: () => ({}),
      createVariable: () => ({}),
      createVariableCollection: () => ({}),
      getVariableCollectionByIdAsync: async () => null,
    };
    await expect(
      h.run("set_text_properties", { nodeId: "1:1", ranges: [{ start: 0, end: 5, variableId: "V:new" }] })
    ).rejects.toThrow(/"requested":"V:new","actual":"V:old"/);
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

  it("exposes only instances inside a component", async () => {
    const h = createHarness();
    h.mk("1:1", "FRAME");
    const component = h.mk("1:3", "COMPONENT");
    component.appendChild(h.mk("1:2", "INSTANCE", { isExposedInstance: false }));
    h.mk("1:4", "INSTANCE", { isExposedInstance: false });
    await expect(h.run("set_node_properties", { nodeId: "1:1", isExposedInstance: true })).rejects.toThrow(/Only instances/);
    await expect(h.run("set_node_properties", { nodeId: "1:4", isExposedInstance: true })).rejects.toThrow(/inside a component/);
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

describe("plugin: text sizing on an existing text node", () => {
  it("sets textAutoResize and reads it back, without other params", async () => {
    const h = createHarness();
    const node = textNode(h);
    node.textAutoResize = "WIDTH_AND_HEIGHT";
    const result = await h.run("set_text_properties", { nodeId: "1:1", textAutoResize: "HEIGHT" });
    expect(node.textAutoResize).toBe("HEIGHT");
    expect(result.textAutoResize).toBe("HEIGHT");
    expect(result.applied.textAutoResize).toBe("HEIGHT");
  });

  it("rejects an unknown value and an empty call", async () => {
    const h = createHarness();
    textNode(h);
    await expect(h.run("set_text_properties", { nodeId: "1:1", textAutoResize: "FILL" })).rejects.toThrow(/Invalid textAutoResize/);
    await expect(h.run("set_text_properties", { nodeId: "1:1" })).rejects.toThrow(/Nothing to set: pass textAutoResize/);
  });
});

describe("plugin: delete_node answers what happened", () => {
  it("succeeds when looking the removed node up throws", async () => {
    const h = createHarness();
    h.mk("1:1", "FRAME", { name: "Gone" });
    const lookup = h.figma.getNodeByIdAsync;
    let removed = false;
    h.figma.getNodeByIdAsync = async (id: string) => {
      if (removed) throw new Error("The node with id " + id + " does not exist");
      return lookup(id);
    };
    h.registry.get("1:1")!.remove = function () { removed = true; };
    const result = await h.run("delete_node", { nodeId: "1:1" });
    expect(result).toMatchObject({ id: "1:1", name: "Gone", applied: { deleted: true } });
  });

  it("succeeds when the removed node is still returned and throws on read", async () => {
    const h = createHarness();
    const node = h.mk("1:1", "FRAME", { name: "Gone" });
    node.remove = function () {
      Object.defineProperty(node, "removed", { get() { throw new Error(""); } });
    };
    const result = await h.run("delete_node", { nodeId: "1:1" });
    expect(result.applied.deleted).toBe(true);
  });
});

describe("plugin: set_instance_variant with a variant and other properties", () => {
  function nestedInstance(h: ReturnType<typeof createHarness>) {
    const props: Record<string, any> = {
      state: { type: "VARIANT", value: "idle" },
      "label#1:0": { type: "TEXT", value: "a" },
      "number#1:1": { type: "TEXT", value: "1" },
    };
    const calls: Record<string, unknown>[] = [];
    const node = h.mk("I1:2;3:4", "INSTANCE", {
      componentProperties: props,
      setProperties(values: Record<string, unknown>) {
        calls.push(values);
        const keys = Object.keys(values);
        // like Figma: the swap renames the text property ids, and ids that no longer exist fail
        const unknown = keys.filter((k) => !(k in props));
        if (unknown.length) throw new Error("Could not find property " + unknown[0]);
        if ("state" in values && keys.length > 1) throw new Error("variant swap mixed with other properties");
        keys.forEach((k) => { props[k].value = values[k]; });
        if ("state" in values) {
          props["label#9:0"] = props["label#1:0"];
          props["number#9:1"] = props["number#1:1"];
          delete props["label#1:0"];
          delete props["number#1:1"];
        }
      },
    });
    return { node, calls };
  }

  it("applies the variant first, reads the instance again, then the texts", async () => {
    const h = createHarness();
    const { calls } = nestedInstance(h);
    const result = await h.run("set_instance_variant", {
      nodeId: "I1:2;3:4",
      properties: { state: "done", label: "Paso", number: "2" },
    });
    expect(calls).toEqual([{ state: "done" }, { "label#9:0": "Paso", "number#9:1": "2" }]);
    expect(result.properties["label#9:0"].value).toBe("Paso");
    expect(result.applied).toMatchObject({ state: "done", label: "Paso", number: "2" });
  });

  it("falls back to the base name when a full id from before the swap is passed", async () => {
    const h = createHarness();
    const { calls } = nestedInstance(h);
    await h.run("set_instance_variant", { nodeId: "I1:2;3:4", properties: { state: "done", "label#1:0": "Paso" } });
    expect(calls[1]).toEqual({ "label#9:0": "Paso" });
  });
});

describe("plugin: node lookups always answer", () => {
  it("answers not found at once for an id the plugin deleted, without asking Figma again", async () => {
    const h = createHarness();
    const parent = h.mk("1:1", "FRAME");
    const child = h.mk("1:2", "RECTANGLE");
    parent.appendChild(child);
    await h.run("delete_node", { nodeId: "1:1" });
    const lookup = jest.fn(async () => { throw new Error("Unable to establish connection to Figma after 10 seconds. Please check your internet connection."); });
    h.figma.getNodeByIdAsync = lookup;
    await expect(h.run("get_node_info", { nodeId: "1:1" })).rejects.toThrow(/Node not found with ID: 1:1/);
    await expect(h.run("get_node_info", { nodeId: "1:2" })).rejects.toThrow(/Node not found with ID: 1:2/);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("does not remember an id when the removal fails", async () => {
    const h = createHarness();
    const node = h.mk("1:1", "FRAME");
    node.remove = () => { throw new Error("locked"); };
    await expect(h.run("delete_node", { nodeId: "1:1" })).rejects.toThrow("locked");
    const message = await h.run("get_node_info", { nodeId: "1:1" }).then(() => "", (e: Error) => e.message);
    expect(message).not.toMatch(/Node not found/);
  });

  it("explains Figma's connection error for an id it cannot load", async () => {
    const h = createHarness();
    h.figma.getNodeByIdAsync = async () => { throw new Error("Unable to establish connection to Figma after 10 seconds. Please check your internet connection."); };
    await expect(h.run("get_node_info", { nodeId: "I1:2;3:4" })).rejects.toThrow(/could not be loaded.*connection to Figma is fine/);
  });

  it("gives up with a clear error when a lookup never finishes", async () => {
    const h = createHarness({ setTimeout: ((fn: () => void) => globalThis.setTimeout(fn, 0)) as any });
    h.figma.getNodeByIdAsync = () => new Promise(() => {});
    await expect(h.run("get_node_info", { nodeId: "I1:2;3:4" })).rejects.toThrow(/Figma did not load node I1:2;3:4/);
  });
});
