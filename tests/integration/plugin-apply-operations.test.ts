import { createHarness } from "../helpers/plugin-harness";

function setup() {
  const h = createHarness();
  h.figma.loadFontAsync = async () => {};
  const red = [{ type: "SOLID", color: { r: 1, g: 0, b: 0 }, opacity: 1 }];
  let counter = 500;
  h.figma.createRectangle = () => {
    const rect = h.mk(`r:${counter++}`, "RECTANGLE", {
      x: 0, y: 0, width: 100, height: 100, fills: [],
      resize(this: any, w: number, ht: number) { this.width = w; this.height = ht; },
    });
    h.pageA.appendChild(rect);
    return rect;
  };
  const frame = h.mk("1:1", "FRAME", {
    name: "Card", x: 10, y: 20, width: 100, height: 50, fills: red, locked: false, visible: true,
    resize(this: any, w: number, ht: number) { this.width = w; this.height = ht; },
  });
  h.pageA.appendChild(frame);
  return { h, frame, red };
}

const rename = (name: string) => ({ command: "rename_node", params: { nodeId: "1:1", name } });
const broken = { command: "rename_node", params: { nodeId: "9:9", name: "x" } };

describe("plugin: apply_operations", () => {
  it("runs operations in order and resolves references", async () => {
    const { h } = setup();
    const result = await h.run("apply_operations", {
      operations: [
        { ref: "box", command: "create_rectangle", params: { parentId: "1:1", x: 0, y: 0, width: 10, height: 10 } },
        { command: "rename_node", params: { nodeId: "$box.id", name: "Box" } },
      ],
    });
    expect(result.ok).toBe(true);
    expect(h.registry.get(result.results[0].id)!.name).toBe("Box");
    expect(result.results[1].applied).toEqual({ name: "Box" });
  });

  it("leaves the document as before when a later operation fails", async () => {
    const { h, frame, red } = setup();
    const run = h.run("apply_operations", {
      operations: [
        rename("Changed"),
        { command: "move_node", params: { nodeId: "1:1", x: 1, y: 2 } },
        { command: "resize_node", params: { nodeId: "1:1", width: 300, height: 200 } },
        { command: "set_fill_color", params: { nodeId: "1:1", color: { r: 0, g: 1, b: 0 } } },
        { command: "create_rectangle", params: { parentId: "1:1", x: 0, y: 0, width: 10, height: 10 } },
        broken,
      ],
    });
    await expect(run).rejects.toThrow(/OPERATIONS_FAILED: .*"failedAt":5.*"rolledBack":true/);
    expect([frame.name, frame.x, frame.y, frame.width, frame.height]).toEqual(["Card", 10, 20, 100, 50]);
    expect(frame.fills).toEqual(red);
    expect(frame.children).toEqual([]);
  });

  it("rolls back an operation that was not applied", async () => {
    const { h, frame } = setup();
    frame.resize = () => {};
    const run = h.run("apply_operations", {
      operations: [rename("Changed"), { command: "resize_node", params: { nodeId: "1:1", width: 300, height: 200 } }],
    });
    await expect(run).rejects.toThrow(/NOT_APPLIED/);
    expect(frame.name).toBe("Card");
  });

  it.each([
    ["a command outside the list", [{ command: "delete_page", params: {} }], /not allowed/],
    ["a creation without parentId", [rename("A"), { command: "create_rectangle", params: {} }], /parentId is required/],
    ["an undeclared reference", [rename("A"), { command: "rename_node", params: { nodeId: "$nope.id", name: "x" } }], /not declared/],
    ["a delete without permission", [rename("A"), { command: "delete_node", params: { nodeId: "1:1" } }], /allowDestructive/],
    ["too many operations", Array.from({ length: 201 }, () => rename("A")), /Too many/],
  ])("rejects %s before writing", async (_label, operations, message) => {
    const { h, frame } = setup();
    await expect(h.run("apply_operations", { operations })).rejects.toThrow(message as RegExp);
    expect(frame.name).toBe("Card");
  });

  it("deletes only after everything else succeeded", async () => {
    const { h, frame } = setup();
    const operations = [{ command: "delete_node", params: { nodeId: "1:1" } }, broken];
    await expect(h.run("apply_operations", { operations, allowDestructive: true })).rejects.toThrow(/OPERATIONS_FAILED/);
    expect(h.registry.has("1:1")).toBe(true);
    await h.run("apply_operations", { operations: [{ command: "delete_node", params: { nodeId: "1:1" } }], allowDestructive: true });
    expect(h.registry.has("1:1")).toBe(false);
    void frame;
  });
});

