import { createHarness } from "../helpers/plugin-harness";

const FONT = { family: "Inter", style: "Regular" };

function setup() {
  const h = createHarness();
  h.figma.loadFontAsync = async () => {};
  let seq = 900;
  const resize = function (this: any, w: number, ht: number) { this.width = w; this.height = ht; };

  const textNode = (id: string, characters: string) => {
    const node: any = h.mk(id, "TEXT", {
      name: "label", characters, visible: true, x: 0, y: 0, width: 50, height: 10, fontName: FONT,
      getRangeAllFontNames: () => [FONT],
      getStyledTextSegments: () => [{
        start: 0, end: node.characters.length, fontName: FONT, fontSize: 12, fills: [], textDecoration: "NONE",
        textCase: "ORIGINAL", letterSpacing: { value: 0, unit: "PIXELS" }, lineHeight: { unit: "AUTO" },
        textStyleId: "", fillStyleId: "", boundVariables: {},
      }],
      setRangeFontName() {}, setRangeFontSize() {}, setRangeFills() {}, setRangeTextDecoration() {},
      setRangeTextCase() {}, setRangeLetterSpacing() {}, setRangeLineHeight() {},
    });
    return node;
  };

  const variants: Record<string, string> = { Default: "c:1", Hover: "c:2" };
  const buildInstance = (id: string, variant: string) => {
    const inst: any = h.mk(id, "INSTANCE", {
      name: "Button", x: 0, y: 0, width: 80, height: 30, visible: true, locked: false, resize,
      componentProperties: { State: { type: "VARIANT", value: variant }, "Label#1:0": { type: "TEXT", value: "Hi" } },
      lockIcon: false,
    });
    let current = variant;
    const removeSelf = inst.remove.bind(inst);
    inst.remove = () => { inst.children.slice().forEach((c: any) => c.remove()); removeSelf(); };
    inst.getMainComponentAsync = async () => h.registry.get(variants[current]) ?? null;
    inst.componentId = variants[variant];
    const rebuild = () => {
      inst.children.slice().forEach((c: any) => c.remove());
      const key = current === "Default" ? "1:1" : "2:1";
      inst.appendChild(textNode(`I${id};${key}:label`, `${current} text`));
      const icon: any = h.mk(`I${id};${key}:icon`, "RECTANGLE", { name: "icon", x: 0, y: 0, width: 8, height: 8, visible: true });
      if (inst.lockIcon) Object.defineProperty(icon, "visible", { get: () => true, set() { throw new Error("icon is locked"); }, enumerable: true });
      inst.appendChild(icon);
    };
    rebuild();
    inst.setProperties = (p: Record<string, string>) => {
      Object.keys(p).forEach((k) => {
        if (k === "State") {
          if (!variants[p[k]]) throw new Error(`Unknown variant ${p[k]}`);
          if (p[k] !== current) {
            current = p[k];
            inst.componentId = variants[current];
            rebuild();
          }
          inst.componentProperties.State.value = p[k];
        } else if (inst.componentProperties[k]) {
          inst.componentProperties[k].value = p[k];
        } else throw new Error(`Unknown property ${k}`);
      });
    };
    return inst;
  };

  const compA: any = h.mk("c:1", "COMPONENT", { key: "kA", name: "Default" });
  const compB: any = h.mk("c:2", "COMPONENT", { key: "kB", name: "Hover" });
  compA.createInstance = () => buildInstance(`i:${seq++}`, "Default");
  compB.createInstance = () => buildInstance(`i:${seq++}`, "Hover");
  h.figma.importComponentByKeyAsync = async () => { throw new Error("Component not found"); };
  h.pageA.findAllWithCriteria = () => [compA, compB];

  const card: any = h.mk("1:1", "FRAME", { name: "Card", x: 0, y: 0, width: 200, height: 100, resize, layoutMode: "NONE" });
  h.pageA.appendChild(card);
  const old: any = h.mk("1:2", "RECTANGLE", { name: "Old", x: 5, y: 6, width: 20, height: 10, resize, layoutAlign: "INHERIT", layoutGrow: 0 });
  const other: any = h.mk("1:3", "RECTANGLE", { name: "Other", x: 40, y: 6, width: 20, height: 10, resize });
  const last: any = h.mk("1:4", "RECTANGLE", { name: "Last", x: 70, y: 6, width: 20, height: 10, resize });
  [old, other, last].forEach((c) => card.appendChild(c));

  const target: any = h.mk("3:1", "FRAME", { name: "Target", x: 300, y: 0, width: 100, resize, layoutMode: "VERTICAL", primaryAxisSizingMode: "AUTO" });
  h.pageA.appendChild(target);
  const resident: any = h.mk("3:2", "RECTANGLE", { name: "Resident", x: 0, y: 0, width: 100, height: 10, resize, layoutAlign: "INHERIT", layoutGrow: 0 });
  target.appendChild(resident);
  Object.defineProperty(target, "height", {
    get: () => target.children.reduce((sum: number, c: any) => sum + (c.height ?? 0), 0),
    set() {}, enumerable: true, configurable: true,
  });
  const place = (child: any, index: number) => {
    child.layoutAlign = "STRETCH";
    child.layoutGrow = 1;
    child.x = 0;
    child.y = index * 10;
  };
  const insert = target.insertChild.bind(target);
  const append = target.appendChild.bind(target);
  target.insertChild = (i: number, c: any) => { insert(i, c); place(c, i); };
  target.appendChild = (c: any) => { append(c); place(c, target.children.length - 1); };

  const far: any = h.mk("4:1", "FRAME", { name: "Far", x: 0, y: 0, width: 100, height: 100, resize });
  h.pageB.appendChild(far);
  const faraway: any = h.mk("4:2", "RECTANGLE", { name: "Faraway", x: 3, y: 4, width: 10, height: 10, resize, layoutAlign: "INHERIT", layoutGrow: 0 });
  far.appendChild(faraway);

  const sealed: any = h.mk("5:1", "INSTANCE", { name: "Sealed", x: 0, y: 0, width: 10, height: 10 });
  sealed.appendChild = () => { throw new Error("Cannot add children to an instance"); };
  sealed.insertChild = sealed.appendChild;
  h.pageA.appendChild(sealed);

  h.figma.createRectangle = () => {
    const rect = h.mk(`r:${seq++}`, "RECTANGLE", { x: 0, y: 0, width: 10, height: 10, fills: [], resize });
    h.pageA.appendChild(rect);
    return rect;
  };
  return { h, card, old, other, last, target, resident, far, faraway, sealed, buildInstance, textNode };
}

