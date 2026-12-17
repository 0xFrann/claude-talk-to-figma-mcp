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
const box = (ref = "box", parentId = "1:1") => ({ ref, command: "create_rectangle", params: { parentId, x: 1, y: 2, width: 10, height: 10 } });
const instance = (ref = "btn", parentId = "1:1") => ({ ref, command: "create_component_instance", params: { componentKey: "kA", parentId, x: 5, y: 6 } });

const report = async (h: any, operations: any[], allowDestructive = true) => {
  try {
    await h.run("apply_operations", { operations, allowDestructive });
  } catch (e: any) {
    const at = e.message.indexOf("{");
    return at === -1 ? { message: e.message } : { ...JSON.parse(e.message.slice(at)), message: e.message };
  }
  throw new Error("the batch did not fail");
};

const created = (h: any) => [...h.registry.keys()].filter((k: string) => /^(r|i|Ii):/.test(k));

describe("apply_operations: the three commands only work on nodes the batch created", () => {
  it.each([
    ["insert_child on a node that exists", { command: "insert_child", params: { parentId: "3:1", childId: "1:2" } }],
    ["insert_child on a reference to a setter", { command: "insert_child", params: { parentId: "3:1", childId: "$r.id" } }],
    ["set_instance_variant on an instance that exists", { command: "set_instance_variant", params: { nodeId: "5:1", properties: { State: "Hover" } } }],
    ["set_reactions on a node that exists", { command: "set_reactions", params: { nodeId: "1:2", reactions: [] } }],
  ])("rejects %s before writing, and says to use the single command", async (_label, op) => {
    const { h, old } = setup();
    const rename = { ref: "r", command: "rename_node", params: { nodeId: "1:2", name: "Renamed" } };
    await expect(h.run("apply_operations", { operations: [rename, op] })).rejects.toThrow(/created earlier in the same batch.*single command/s);
    expect(old.name).toBe("Old");
  });

  it("rejects OVERLAY navigation, which changes the destination", async () => {
    const { h } = setup();
    const overlay = { trigger: { type: "ON_CLICK" }, actions: [{ type: "NODE", destinationId: "3:1", navigation: "OVERLAY" }] };
    await expect(h.run("apply_operations", { operations: [box(), { command: "set_reactions", params: { nodeId: "$box.id", reactions: [overlay] } }] }))
      .rejects.toThrow(/OVERLAY.*single command/s);
    expect(created(h)).toEqual([]);
  });
});