describe("plugin: apply_operations rollback of text and variables", () => {
  it("restores characters and per-range styles", async () => {
    const { h } = setup();
    const segments = [{ start: 0, end: 3, fontName: { family: "Inter", style: "Bold" }, fontSize: 12, fills: [] }];
    const calls: string[] = [];
    const record = (name: string) => () => { calls.push(name); };
    const text = h.mk("2:1", "TEXT", {
      characters: "old",
      fontName: { family: "Inter", style: "Bold" },
      getStyledTextSegments: () => segments,
      getRangeAllFontNames: () => [{ family: "Inter", style: "Bold" }],
      setRangeFontName: record("font"), setRangeFontSize: record("size"), setRangeFills: record("fills"),
      setRangeTextDecoration: record("decoration"), setRangeTextCase: record("case"),
      setRangeLetterSpacing: record("letter"), setRangeLineHeight: record("line"),
    });
    const operations = [{ command: "set_text_content", params: { nodeId: "2:1", text: "new" } }, broken];
    await expect(h.run("apply_operations", { operations })).rejects.toThrow(/"rolledBack":true/);
    expect(text.characters).toBe("old");
    expect(calls).toContain("font");
  });

  it("removes new variables and restores changed values", async () => {
    const { h } = setup();
    const variables: any[] = [];
    const make = (id: string, name: string, value: number) => ({
      id, name, resolvedType: "FLOAT", variableCollectionId: "c1", description: "", hiddenFromPublishing: false,
      scopes: ["ALL_SCOPES"], codeSyntax: {}, valuesByMode: { m1: value } as Record<string, number>,
      setValueForMode(mode: string, v: number) { this.valuesByMode[mode] = v; },
      remove() { variables.splice(variables.indexOf(this), 1); },
    });
    variables.push(make("v1", "space/1", 4));
    const collection = {
      id: "c1", name: "Tokens", defaultModeId: "m1", modes: [{ modeId: "m1", name: "Mode 1" }],
      get variableIds() { return variables.map((v) => v.id); },
    };
    h.figma.variables = {
      getLocalVariableCollectionsAsync: async () => [collection],
      getLocalVariablesAsync: async () => variables.slice(),
      getVariableByIdAsync: async (id: string) => variables.find((v) => v.id === id) ?? null,
      getVariableCollectionByIdAsync: async () => collection,
      createVariable: (name: string) => { const v = make("v2", name, 0); variables.push(v); return v; },
    };
    const operations = [
      { command: "set_variable", params: { collectionId: "c1", name: "space/1", value: 8 } },
      { command: "set_variable", params: { collectionId: "c1", name: "space/2", resolvedType: "FLOAT", value: 12 } },
      broken,
    ];
    await expect(h.run("apply_operations", { operations })).rejects.toThrow(/"failedAt":2.*"rolledBack":true/);
    expect(variables.map((v) => [v.name, v.valuesByMode.m1])).toEqual([["space/1", 4]]);
  });
});