const broken = { command: "rename_node", params: { nodeId: "9:9", name: "x" } };
const ids = (node: any) => node.children.map((c: any) => c.id);
const geometry = (node: any) => [node.x, node.y, node.width, node.height, node.layoutAlign, node.layoutGrow];

const failure = async (h: any, operations: any[]) => {
  try {
    await h.run("apply_operations", { operations, allowDestructive: true });
  } catch (e: any) {
    return JSON.parse(e.message.slice(e.message.indexOf("{")));
  }
  throw new Error("the batch did not fail");
};

describe("apply_operations: insert_child", () => {
  it("puts the child back in its parent, position, place and layout", async () => {
    const { h, card, old, target } = setup();
    const before = geometry(old);
    const op = { command: "insert_child", params: { parentId: "3:1", childId: "1:2", index: 0 } };
    const report = await failure(h, [op, broken]);
    expect(report.rolledBack).toBe(true);
    expect(ids(card)).toEqual(["1:2", "1:3", "1:4"]);
    expect(ids(target)).toEqual(["3:2"]);
    expect(geometry(old)).toEqual(before);
    expect(target.height).toBe(10);
  });

  it("applies and verifies the move when nothing fails", async () => {
    const { h, card, target } = setup();
    const result = await h.run("apply_operations", {
      operations: [{ command: "insert_child", params: { parentId: "3:1", childId: "1:2", index: 1 } }],
    });
    expect(result.results[0]).toMatchObject({ command: "insert_child", id: "1:2" });
    expect(ids(target)).toEqual(["3:2", "1:2"]);
    expect(ids(card)).toEqual(["1:3", "1:4"]);
  });

  it.each([
    ["first to last", "1:2", 2],
    ["last to first", "1:4", 0],
    ["first to the middle", "1:2", 1],
  ])("restores the position after moving inside the same parent: %s", async (_label, childId, index) => {
    const { h, card } = setup();
    const report = await failure(h, [{ command: "insert_child", params: { parentId: "1:1", childId, index } }, broken]);
    expect(report.rolledBack).toBe(true);
    expect(ids(card)).toEqual(["1:2", "1:3", "1:4"]);
    expect(card.children.map((c: any) => c.x)).toEqual([5, 40, 70]);
  });

  it("removes a child created in the same batch and leaves the target as it was", async () => {
    const { h, card, target } = setup();
    const report = await failure(h, [
      { ref: "box", command: "create_rectangle", params: { parentId: "1:1", x: 1, y: 2, width: 10, height: 10 } },
      { command: "insert_child", params: { parentId: "3:1", childId: "$box.id" } },
      broken,
    ]);
    expect(report.rolledBack).toBe(true);
    expect(ids(card)).toEqual(["1:2", "1:3", "1:4"]);
    expect(ids(target)).toEqual(["3:2"]);
    expect([...h.registry.keys()].filter((k) => k.startsWith("r:"))).toEqual([]);
  });

  it("moves a node from another page and sends it back", async () => {
    const { h, far, faraway, target } = setup();
    const before = geometry(faraway);
    const report = await failure(h, [{ command: "insert_child", params: { parentId: "3:1", childId: "4:2" } }, broken]);
    expect(report.rolledBack).toBe(true);
    expect(ids(far)).toEqual(["4:2"]);
    expect(faraway.parent).toBe(far);
    expect(ids(target)).toEqual(["3:2"]);
    expect(geometry(faraway)).toEqual(before);
  });

  it("undoes the earlier operations when Figma refuses the insertion", async () => {
    const { h, old } = setup();
    const report = await failure(h, [
      { command: "rename_node", params: { nodeId: "1:2", name: "Renamed" } },
      { command: "insert_child", params: { parentId: "5:1", childId: "1:2" } },
    ]);
    expect(report).toMatchObject({ failedAt: 1, command: "insert_child", rolledBack: true });
    expect(report.error).toContain("Cannot add children to an instance");
    expect(old.name).toBe("Old");
  });

  it("does not say rolledBack when the child cannot go back", async () => {
    const { h, card } = setup();
    card.insertChild = () => { throw new Error("locked parent"); };
    const report = await failure(h, [{ command: "insert_child", params: { parentId: "3:1", childId: "1:2" } }, broken]);
    expect(report.rolledBack).toBe(false);
    expect(report.rollbackErrors.join(" ")).toContain("locked parent");
  });

  it("does not say rolledBack when the position cannot be recovered", async () => {
    const { h, card } = setup();
    const insert = card.insertChild.bind(card);
    card.insertChild = (_i: number, c: any) => insert(card.children.length, c);
    const report = await failure(h, [{ command: "insert_child", params: { parentId: "3:1", childId: "1:2" } }, broken]);
    expect(report.rolledBack).toBe(false);
    expect(report.rollbackErrors.join(" ")).toContain("not back in 1:1 at position 0");
  });
});