describe("apply_operations: insert_child", () => {
  it("moves a created node into an existing parent and verifies the index", async () => {
    const { h, card, target } = setup();
    const result = await h.run("apply_operations", {
      operations: [box(), { command: "insert_child", params: { parentId: "3:1", childId: "$box.id", index: 0 } }],
    });
    expect(result.results[1]).toMatchObject({ command: "insert_child", id: result.results[0].id });
    expect(target.children[0].id).toBe(result.results[0].id);
    expect(ids(card)).toEqual(["1:2", "1:3", "1:4"]);
  });

  it("undoes a move into an existing auto layout parent: children, order and size", async () => {
    const { h, card, target } = setup();
    const result = await report(h, [box(), { command: "insert_child", params: { parentId: "3:1", childId: "$box.id", index: 0 } }, broken]);
    expect(result.rolledBack).toBe(true);
    expect(ids(target)).toEqual(["3:2"]);
    expect(target.height).toBe(10);
    expect(ids(card)).toEqual(["1:2", "1:3", "1:4"]);
    expect(created(h)).toEqual([]);
  });

  it("moves inside the same parent and undoes it", async () => {
    const { h, card } = setup();
    const result = await report(h, [box(), { command: "insert_child", params: { parentId: "1:1", childId: "$box.id", index: 0 } }, broken]);
    expect(result.rolledBack).toBe(true);
    expect(ids(card)).toEqual(["1:2", "1:3", "1:4"]);
  });

  it("lands where it was asked when Figma counts the index before taking the node out", async () => {
    const { h, card } = setup();
    const insert = card.insertChild.bind(card);
    card.insertChild = (i: number, c: any) => {
      const at = c.parent === card ? card.children.indexOf(c) : -1;
      insert(at !== -1 && at < i ? i - 1 : i, c);
    };
    await h.run("insert_child", { parentId: "1:1", childId: "1:2", index: 2 });
    expect(ids(card)).toEqual(["1:3", "1:4", "1:2"]);
  });

  it("fails when the node cannot end at the requested index", async () => {
    const { h, card } = setup();
    const insert = card.insertChild.bind(card);
    card.insertChild = (_i: number, c: any) => insert(0, c);
    await expect(h.run("insert_child", { parentId: "1:1", childId: "1:4", index: 2 })).rejects.toThrow(/NOT_APPLIED.*index/s);
  });

  it("moves a created node to a parent on another page and undoes it", async () => {
    const { h, far } = setup();
    const result = await report(h, [box(), { command: "insert_child", params: { parentId: "4:1", childId: "$box.id" } }, broken]);
    expect(result.rolledBack).toBe(true);
    expect(ids(far)).toEqual(["4:2"]);
    expect(created(h)).toEqual([]);
  });

  it("moves a created node into a created parent", async () => {
    const { h, card } = setup();
    const result = await report(h, [
      { ref: "frame", command: "create_frame", params: { parentId: "1:1", x: 0, y: 0, width: 50, height: 50 } },
      box(),
      { command: "insert_child", params: { parentId: "$frame.id", childId: "$box.id" } },
      broken,
    ]);
    expect(result.rolledBack).toBe(true);
    expect(ids(card)).toEqual(["1:2", "1:3", "1:4"]);
  });

  it("undoes the earlier operations when Figma refuses the insertion", async () => {
    const { h, old } = setup();
    const result = await report(h, [
      { command: "rename_node", params: { nodeId: "1:2", name: "Renamed" } },
      box(),
      { command: "insert_child", params: { parentId: "5:1", childId: "$box.id" } },
    ]);
    expect(result).toMatchObject({ failedAt: 2, command: "insert_child", rolledBack: true });
    expect(result.error).toContain("Cannot add children to an instance");
    expect(old.name).toBe("Old");
    expect(created(h)).toEqual([]);
  });

  it("does not say rolledBack when the parent does not go back to its children", async () => {
    const { h, target } = setup();
    const insert = target.insertChild.bind(target);
    target.insertChild = (i: number, c: any) => {
      insert(i, c);
      target.appendChild(h.mk("x:1", "RECTANGLE", { width: 1, height: 1 }));
    };
    const result = await report(h, [box(), { command: "insert_child", params: { parentId: "3:1", childId: "$box.id", index: 0 } }, broken]);
    expect(result.rolledBack).toBe(false);
    expect(result.rollbackErrors.join(" ")).toContain("3:1 children: expected [3:2], found [3:2, x:1]");
  });

  it("does not say rolledBack when the parent size does not come back", async () => {
    const { h, target } = setup();
    const size = { value: 100 };
    Object.defineProperty(target, "width", { get: () => size.value, set() {}, enumerable: true, configurable: true });
    const insert = target.insertChild.bind(target);
    target.insertChild = (i: number, c: any) => { insert(i, c); size.value = 140; };
    const result = await report(h, [box(), { command: "insert_child", params: { parentId: "3:1", childId: "$box.id", index: 0 } }, broken]);
    expect(result.rolledBack).toBe(false);
    expect(result.rollbackErrors.join(" ")).toContain("3:1 width: expected 100, found 140");
  });
});

describe("apply_operations: set_instance_variant", () => {
  it("changes the variant of an instance created in the batch", async () => {
    const { h } = setup();
    const result = await h.run("apply_operations", {
      operations: [instance(), { command: "set_instance_variant", params: { nodeId: "$btn.id", properties: { State: "Hover" } } }],
    });
    const created = h.registry.get(result.results[0].id) as any;
    expect(created.componentProperties.State.value).toBe("Hover");
  });

  it("removes the instance when a later operation fails", async () => {
    const { h, card } = setup();
    const result = await report(h, [instance(), { command: "set_instance_variant", params: { nodeId: "$btn.id", properties: { State: "Hover" } } }, broken]);
    expect(result.rolledBack).toBe(true);
    expect(ids(card)).toEqual(["1:2", "1:3", "1:4"]);
    expect(created(h)).toEqual([]);
  });

  it("removes the instance when the variant does not exist", async () => {
    const { h } = setup();
    const result = await report(h, [instance(), { command: "set_instance_variant", params: { nodeId: "$btn.id", properties: { State: "Nope" } } }]);
    expect(result).toMatchObject({ failedAt: 1, rolledBack: true });
    expect(created(h)).toEqual([]);
  });
});