describe("plugin: apply_operations review fixes", () => {
  const variables = (h: any) => {
    h.figma.variables = { getVariableByIdAsync: async (id: string) => ({ id }) };
  };

  it("binds again a variable that the write removed", async () => {
    const { h, frame } = setup();
    variables(h);
    let spacing = 8;
    frame.boundVariables = { itemSpacing: { id: "v:space" } };
    Object.defineProperty(frame, "itemSpacing", {
      get: () => spacing,
      set: (value: number) => { spacing = value; delete frame.boundVariables.itemSpacing; },
      enumerable: true,
    });
    frame.layoutMode = "VERTICAL";
    frame.setBoundVariable = (field: string, v: any) => { frame.boundVariables[field] = { id: v.id }; };
    const operations = [{ command: "set_auto_layout", params: { nodeId: "1:1", layoutMode: "VERTICAL", itemSpacing: 16 } }, broken];
    await expect(h.run("apply_operations", { operations })).rejects.toThrow(/"rolledBack":true/);
    expect(spacing).toBe(8);
    expect(frame.boundVariables.itemSpacing).toEqual({ id: "v:space" });
  });

  it("writes text that starts with $ as it is", async () => {
    const { h } = setup();
    await h.run("apply_operations", { operations: [rename("$10")] });
    expect(h.registry.get("1:1")!.name).toBe("$10");
  });

  it("does not rewrite the text of a node that did not change", async () => {
    const { h } = setup();
    const calls: string[] = [];
    h.mk("2:1", "TEXT", {
      name: "label", characters: "a", fontName: { family: "Inter", style: "Bold" },
      getStyledTextSegments: () => [{ start: 0, end: 1, fontName: { family: "Inter", style: "Bold" } }],
      getRangeAllFontNames: () => [],
      setRangeFontName: () => { calls.push("font"); },
    });
    const operations = [{ command: "rename_node", params: { nodeId: "2:1", name: "x" } }, broken];
    await expect(h.run("apply_operations", { operations })).rejects.toThrow(/"rolledBack":true/);
    expect(calls).toEqual([]);
  });

  it.each([
    ["the same node twice", ["1:1", "1:1"]],
    ["a parent and then its child", ["1:1", "1:5"]],
    ["a child and then its parent", ["1:5", "1:1"]],
  ])("rejects deleting %s", async (_label, ids) => {
    const { h, frame } = setup();
    frame.appendChild(h.mk("1:5", "RECTANGLE"));
    const operations = ids.map((nodeId) => ({ command: "delete_node", params: { nodeId } }));
    await expect(h.run("apply_operations", { operations, allowDestructive: true })).rejects.toThrow(/already deleted/);
    expect(h.registry.has("1:5")).toBe(true);
  });

  it("reports progress while running and while rolling back", async () => {
    const { h } = setup();
    const statuses: string[] = [];
    h.figma.ui.postMessage = (m: any) => { if (m.type === "command_progress") statuses.push(m.status); };
    await expect(h.run("apply_operations", { commandId: "c", operations: [rename("A"), broken] })).rejects.toThrow();
    expect(statuses).toContain("in_progress");
    expect(statuses).toContain("rolling_back");
  });
});