describe("apply_operations: set_instance_variant", () => {
  const hand = (inst: any) => {
    inst.setProperties({ "Label#1:0": "Custom" });
    inst.children[0].characters = "Custom label";
    inst.children[1].visible = false;
  };

  it("goes back to the earlier variant and keeps the hand-made changes", async () => {
    const { h, buildInstance, card } = setup();
    const inst = buildInstance("i:1", "Default");
    card.appendChild(inst);
    hand(inst);
    const report = await failure(h, [
      { command: "set_instance_variant", params: { nodeId: "i:1", properties: { State: "Hover" } } },
      broken,
    ]);
    expect(report.rolledBack).toBe(true);
    expect(inst.componentProperties.State.value).toBe("Default");
    expect(inst.componentId).toBe("c:1");
    expect(inst.componentProperties["Label#1:0"].value).toBe("Custom");
    expect(inst.children.map((c: any) => c.id)).toEqual(["Ii:1;1:1:label", "Ii:1;1:1:icon"]);
    expect(inst.children[0].characters).toBe("Custom label");
    expect(inst.children[1].visible).toBe(false);
  });

  it("applies the variant when nothing fails", async () => {
    const { h, buildInstance, card } = setup();
    const inst = buildInstance("i:1", "Default");
    card.appendChild(inst);
    const result = await h.run("apply_operations", {
      operations: [{ command: "set_instance_variant", params: { nodeId: "i:1", properties: { State: "Hover" } } }],
    });
    expect(result.ok).toBe(true);
    expect(inst.componentProperties.State.value).toBe("Hover");
  });

  it("rejects an unknown variant and undoes the earlier operations", async () => {
    const { h, buildInstance, card } = setup();
    const inst = buildInstance("i:1", "Default");
    card.appendChild(inst);
    const report = await failure(h, [
      { command: "rename_node", params: { nodeId: "i:1", name: "Renamed" } },
      { command: "set_instance_variant", params: { nodeId: "i:1", properties: { State: "Nope" } } },
    ]);
    expect(report).toMatchObject({ failedAt: 1, rolledBack: true });
    expect(inst.name).toBe("Button");
  });

  it("does not say rolledBack when a hand-made change cannot be restored", async () => {
    const { h, buildInstance, card } = setup();
    const inst = buildInstance("i:1", "Default");
    card.appendChild(inst);
    hand(inst);
    inst.lockIcon = true;
    const report = await failure(h, [
      { command: "set_instance_variant", params: { nodeId: "i:1", properties: { State: "Hover" } } },
      broken,
    ]);
    expect(report.rolledBack).toBe(false);
    expect(report.rollbackErrors.join(" ")).toContain("icon is locked");
  });

  it("does not say rolledBack when the main component does not come back", async () => {
    const { h, buildInstance, card } = setup();
    const inst = buildInstance("i:1", "Default");
    card.appendChild(inst);
    const original = inst.setProperties;
    let calls = 0;
    inst.setProperties = (p: any) => { if (++calls === 1) original(p); };
    const report = await failure(h, [
      { command: "set_instance_variant", params: { nodeId: "i:1", properties: { State: "Hover" } } },
      broken,
    ]);
    expect(report.rolledBack).toBe(false);
  });

  it("takes the instance from an earlier operation", async () => {
    const { h, card } = setup();
    const report = await failure(h, [
      { ref: "btn", command: "create_component_instance", params: { componentKey: "kA", parentId: "1:1", x: 1, y: 2 } },
      { command: "set_instance_variant", params: { nodeId: "$btn.id", properties: { State: "Hover" } } },
      broken,
    ]);
    expect(report.rolledBack).toBe(true);
    expect(ids(card)).toEqual(["1:2", "1:3", "1:4"]);
  });
});