describe("apply_operations: set_reactions", () => {
  const click = (destinationId: string) => ({ trigger: { type: "ON_CLICK" }, actions: [{ type: "NODE", destinationId, navigation: "NAVIGATE" }] });
  const prepare = () => {
    const s = setup();
    const compA = s.h.registry.get("c:1") as any;
    const create = compA.createInstance;
    compA.createInstance = () => {
      const node = create();
      node.reactions = [];
      node.setReactionsAsync = async (reactions: any[]) => { node.reactions = JSON.parse(JSON.stringify(reactions)); };
      return node;
    };
    return s;
  };

  it("sets reactions on a created node, pointing at a node that exists", async () => {
    const { h } = prepare();
    const result = await h.run("apply_operations", {
      operations: [instance(), { command: "set_reactions", params: { nodeId: "$btn.id", reactions: [click("3:2")] } }],
    });
    const node = h.registry.get(result.results[0].id) as any;
    expect(node.reactions[0].actions[0].destinationId).toBe("3:2");
  });

  it("removes the node when a later operation fails", async () => {
    const { h } = prepare();
    const result = await report(h, [instance(), { command: "set_reactions", params: { nodeId: "$btn.id", reactions: [click("3:2")] } }, broken]);
    expect(result.rolledBack).toBe(true);
    expect(created(h)).toEqual([]);
  });

  it("does not take a destination that Figma left empty as applied", async () => {
    const { h } = prepare();
    const compA = h.registry.get("c:1") as any;
    const create = compA.createInstance;
    compA.createInstance = () => {
      const node = create();
      node.setReactionsAsync = async (reactions: any[]) => {
        node.reactions = JSON.parse(JSON.stringify(reactions));
        node.reactions[0].actions[0].destinationId = null;
      };
      return node;
    };
    const result = await report(h, [instance(), { command: "set_reactions", params: { nodeId: "$btn.id", reactions: [click("3:2")] } }]);
    expect(result.error).toContain("NOT_APPLIED");
    expect(result.error).toContain("destinationId");
    expect(result.rolledBack).toBe(true);
  });
});

