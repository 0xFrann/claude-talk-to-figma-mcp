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