describe("apply_operations: set_reactions", () => {
  const click = (destinationId: string, extra: any = {}) => ({
    trigger: { type: "ON_CLICK" },
    actions: [{ type: "NODE", destinationId, navigation: "NAVIGATE", ...extra }],
  });
  const withReactions = (node: any) => {
    node.reactions = [];
    node.setReactionsAsync = async (reactions: any[]) => {
      if (JSON.stringify(reactions).includes("bad")) throw new Error("bad destination");
      node.reactions = JSON.parse(JSON.stringify(reactions));
    };
  };

  it("leaves no reactions when there were none", async () => {
    const { h, old } = setup();
    withReactions(old);
    const report = await failure(h, [{ command: "set_reactions", params: { nodeId: "1:2", reactions: [click("3:1")] } }, broken]);
    expect(report.rolledBack).toBe(true);
    expect(old.reactions).toEqual([]);
  });

  it("brings back the earlier reactions complete, and the overlay settings it changed", async () => {
    const { h, old, target } = setup();
    withReactions(old);
    await old.setReactionsAsync([click("3:2", { transition: { type: "DISSOLVE", easing: { type: "EASE_IN" }, duration: 0.5 } })]);
    const before = JSON.parse(JSON.stringify(old.reactions));
    target.overlayPositionType = "TOP_LEFT";
    target.overlayBackgroundInteraction = "NONE";
    const report = await failure(h, [
      { command: "set_reactions", params: { nodeId: "1:2", reactions: [click("3:1", { navigation: "OVERLAY" }), click("3:2")] } },
      broken,
    ]);
    expect(report.rolledBack).toBe(true);
    expect(old.reactions).toEqual(before);
    expect(target.overlayPositionType).toBe("TOP_LEFT");
    expect(target.overlayBackgroundInteraction).toBe("NONE");
  });

  it("applies and verifies when nothing fails, with a destination from the batch", async () => {
    const { h, old } = setup();
    withReactions(old);
    const result = await h.run("apply_operations", {
      operations: [
        { ref: "box", command: "create_rectangle", params: { parentId: "1:1", x: 0, y: 0, width: 5, height: 5 } },
        { command: "set_reactions", params: { nodeId: "1:2", reactions: [click("$box.id")] } },
      ],
    });
    expect(result.ok).toBe(true);
    expect(old.reactions[0].actions[0].destinationId).toBe(result.results[0].id);
  });

  it("does not say rolledBack when the reactions cannot be set back", async () => {
    const { h, old } = setup();
    withReactions(old);
    await old.setReactionsAsync([click("3:2")]);
    const set = old.setReactionsAsync;
    let calls = 0;
    old.setReactionsAsync = async (r: any[]) => { if (++calls === 1) return set(r); throw new Error("read only"); };
    const report = await failure(h, [{ command: "set_reactions", params: { nodeId: "1:2", reactions: [click("3:1")] } }, broken]);
    expect(report.rolledBack).toBe(false);
    expect(report.rollbackErrors.join(" ")).toContain("read only");
  });
});