describe("apply_operations: replacing a hand-made piece with a component", () => {
  const replace = (withDelete = true) => [
    instance(),
    { command: "insert_child", params: { parentId: "3:1", childId: "$btn.id", index: 0 } },
    { command: "set_instance_variant", params: { nodeId: "$btn.id", properties: { State: "Hover" } } },
    { command: "set_reactions", params: { nodeId: "$btn.id", reactions: [{ trigger: { type: "ON_CLICK" }, actions: [{ type: "NODE", destinationId: "3:2", navigation: "NAVIGATE" }] }] } },
    ...(withDelete ? [{ command: "delete_node", params: { nodeId: "1:2" } }] : []),
  ];
  const prepare = () => {
    const s = setup();
    const compA = s.h.registry.get("c:1") as any;
    const create = compA.createInstance;
    compA.createInstance = () => {
      const node = create();
      node.reactions = [];
      node.setReactionsAsync = async (reactions: any[]) => {
        if (JSON.stringify(reactions).includes('"bad"')) throw new Error("bad destination");
        node.reactions = JSON.parse(JSON.stringify(reactions));
      };
      return node;
    };
    return s;
  };
  const untouched = (s: any) => {
    expect(ids(s.card)).toEqual(["1:2", "1:3", "1:4"]);
    expect(ids(s.target)).toEqual(["3:2"]);
    expect(s.target.height).toBe(10);
    expect(created(s.h)).toEqual([]);
    expect(s.old.x).toBe(5);
  };

  it("does the whole replacement", async () => {
    const s = prepare();
    const result = await s.h.run("apply_operations", { operations: replace(), allowDestructive: true });
    const node = s.h.registry.get(result.results[0].id) as any;
    expect(node.parent).toBe(s.target);
    expect(s.target.children.indexOf(node)).toBe(0);
    expect(node.componentProperties.State.value).toBe("Hover");
    expect(node.reactions).toHaveLength(1);
    expect(s.h.registry.has("1:2")).toBe(false);
  });

  it.each([
    ["the creation", (ops: any[]) => { ops[0].params.componentKey = "missing"; }, 0],
    ["the insertion", (ops: any[]) => { ops[1].params.parentId = "5:1"; }, 1],
    ["the variant", (ops: any[]) => { ops[2].params.properties = { State: "Nope" }; }, 2],
    ["the reactions", (ops: any[]) => { ops[3].params.reactions[0].actions[0].destinationId = "bad"; }, 3],
    ["the deletion", () => {}, 4],
  ])("leaves everything as it was when %s fails", async (_label, breakIt, step) => {
    const s = prepare();
    const operations = replace();
    breakIt(operations);
    if (step === 4) (s.h.registry.get("1:2") as any).remove = () => { throw new Error("cannot delete"); };
    const result = await report(s.h, operations);
    expect(result).toMatchObject({ failedAt: step, rolledBack: true });
    untouched(s);
  });

  it("rejects, and undoes, a deletion that would take what the batch created", async () => {
    const s = prepare();
    const operations = [
      { ref: "box", command: "create_rectangle", params: { parentId: "1:1", x: 0, y: 0, width: 5, height: 5 } },
      { command: "delete_node", params: { nodeId: "1:1" } },
    ];
    const result = await report(s.h, operations);
    expect(result).toMatchObject({ failedAt: 1, rolledBack: true });
    expect(result.error).toContain("separate batch");
    expect(s.h.registry.has("1:1")).toBe(true);
    expect(created(s.h)).toEqual([]);
  });

  it("rejects, and undoes, a deletion of the container a node was moved into", async () => {
    const s = prepare();
    const operations = [
      box(),
      { command: "insert_child", params: { parentId: "3:1", childId: "$box.id" } },
      { command: "delete_node", params: { nodeId: "3:1" } },
    ];
    const result = await report(s.h, operations);
    expect(result).toMatchObject({ failedAt: 2, rolledBack: true });
    expect(s.h.registry.has("3:1")).toBe(true);
    untouched(s);
  });

  it("says what was lost when a second deletion fails after the first one", async () => {
    const s = prepare();
    (s.h.registry.get("1:3") as any).remove = () => { throw new Error("cannot delete"); };
    const operations = [...replace(false), { command: "delete_node", params: { nodeId: "1:2" } }, { command: "delete_node", params: { nodeId: "1:3" } }];
    const result = await report(s.h, operations);
    expect(result).toMatchObject({ failedAt: 5, rolledBack: false, deletedNotRestorable: ["1:2"] });
  });
});

describe("apply_operations: the node a batch modifies must be one it created", () => {
  it.each([
    ["insert_child", (id: string) => ({ command: "insert_child", params: { parentId: "3:1", childId: id } })],
    ["set_reactions", (id: string) => ({ command: "set_reactions", params: { nodeId: id, reactions: [] } })],
    ["set_instance_variant", (id: string) => ({ command: "set_instance_variant", params: { nodeId: id, properties: { State: "Hover" } } })],
  ])("%s refuses $ref.parentId and never deletes the existing parent", async (_label, op) => {
    const { h, card } = setup();
    await expect(h.run("apply_operations", { operations: [box(), op("$box.parentId"), broken] })).rejects.toThrow(/created earlier in the same batch/);
    expect(h.registry.has("1:1")).toBe(true);
    expect(ids(card)).toEqual(["1:2", "1:3", "1:4"]);
    expect(created(h)).toEqual([]);
  });

  it.each(["$box.name", "$box.parentId", "box", "$box.id.x"])("refuses the form %s", async (form) => {
    const { h } = setup();
    await expect(h.run("apply_operations", { operations: [box(), { command: "insert_child", params: { parentId: "3:1", childId: form } }] })).rejects.toThrow(/created earlier in the same batch/);
  });

  it("never deletes an id the batch did not create", async () => {
    const { h, card } = setup();
    const result = await report(h, [
      box(),
      { command: "insert_child", params: { parentId: "3:1", childId: "$box.id" } },
      broken,
    ]);
    expect(result.rolledBack).toBe(true);
    expect(h.registry.has("1:1")).toBe(true);
    expect(ids(card)).toEqual(["1:2", "1:3", "1:4"]);
  });
});