describe("plugin: apply_operations rollback touches only its own changes", () => {
  function tokens() {
    const { h, frame } = setup();
    const variables: any[] = [];
    const make = (id: string, name: string, value: number) => ({
      id, name, resolvedType: "FLOAT", variableCollectionId: "c1", description: "", hiddenFromPublishing: false,
      scopes: ["ALL_SCOPES"], codeSyntax: {}, valuesByMode: { m1: value } as Record<string, number>,
      setValueForMode(mode: string, v: number) { this.valuesByMode[mode] = v; },
      remove() { variables.splice(variables.indexOf(this), 1); },
    });
    variables.push(make("v1", "space/1", 4), make("v2", "space/2", 8));
    const collection = {
      id: "c1", name: "Tokens", defaultModeId: "m1", modes: [{ modeId: "m1", name: "Mode 1" }],
      get variableIds() { return variables.map((v) => v.id); },
    };
    h.figma.variables = {
      getLocalVariableCollectionsAsync: async () => [collection],
      getVariableByIdAsync: async (id: string) => variables.find((v) => v.id === id) ?? null,
      getVariableCollectionByIdAsync: async () => collection,
      createVariable: (name: string) => { const v = make("v3", name, 0); variables.push(v); return v; },
    };
    return { h, frame, variables, make };
  }

  const set = (name: string, value: number) => ({ command: "set_variable", params: { collectionId: "c1", name, value } });

  it("keeps what a person created or edited during the batch", async () => {
    const { h, variables, make } = tokens();
    const rename = h.figma.getNodeByIdAsync;
    h.figma.getNodeByIdAsync = async (id: string) => {
      if (id === "9:9") {
        variables.push(make("user", "by/hand", 1));
        variables[1].valuesByMode.m1 = 99;
      }
      return rename(id);
    };
    await expect(h.run("apply_operations", { operations: [set("space/1", 6), { command: "set_variable", params: { collectionId: "c1", name: "space/3", value: 12, resolvedType: "FLOAT" } }, broken] }))
      .rejects.toThrow(/"failedAt":2.*"rolledBack":true/);
    expect(variables.map((v) => [v.name, v.valuesByMode.m1])).toEqual([["space/1", 4], ["space/2", 99], ["by/hand", 1]]);
  });

  it("leaves a value someone changed after the batch did and says so", async () => {
    const { h, variables } = tokens();
    const read = h.figma.getNodeByIdAsync;
    h.figma.getNodeByIdAsync = async (id: string) => {
      if (id === "9:9") variables[0].valuesByMode.m1 = 77;
      return read(id);
    };
    await expect(h.run("apply_operations", { operations: [set("space/1", 6), broken] }))
      .rejects.toThrow(/edited by someone else/);
    expect(variables[0].valuesByMode.m1).toBe(77);
  });

  it("restores grandchildren and the sizing of ancestors", async () => {
    const { h, frame } = setup();
    const inner = h.mk("1:5", "GROUP", {
      width: 10, height: 10,
      resize(this: any, w: number, ht: number) {
        this.width = w; this.height = ht;
        leaf.x = 50;
        frame.primaryAxisSizingMode = "FIXED";
      },
    });
    const leaf = h.mk("1:6", "RECTANGLE", { x: 1 });
    const mid = h.mk("1:7", "GROUP");
    mid.appendChild(leaf);
    inner.appendChild(mid);
    frame.appendChild(inner);
    frame.primaryAxisSizingMode = "AUTO";
    const operations = [{ command: "resize_node", params: { nodeId: "1:5", width: 30, height: 30 } }, broken];
    await expect(h.run("apply_operations", { operations })).rejects.toThrow(/"rolledBack":true/);
    expect([leaf.x, frame.primaryAxisSizingMode, inner.width]).toEqual([1, "AUTO", 10]);
  });
});

describe("plugin: apply_operations snapshot size", () => {
  it("locks a big frame without saving or loading its children", async () => {
    const { h, frame } = setup();
    for (let i = 0; i < 600; i++) frame.appendChild(h.mk(`8:${i}`, "RECTANGLE"));
    frame.appendChild(h.mk("8:text", "TEXT", { characters: "a", getRangeAllFontNames: () => [{}], getStyledTextSegments: () => [] }));
    h.figma.loadFontAsync = async () => { throw new Error("missing font"); };
    const operations = [{ command: "set_node_properties", params: { nodeId: "1:1", locked: true } }, broken];
    await expect(h.run("apply_operations", { operations })).rejects.toThrow(/"failedAt":1.*"rolledBack":true/);
    expect(frame.locked).toBe(false);
  });

  it("restores ancestors after binding a size variable", async () => {
    const { h, frame } = setup();
    const child = h.mk("1:5", "FRAME", {
      width: 10, height: 10, boundVariables: {},
      resize(this: any, w: number, ht: number) { this.width = w; this.height = ht; },
      setBoundVariable(this: any, field: string, v: any) {
        if (v) { this.boundVariables[field] = { id: v.id }; frame.primaryAxisSizingMode = "FIXED"; }
        else delete this.boundVariables[field];
      },
    });
    frame.appendChild(child);
    frame.primaryAxisSizingMode = "AUTO";
    const variable = { id: "v:w", name: "w", resolvedType: "FLOAT" };
    h.figma.variables = { getVariableByIdAsync: async () => variable };
    const operations = [{ command: "apply_variable_to_node", params: { nodeId: "1:5", variableId: "v:w", field: "width" } }, broken];
    await expect(h.run("apply_operations", { operations })).rejects.toThrow(/"failedAt":1.*"rolledBack":true/);
    expect(frame.primaryAxisSizingMode).toBe("AUTO");
  });
});
