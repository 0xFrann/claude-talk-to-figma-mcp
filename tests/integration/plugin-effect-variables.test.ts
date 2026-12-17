import { createPluginSandbox } from "../helpers/plugin-sandbox";

const BLACK = { r: 0, g: 0, b: 0, a: 0.5 };

function setup() {
  const sb = createPluginSandbox();
  const collection = sb.figma.variables.createVariableCollection("Tokens");
  const make = (name: string, type: string, value: unknown) => {
    const v = sb.figma.variables.createVariable(name, collection, type);
    v.setValueForMode(collection.defaultModeId, value);
    return v;
  };
  const color = make("color/shadow", "COLOR", { r: 1, g: 0, b: 0, a: 0.2 });
  const size = make("size/blur", "FLOAT", 12);
  const node = sb.addNode("1:1");
  return { sb, color, size, node };
}

const shadow = (variables: Record<string, string>) => ({
  type: "DROP_SHADOW", color: BLACK, offset: { x: 0, y: 4 }, radius: 8, spread: 1, variables,
});

describe("plugin: effect values bound to variables", () => {
  it("binds every field of a shadow and keeps the loose ones", async () => {
    const { sb, color, size, node } = setup();
    const res = await sb.run("set_effects", {
      nodeId: "1:1",
      effects: [shadow({ color: "color/shadow", radius: size.id, spread: size.id, offsetX: size.id }), shadow({ offsetY: size.id })],
    });
    expect(Object.keys(node.effects[0].boundVariables)).toEqual(["color", "radius", "spread", "offsetX"]);
    expect(node.effects[0]).toMatchObject({ radius: 12, offset: { x: 12, y: 4 } });
    expect(node.effects[1]).toMatchObject({ radius: 8, offset: { x: 0, y: 12 } });
    expect(res.applied["effects.0.boundVariables.color"]).toBe(color.id);
    expect(res.applied["effects.1.boundVariables.offsetY"]).toBe(size.id);
    expect(res.bindings).toHaveLength(5);
  });

  it("keeps a loose spread when another field is bound, on a node and on a style", async () => {
    const { sb, size, node } = setup();
    await sb.run("set_effects", { nodeId: "1:1", effects: [shadow({ color: "color/shadow" }), shadow({ radius: size.id })] });
    expect(node.effects[0].spread).toBe(1);
    expect(node.effects[1].spread).toBe(1);
    await sb.run("create_effect_style", { name: "Ring", effects: [shadow({ radius: size.id })] });
    expect(sb.effectStyles[0].effects[0].spread).toBe(1);
  });

  it("keeps a loose spread when update_effect_style binds another field", async () => {
    const { sb, color, size } = setup();
    const style = await sb.run("create_effect_style", { name: "Shadow/M", effects: [shadow({})] });
    await sb.run("update_effect_style", { styleId: style.id, effects: [shadow({ color: color.id, radius: size.id })] });
    expect(sb.effectStyles[0].effects[0]).toMatchObject({ spread: 1, radius: 12 });
  });

  it("keeps a loose spread of 0", async () => {
    const { sb, size, node } = setup();
    await sb.run("set_effects", { nodeId: "1:1", effects: [{ ...shadow({ radius: size.id }), spread: 0 }] });
    expect(node.effects[0].spread).toBe(0);
  });

  it("keeps the spread and the other axis when only one offset axis is bound", async () => {
    const { sb, size, node } = setup();
    await sb.run("set_effects", { nodeId: "1:1", effects: [shadow({ offsetX: size.id })] });
    expect(node.effects[0]).toMatchObject({ spread: 1, radius: 8, offset: { x: 12, y: 4 } });
    await sb.run("set_effects", { nodeId: "1:1", effects: [shadow({ offsetY: size.id })] });
    expect(node.effects[0]).toMatchObject({ spread: 1, offset: { x: 0, y: 12 } });
  });

  it("rewrites what it read keeping the loose spread and the bindings", async () => {
    const { sb, size, node } = setup();
    await sb.run("set_effects", { nodeId: "1:1", effects: [shadow({ color: "color/shadow", radius: size.id })] });
    const again = JSON.parse(JSON.stringify(node.effects));
    await sb.run("set_effects", { nodeId: "1:1", effects: again });
    expect(node.effects[0].spread).toBe(1);
    expect(Object.keys(node.effects[0].boundVariables)).toEqual(["color", "radius"]);
  });

  it("binds only the radius of a blur", async () => {
    const { sb, size, node } = setup();
    await sb.run("set_effects", { nodeId: "1:1", effects: [{ type: "LAYER_BLUR", variables: { radius: size.id } }] });
    expect(node.effects[0].boundVariables.radius.id).toBe(size.id);
    await expect(
      sb.run("set_effects", { nodeId: "1:1", effects: [{ type: "LAYER_BLUR", variables: { spread: size.id } }] })
    ).rejects.toThrow('cannot bind "spread". Bindable fields: radius');
  });

  it("rejects a variable of the wrong type and writes nothing", async () => {
    const { sb, color, size, node } = setup();
    node.effects = [{ type: "LAYER_BLUR", radius: 3 }];
    await expect(
      sb.run("set_effects", { nodeId: "1:1", effects: [shadow({ radius: size.id }), shadow({ color: size.id })] })
    ).rejects.toThrow('Effect 1 (DROP_SHADOW): field "color" needs a COLOR variable, "size/blur" is FLOAT');
    await expect(sb.run("set_effects", { nodeId: "1:1", effects: [shadow({ radius: color.id })] })).rejects.toThrow("needs a FLOAT variable");
    await expect(sb.run("create_effect_style", { name: "Bad", effects: [shadow({ radius: "nope" })] })).rejects.toThrow("Variable not found: nope");
    expect(node.effects).toEqual([{ type: "LAYER_BLUR", radius: 3 }]);
    expect(sb.effectStyles).toHaveLength(0);
  });

  it("restores the effects and the style when Figma drops a binding", async () => {
    const { sb, size, node } = setup();
    node.effects = [{ type: "LAYER_BLUR", radius: 3 }];
    node.effectStyleId = "S:old";
    sb.figma.variables.setBoundVariableForEffect = (effect: unknown) => effect;
    await expect(
      sb.run("set_effects", { nodeId: "1:1", effects: [shadow({ spread: size.id })] })
    ).rejects.toThrow(/NOT_APPLIED.*boundVariables\.spread.*Nothing was changed/);
    expect(node.effects).toEqual([{ type: "LAYER_BLUR", radius: 3 }]);
    expect(node.effectStyleId).toBe("S:old");
    await expect(sb.run("create_effect_style", { name: "Bad", effects: [shadow({ radius: size.id })] })).rejects.toThrow("NOT_APPLIED");
    expect(sb.effectStyles).toHaveLength(0);
  });

  it("edits a style keeping its id, and reads its variables by name", async () => {
    const { sb, color } = setup();
    const style = await sb.run("create_effect_style", { name: "Shadow/M", effects: [shadow({})] });
    const res = await sb.run("update_effect_style", { styleId: style.id, effects: [shadow({ color: color.id })] });
    expect(res.id).toBe(style.id);
    expect(sb.effectStyles).toHaveLength(1);
    const read = await sb.run("get_styles");
    expect(read.effects[0].effects[0].boundVariables.color).toMatchObject({ id: color.id, name: "color/shadow", collectionName: "Tokens" });
  });

  it("refuses to edit a missing, non-effect or library style", async () => {
    const { sb } = setup();
    const text = sb.figma.createTextStyle();
    const remote = sb.figma.createEffectStyle();
    remote.remote = true;
    await expect(sb.run("update_effect_style", { styleId: "S:404", effects: [] })).rejects.toThrow("Style not found");
    await expect(sb.run("update_effect_style", { styleId: text.id, effects: [] })).rejects.toThrow("not an EFFECT style");
    await expect(sb.run("update_effect_style", { styleId: remote.id, effects: [] })).rejects.toThrow("comes from a library");
  });

  it("says which style set_effects detached the node from, also in a batch", async () => {
    const { sb, node } = setup();
    const style = await sb.run("create_effect_style", { name: "Shadow/M", effects: [shadow({})] });
    await node.setEffectStyleIdAsync(style.id);
    const res = await sb.run("set_effects", { nodeId: "1:1", effects: [shadow({})] });
    expect(res.detachedStyleId).toBe(style.id);
    expect((await sb.run("set_effects", { nodeId: "1:1", effects: [] })).detachedStyleId).toBeUndefined();
    await node.setEffectStyleIdAsync(style.id);
    const batch = await sb.run("apply_operations", { operations: [{ command: "set_effects", params: { nodeId: "1:1", effects: [] } }] });
    expect(batch.results[0].detachedStyleId).toBe(style.id);
  });

  it("nodes follow a style that is edited", async () => {
    const { sb, color, node } = setup();
    const style = await sb.run("create_effect_style", { name: "Shadow/M", effects: [shadow({})] });
    await node.setEffectStyleIdAsync(style.id);
    await sb.run("update_effect_style", { styleId: style.id, effects: [shadow({ color: color.id })] });
    expect(node.effectStyleId).toBe(style.id);
    expect(node.effects[0].boundVariables.color.id).toBe(color.id);
  });

  it.each(["set_effects", "update_effect_style"])("%s keeps the bindings that are read and sent back", async (command) => {
    const { sb, color, size } = setup();
    const effects = [shadow({ color: color.id, radius: size.id }), shadow({ offsetX: size.id })];
    const style = await sb.run("create_effect_style", { name: "Shadow/M", effects });
    const target = command === "set_effects" ? { nodeId: "1:1" } : { styleId: style.id };
    if (command === "set_effects") await sb.run(command, { ...target, effects });
    const read = async () =>
      command === "set_effects" ? (await sb.run("get_node_info", { nodeId: "1:1" })).effects : (await sb.run("get_styles")).effects[0].effects;
    const current = await read();
    current[0].spread = 3;
    const res = await sb.run(command, { ...target, effects: current });
    expect(res.unbound).toEqual([]);
    expect(res.bindings).toHaveLength(3);

    const edited = await read();
    edited[0].radius = 2;
    const replaced = await sb.run(command, { ...target, effects: edited });
    expect(replaced.unbound).toEqual([{ index: 0, field: "radius", variableId: size.id, variableName: "size/blur" }]);
    const after = await read();
    expect(after[0].radius).toBe(2);
    expect(Object.keys(after[0].boundVariables)).toEqual(["color"]);
    expect(after[1].boundVariables.offsetX.id).toBe(size.id);

    after[1].variables = { offsetX: null };
    const released = await sb.run(command, { ...target, effects: after });
    expect(released.unbound.map((u: any) => u.field)).toEqual(["offsetX"]);
    const plain = await sb.run(command, { ...target, effects: [shadow({})] });
    expect(plain.unbound).toEqual([{ index: 0, field: "color", variableId: color.id, variableName: "color/shadow" }]);
  });

  it("removes a style that fails after it was created", async () => {
    const { sb } = setup();
    const create = sb.figma.createEffectStyle;
    sb.figma.createEffectStyle = () => {
      const style = create();
      Object.defineProperty(style, "name", { get: () => "", set: () => { throw new Error("bad name"); } });
      return style;
    };
    await expect(sb.run("create_effect_style", { name: "X", effects: [] })).rejects.toThrow("bad name");
    await expect(sb.run("create_effect_style", { effects: [] })).rejects.toThrow("Missing name parameter");
    const batch = { operations: [{ command: "create_effect_style", params: { name: "X", effects: [] } }] };
    await expect(sb.run("apply_operations", batch)).rejects.toThrow('"rolledBack":true');
    expect(sb.effectStyles).toHaveLength(0);

    sb.figma.createEffectStyle = () => {
      const style = create();
      Object.defineProperty(style, "name", { get: () => "", set: () => {} });
      style.remove = () => { throw new Error("locked"); };
      return style;
    };
    await expect(sb.run("apply_operations", batch)).rejects.toThrow('"rolledBack":false');
  });

  it("keeps a progressive blur or refuses to flatten it unasked", async () => {
    const { sb, node } = setup();
    const blur = { type: "LAYER_BLUR", blurType: "PROGRESSIVE", radius: 8, startRadius: 0, startOffset: { x: 0, y: 0 }, endOffset: { x: 0, y: 1 } };
    node.effects = [blur];
    await expect(sb.run("set_effects", { nodeId: "1:1", effects: [{ type: "LAYER_BLUR", radius: 4 }] })).rejects.toThrow("current blur is progressive");
    await sb.run("set_effects", { nodeId: "1:1", effects: [{ ...blur, radius: 4 }] });
    expect(node.effects[0]).toMatchObject({ ...blur, radius: 4 });
    await sb.run("set_effects", { nodeId: "1:1", effects: [{ type: "LAYER_BLUR", blurType: "NORMAL", radius: 4 }] });
    expect(node.effects[0].blurType).toBe("NORMAL");
  });

  it("caps the effects get_styles returns and says so", async () => {
    const { sb } = setup();
    for (let i = 0; i < 101; i++) await sb.run("create_effect_style", { name: `S${i}`, effects: [] });
    const all = await sb.run("get_styles");
    expect(all.truncated).toBe(true);
    expect(all.effects).toHaveLength(101);
    expect(all.effects[100].effects).toBeUndefined();
    const one = await sb.run("get_styles", { effectStyleIds: [all.effects[100].id] });
    expect(one.truncated).toBeUndefined();
    expect(one.effects[100].effects).toEqual([]);
  });

  it.each(["set_effects", "update_effect_style"])("%s still succeeds when a dropped variable cannot be read", async (command) => {
    const { sb, color, node } = setup();
    const style = await sb.run("create_effect_style", { name: "Shadow/M", effects: [shadow({ color: color.id })] });
    const target = command === "set_effects" ? { nodeId: "1:1" } : { styleId: style.id };
    if (command === "set_effects") await sb.run(command, { ...target, effects: [shadow({ color: color.id })] });
    sb.figma.variables.getVariableByIdAsync = async () => {
      throw new Error("unavailable");
    };
    const res = await sb.run(command, { ...target, effects: [shadow({})] });
    expect(res.unbound).toEqual([{ index: 0, field: "color", variableId: color.id, variableName: null }]);
    const written = command === "set_effects" ? node.effects : sb.effectStyles[0].effects;
    expect(written[0].boundVariables).toBeUndefined();
  });

  it("names the effect style ids get_styles does not have", async () => {
    const { sb } = setup();
    const style = await sb.run("create_effect_style", { name: "Shadow/M", effects: [] });
    const text = sb.figma.createTextStyle();
    const res = await sb.run("get_styles", { effectStyleIds: [style.id, "S:404", text.id] });
    expect(res.effectStyleIdsNotFound).toEqual(["S:404", text.id]);
    expect((await sb.run("get_styles", { effectStyleIds: [style.id] })).effectStyleIdsNotFound).toBeUndefined();
  });

  it("explains a name Figma did not keep, without the spread hint", async () => {
    const { sb } = setup();
    const create = sb.figma.createEffectStyle;
    sb.figma.createEffectStyle = () => {
      const style = create();
      Object.defineProperty(style, "name", { get: () => "Other", set: () => {} });
      return style;
    };
    const error: Error = await sb.run("create_effect_style", { name: "X", effects: [] }).catch((e: Error) => e);
    expect(error.message).toContain("did not keep the style name");
    expect(error.message).not.toContain("spread");
    expect(sb.effectStyles).toHaveLength(0);
  });

  it("rolls back to the variables that were bound before", async () => {
    const { sb, color, size, node } = setup();
    const style = await sb.run("create_effect_style", { name: "Shadow/M", effects: [shadow({ color: color.id })] });
    await sb.run("set_effects", { nodeId: "1:1", effects: [shadow({ radius: size.id })] });
    const nodeBefore = node.effects;
    const styleBefore = sb.effectStyles[0].effects;
    const operations = [
      { command: "set_effects", params: { nodeId: "1:1", effects: [shadow({})] } },
      { command: "update_effect_style", params: { styleId: style.id, effects: [shadow({})] } },
      { command: "set_effects", params: { nodeId: "1:1", effects: [shadow({ color: size.id })] } },
    ];
    await expect(sb.run("apply_operations", { operations })).rejects.toThrow('"rolledBack":true');
    expect(node.effects).toEqual(nodeBefore);
    expect(sb.effectStyles[0].effects).toEqual(styleBefore);
  });

  it("works in apply_operations with references to a new variable, and rolls back", async () => {
    const { sb, color, node } = setup();
    node.effects = [{ type: "LAYER_BLUR", radius: 3 }];
    node.effectStyleId = "S:old";
    const style = await sb.run("create_effect_style", { name: "Shadow/M", effects: [shadow({})] });
    const before = JSON.parse(JSON.stringify(sb.effectStyles[0].effects));
    const operations = [
      { ref: "blur", command: "set_variable", params: { collectionName: "Tokens", name: "size/new", resolvedType: "FLOAT", value: 6 } },
      { command: "set_effects", params: { nodeId: "1:1", effects: [shadow({ radius: "$blur.id" })] } },
      { command: "update_effect_style", params: { styleId: style.id, effects: [shadow({ color: color.id })] } },
      { command: "create_effect_style", params: { name: "Focus", effects: [shadow({ color: color.id })] } },
    ];
    const ok = await sb.run("apply_operations", { operations });
    expect(ok.results[1].applied["effects.0.boundVariables.radius"]).toBe(ok.results[0].id);
    expect(ok.results[2].applied["effects.0.boundVariables.color"]).toBe(color.id);

    node.effects = [{ type: "LAYER_BLUR", radius: 3 }];
    node.effectStyleId = "S:old";
    sb.effectStyles[0].effects = before;
    const failing = operations.concat([{ command: "set_effects", params: { nodeId: "1:1", effects: [shadow({ color: "$blur.id" })] } }]);
    await expect(sb.run("apply_operations", { operations: failing })).rejects.toThrow('"rolledBack":true');
    expect(node.effects).toEqual([{ type: "LAYER_BLUR", radius: 3 }]);
    expect(node.effectStyleId).toBe("S:old");
    expect(sb.effectStyles[0].effects).toEqual(before);
    expect(sb.effectStyles.map((s) => s.name)).toEqual(["Shadow/M", "Focus"]);
  });
});