describe("apply_operations: one rollback, then the parents are compared", () => {
  it("says rolledBack for create, rename and insert", async () => {
    const { h } = setup();
    const result = await report(h, [
      box(),
      { command: "rename_node", params: { nodeId: "$box.id", name: "Named" } },
      { command: "insert_child", params: { parentId: "3:1", childId: "$box.id", index: 0 } },
      broken,
    ]);
    expect(result).toMatchObject({ failedAt: 3, rolledBack: true, rollbackErrors: [] });
  });

  it("says rolledBack when two created nodes are reordered in the same parent", async () => {
    const { h, card } = setup();
    const result = await report(h, [
      box("a"),
      box("b"),
      { command: "insert_child", params: { parentId: "1:1", childId: "$b.id", index: 0 } },
      { command: "insert_child", params: { parentId: "1:1", childId: "$a.id", index: 0 } },
      broken,
    ]);
    expect(result).toMatchObject({ rolledBack: true, rollbackErrors: [] });
    expect(ids(card)).toEqual(["1:2", "1:3", "1:4"]);
  });

  it("says what did not come back after a direct creation in an existing parent", async () => {
    const { h, card } = setup();
    const append = card.appendChild.bind(card);
    card.appendChild = (c: any) => { append(c); card.width = 260; };
    const result = await report(h, [box(), broken]);
    expect(result.rolledBack).toBe(false);
    expect(result.rollbackErrors.join(" ")).toContain("1:1 width: expected 200, found 260");
  });

  it("says what did not come back after create and reorder in the same parent", async () => {
    const { h, card } = setup();
    const insert = card.insertChild.bind(card);
    card.insertChild = (i: number, c: any) => { insert(i, c); card.height = 140; };
    const result = await report(h, [box(), { command: "insert_child", params: { parentId: "1:1", childId: "$box.id", index: 0 } }, broken]);
    expect(result.rolledBack).toBe(false);
    expect(result.rollbackErrors.join(" ")).toContain("1:1 height: expected 100, found 140");
  });

  it("says what did not come back in a grandparent", async () => {
    const { h, card } = setup();
    const outer: any = h.mk("6:1", "FRAME", { name: "Outer", x: 0, y: 0, width: 500, height: 400 });
    h.pageA.appendChild(outer);
    outer.appendChild(card);
    const append = card.appendChild.bind(card);
    card.appendChild = (c: any) => { append(c); outer.width = 520; };
    const result = await report(h, [box(), broken]);
    expect(result.rolledBack).toBe(false);
    expect(result.rollbackErrors.join(" ")).toContain("6:1 width: expected 500, found 520");
  });

  it("says what did not come back in a sibling", async () => {
    const { h, card, other } = setup();
    const append = card.appendChild.bind(card);
    card.appendChild = (c: any) => { append(c); other.x = 99; other.width = 33; };
    const result = await report(h, [box(), broken]);
    expect(result.rolledBack).toBe(false);
    expect(result.rollbackErrors.join(" ")).toContain("1:3 x: expected 40, found 99");
    expect(result.rollbackErrors.join(" ")).toContain("1:3 width: expected 20, found 33");
  });

  it("says what did not come back in a sibling of the parent", async () => {
    const { h, card } = setup();
    const neighbour: any = h.mk("6:2", "FRAME", { name: "Neighbour", x: 300, y: 0, width: 50, height: 50 });
    h.pageA.appendChild(neighbour);
    const append = card.appendChild.bind(card);
    card.appendChild = (c: any) => { append(c); neighbour.x = 340; };
    const result = await report(h, [box(), broken]);
    expect(result.rolledBack).toBe(false);
    expect(result.rollbackErrors.join(" ")).toContain("6:2 x: expected 300, found 340");
  });
});