describe("apply_operations: replacing a hand-made piece with a component", () => {
  const replace = () => [
    { ref: "btn", command: "create_component_instance", params: { componentKey: "kA", parentId: "1:1", x: 5, y: 6 } },
    { command: "insert_child", params: { parentId: "3:1", childId: "$btn.id", index: 0 } },
    { command: "set_instance_variant", params: { nodeId: "$btn.id", properties: { State: "Hover" } } },
    { command: "set_reactions", params: { nodeId: "$btn.id", reactions: [{ trigger: { type: "ON_CLICK" }, actions: [{ type: "NODE", destinationId: "3:2", navigation: "NAVIGATE" }] }] } },
    { command: "delete_node", params: { nodeId: "1:2" } },
  ];
  const prepare = () => {
    const s = setup();
    const original = s.buildInstance;
    void original;
    const proto = (node: any) => {
      node.reactions = [];
      node.setReactionsAsync = async (reactions: any[]) => {
        if (JSON.stringify(reactions).includes('"bad"')) throw new Error("bad destination");
        node.reactions = JSON.parse(JSON.stringify(reactions));
      };
    };
    const compA = s.h.registry.get("c:1") as any;
    const create = compA.createInstance;
    compA.createInstance = () => { const inst = create(); proto(inst); return inst; };
    return s;
  };
  const untouched = (s: any) => {
    expect(ids(s.card)).toEqual(["1:2", "1:3", "1:4"]);
    expect(ids(s.target)).toEqual(["3:2"]);
    expect([...s.h.registry.keys()].filter((k: string) => k.startsWith("i:") || k.startsWith("Ii:"))).toEqual([]);
    expect(geometry(s.old)).toEqual([5, 6, 20, 10, "INHERIT", 0]);
  };

  it("does the whole replacement", async () => {
    const s = prepare();
    const result = await s.h.run("apply_operations", { operations: replace(), allowDestructive: true });
    expect(result.ok).toBe(true);
    const instance = s.h.registry.get(result.results[0].id) as any;
    expect(instance.parent).toBe(s.target);
    expect(s.target.children.indexOf(instance)).toBe(0);
    expect(instance.componentProperties.State.value).toBe("Hover");
    expect(instance.reactions).toHaveLength(1);
    expect(s.h.registry.has("1:2")).toBe(false);
  });

  it.each([
    ["the creation", (ops: any[]) => { ops[0].params.componentKey = "missing"; }, 0],
    ["the insertion", (ops: any[]) => { ops[1].params.parentId = "5:1"; }, 1],
    ["the variant", (ops: any[]) => { ops[2].params.properties = { State: "Nope" }; }, 2],
    ["the reactions", (ops: any[]) => { ops[3].params.reactions[0].actions[0].destinationId = "bad"; }, 3],
    ["the deletion", (ops: any[]) => { ops[4].params.nodeId = "1:99"; }, 4],
  ])("leaves everything as it was when %s fails", async (_label, breakIt, step) => {
    const s = prepare();
    const operations = replace();
    breakIt(operations);
    if (step === 4) {
      const old = s.h.registry.get("1:2") as any;
      old.remove = () => { throw new Error("cannot delete"); };
      operations[4].params.nodeId = "1:2";
    }
    let report: any;
    try {
      await s.h.run("apply_operations", { operations, allowDestructive: true });
    } catch (e: any) {
      report = e.message.startsWith("OPERATIONS_FAILED") ? JSON.parse(e.message.slice(e.message.indexOf("{"))) : { message: e.message };
    }
    expect(report).toMatchObject({ failedAt: step, rolledBack: true });
    untouched(s);
  });
});