describe("apply_operations: parents that are pages or that arrive by reference", () => {
  it("creates directly in a page that is not loaded and undoes it", async () => {
    const { h } = setup();
    const result = await report(h, [box("a", "0:2"), broken]);
    expect(result).toMatchObject({ failedAt: 1, rolledBack: true, rollbackErrors: [] });
    expect(h.pageB.kids).toEqual([h.registry.get("4:1")]);
  });

  it("creates directly in the current page and keeps the batch working", async () => {
    const { h } = setup();
    const out = await h.run("apply_operations", { operations: [box("a", "0:1"), box("b", "0:2")] });
    expect(out.ok).toBe(true);
    expect(out.results).toHaveLength(2);
    expect(h.pageA.kids.some((n: any) => n.id === out.results[0].id)).toBe(true);
  });

  it("creates in a frame of a page that is not loaded and undoes it", async () => {
    const { h, far } = setup();
    const result = await report(h, [box("a", "4:1"), broken]);
    expect(result).toMatchObject({ rolledBack: true, rollbackErrors: [] });
    expect(ids(far)).toEqual(["4:2"]);
  });

  it("does not read or save the other pages or the document", async () => {
    const { h } = setup();
    const doc: any = h.mk("0:0", "DOCUMENT", { name: "Document" });
    const third: any = h.mk("0:3", "PAGE", { name: "Third" });
    [h.pageA, h.pageB, third].forEach((page: any) => doc.appendChild(page));
    const reads: string[] = [];
    Object.defineProperty(doc, "children", { get: () => { reads.push("0:0"); return doc.kids; } });
    Object.defineProperty(third, "children", { get: () => { reads.push("0:3"); return third.kids; } });
    const result = await report(h, [box("a", "0:1"), broken]);
    expect(result).toMatchObject({ rolledBack: true, rollbackErrors: [] });
    expect(reads).toEqual([]);
  });

  it("says what did not come back in the page that holds the parent", async () => {
    const { h, card } = setup();
    const append = card.appendChild.bind(card);
    card.appendChild = (c: any) => { append(c); h.pageA.appendChild(h.mk("6:9", "RECTANGLE", { x: 0, y: 0, width: 1, height: 1 })); };
    const result = await report(h, [box(), broken]);
    expect(result.rolledBack).toBe(false);
    expect(result.rollbackErrors.join(" ")).toContain("0:1 children");
  });

  it("says rolledBack when the parent comes by reference from an earlier change", async () => {
    const { h, card } = setup();
    const result = await report(h, [
      { ref: "r", command: "resize_node", params: { nodeId: "1:1", width: 300, height: 100 } },
      box("a", "$r.id"),
      broken,
    ]);
    expect(result).toMatchObject({ failedAt: 2, rolledBack: true, rollbackErrors: [] });
    expect(card.width).toBe(200);
    expect(ids(card)).toEqual(["1:2", "1:3", "1:4"]);
  });

  it("follows a reference of a reference to the existing parent", async () => {
    const { h, card } = setup();
    const result = await report(h, [
      { ref: "r", command: "resize_node", params: { nodeId: "1:1", width: 300, height: 100 } },
      { ref: "s", command: "rename_node", params: { nodeId: "$r.id", name: "Renamed" } },
      box("a", "$s.id"),
      broken,
    ]);
    expect(result).toMatchObject({ failedAt: 3, rolledBack: true, rollbackErrors: [] });
    expect(card.width).toBe(200);
    expect(card.name).toBe("Card");
  });

  it("does not save a node the batch created, even when a later parent points at it", async () => {
    const { h } = setup();
    const result = await report(h, [box("a"), box("b", "$a.id"), broken]);
    expect(result).toMatchObject({ rolledBack: true, rollbackErrors: [] });
    expect(result.message).not.toContain("no longer exists");
  });

  it("still reports a parent that does not go back when it comes by reference", async () => {
    const { h, card, other } = setup();
    const append = card.appendChild.bind(card);
    card.appendChild = (c: any) => { append(c); other.x = 99; };
    const result = await report(h, [
      { ref: "r", command: "rename_node", params: { nodeId: "1:1", name: "Renamed" } },
      box("a", "$r.id"),
      broken,
    ]);
    expect(result.rolledBack).toBe(false);
    expect(result.rollbackErrors.join(" ")).toContain("1:3 x: expected 40, found 99");
  });
});
