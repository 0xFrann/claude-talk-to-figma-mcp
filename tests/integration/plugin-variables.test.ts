/**
 * Plugin-side tests for the token system handlers in src/claude_mcp_plugin/code.js:
 * aliases, modes, scopes/codeSyntax, text style bindings, bound-variable reads.
 * The `figma` global is an in-memory fake (tests/helpers/plugin-sandbox.ts).
 */
import { createPluginSandbox } from "../helpers/plugin-sandbox";

const GRAY_100 = { r: 0.96, g: 0.96, b: 0.96, a: 1 };
const GRAY_900 = { r: 0.1, g: 0.1, b: 0.1, a: 1 };

async function primitivesAndSemantic() {
  const sb = createPluginSandbox();
  const gray100 = await sb.run("set_variable", { collectionName: "Primitives", name: "gray/100", resolvedType: "COLOR", value: GRAY_100 });
  const gray900 = await sb.run("set_variable", { collectionName: "Primitives", name: "gray/900", resolvedType: "COLOR", value: GRAY_900 });
  const space2 = await sb.run("set_variable", { collectionName: "Primitives", name: "space/2", resolvedType: "FLOAT", value: 8 });
  const semantic = await sb.run("create_variable_collection", { name: "Semantic", modes: ["Claro", "Oscuro"] });
  return { sb, gray100, gray900, space2, semantic };
}

describe("variable-alias: set_variable with aliases", () => {
  it("creates a semantic variable as an alias of a primitive by name (aliasOf)", async () => {
    const { sb, gray100, semantic } = await primitivesAndSemantic();
    const res = await sb.run("set_variable", { collectionName: "Semantic", name: "color/surface", aliasOf: "gray/100" });

    expect(res.created).toBe(true);
    expect(res.resolvedType).toBe("COLOR"); // inferred from the alias target
    expect(res.aliasOf).toEqual({ id: gray100.variableId, name: "gray/100" });
    const v = sb.variables.find((x) => x.id === res.variableId)!;
    expect(v.valuesByMode[semantic.defaultModeId]).toEqual({ type: "VARIABLE_ALIAS", id: gray100.variableId });
  });

  it("sets a different alias per mode by modeName (Claro / Oscuro)", async () => {
    const { sb, gray100, gray900, semantic } = await primitivesAndSemantic();
    await sb.run("set_variable", { collectionName: "Semantic", name: "color/surface", aliasOf: gray100.variableId, modeName: "Claro" });
    const res = await sb.run("set_variable", { collectionName: "Semantic", name: "color/surface", aliasOf: gray900.variableId, modeName: "Oscuro" });

    expect(res.created).toBe(false);
    expect(res.modeName).toBe("Oscuro");
    const v = sb.variables.find((x) => x.id === res.variableId)!;
    const [claro, oscuro] = semantic.modes;
    expect(v.valuesByMode[claro.modeId].id).toBe(gray100.variableId);
    expect(v.valuesByMode[oscuro.modeId].id).toBe(gray900.variableId);
  });

  it("accepts a {type: VARIABLE_ALIAS, id} value, also as a JSON string", async () => {
    const { sb, space2 } = await primitivesAndSemantic();
    const res = await sb.run("set_variable", {
      collectionName: "Semantic",
      name: "spacing/control-gap",
      resolvedType: "FLOAT",
      value: JSON.stringify({ type: "VARIABLE_ALIAS", id: space2.variableId }),
    });
    expect(res.aliasOf.name).toBe("space/2");
  });

  it("re-links an existing variable holding a raw value to an alias via variableId", async () => {
    const { sb, gray100 } = await primitivesAndSemantic();
    const raw = await sb.run("set_variable", { collectionName: "Semantic", name: "color/surface", resolvedType: "COLOR", value: GRAY_100 });
    const res = await sb.run("set_variable", { variableId: raw.variableId, aliasOf: "gray/100", modeName: "Claro" });
    expect(res.variableId).toBe(raw.variableId);
    expect(res.value).toEqual({ type: "VARIABLE_ALIAS", id: gray100.variableId });
  });

  it("rejects an alias to a variable of another type", async () => {
    const { sb } = await primitivesAndSemantic();
    await expect(
      sb.run("set_variable", { collectionName: "Semantic", name: "color/surface", resolvedType: "COLOR", aliasOf: "space/2" })
    ).rejects.toThrow(/Alias type mismatch/);
  });

  it("rejects alias cycles and self-aliases", async () => {
    const { sb } = await primitivesAndSemantic();
    const a = await sb.run("set_variable", { collectionName: "Semantic", name: "a", aliasOf: "gray/100" });
    const b = await sb.run("set_variable", { collectionName: "Semantic", name: "b", aliasOf: a.variableId });
    await expect(sb.run("set_variable", { variableId: a.variableId, aliasOf: b.variableId })).rejects.toThrow(/Alias cycle/);
    await expect(sb.run("set_variable", { variableId: a.variableId, aliasOf: a.variableId })).rejects.toThrow(/cannot alias itself/);
  });

  it("reports ambiguous alias names and resolves them with aliasCollectionName", async () => {
    const { sb, gray100 } = await primitivesAndSemantic();
    await sb.run("set_variable", { collectionName: "Other", name: "gray/100", resolvedType: "COLOR", value: GRAY_900 });
    await expect(sb.run("set_variable", { collectionName: "Semantic", name: "x", aliasOf: "gray/100" })).rejects.toThrow(/ambiguous/);
    const res = await sb.run("set_variable", { collectionName: "Semantic", name: "x", aliasOf: "gray/100", aliasCollectionName: "Primitives" });
    expect(res.aliasOf.id).toBe(gray100.variableId);
  });

  it("keeps the old raw-value behaviour", async () => {
    const sb = createPluginSandbox();
    const res = await sb.run("set_variable", { collectionName: "P", name: "n", resolvedType: "FLOAT", value: "12" });
    expect(res.value).toBe(12);
    await expect(sb.run("set_variable", { collectionName: "P", name: "c", resolvedType: "COLOR", value: 3 })).rejects.toThrow(
      /Expected COLOR/
    );
    await expect(sb.run("set_variable", { collectionName: "P", name: "m", resolvedType: "FLOAT" })).rejects.toThrow(/Missing value/);
  });

  it("errors on an unknown modeName with the list of modes", async () => {
    const { sb } = await primitivesAndSemantic();
    await expect(
      sb.run("set_variable", { collectionName: "Semantic", name: "y", aliasOf: "gray/100", modeName: "Dark" })
    ).rejects.toThrow(/Available modes: Claro, Oscuro/);
  });
});

describe("variable-modes: create_variable_collection / set_variable_mode", () => {
  it("creates a collection whose first mode is renamed and others added", async () => {
    const sb = createPluginSandbox();
    const res = await sb.run("create_variable_collection", { name: "Semantic", modes: ["Claro", "Oscuro"] });
    expect(res.modes.map((m: any) => m.name)).toEqual(["Claro", "Oscuro"]);
    expect(res.defaultModeId).toBe(res.modes[0].modeId);
  });

  it("refuses to create a duplicate collection", async () => {
    const sb = createPluginSandbox();
    await sb.run("create_variable_collection", { name: "Semantic" });
    await expect(sb.run("create_variable_collection", { name: "Semantic" })).rejects.toThrow(/already exists/);
  });

  it("renames Mode 1 to Claro and adds Oscuro by collection name", async () => {
    const sb = createPluginSandbox();
    await sb.run("set_variable", { collectionName: "Semantic", name: "x", resolvedType: "FLOAT", value: 1 });
    const renamed = await sb.run("set_variable_mode", { collectionName: "Semantic", action: "rename", modeName: "Mode 1", newName: "Claro" });
    expect(renamed.modes.map((m: any) => m.name)).toEqual(["Claro"]);
    const added = await sb.run("set_variable_mode", { collectionName: "Semantic", action: "add", newName: "Oscuro" });
    expect(added.modes.map((m: any) => m.name)).toEqual(["Claro", "Oscuro"]);
    expect(added.modeId).toBe(added.modes[1].modeId);
  });

  it("removes a mode but never the last one", async () => {
    const sb = createPluginSandbox();
    const c = await sb.run("create_variable_collection", { name: "S", modes: ["A", "B"] });
    const removed = await sb.run("set_variable_mode", { collectionId: c.id, action: "remove", modeName: "B" });
    expect(removed.modes.map((m: any) => m.name)).toEqual(["A"]);
    await expect(sb.run("set_variable_mode", { collectionId: c.id, action: "remove", modeName: "A" })).rejects.toThrow(/only mode/);
  });

  it("surfaces Figma's plan limit on addMode", async () => {
    const sb = createPluginSandbox({ maxModes: 1 });
    await sb.run("create_variable_collection", { name: "S" });
    await expect(sb.run("set_variable_mode", { collectionName: "S", action: "add", newName: "Oscuro" })).rejects.toThrow(
      /Limited to 1 modes only.*plan/
    );
  });

  it("rejects duplicate mode names and unknown actions", async () => {
    const sb = createPluginSandbox();
    await sb.run("create_variable_collection", { name: "S", modes: ["Claro"] });
    await expect(sb.run("set_variable_mode", { collectionName: "S", action: "add", newName: "Claro" })).rejects.toThrow(/already exists/);
    await expect(sb.run("set_variable_mode", { collectionName: "S", action: "copy" })).rejects.toThrow(/Invalid action/);
  });
});

describe("variable-scopes: description, scopes, hiddenFromPublishing, codeSyntax", () => {
  it("sets all metadata together with the value", async () => {
    const sb = createPluginSandbox();
    const res = await sb.run("set_variable", {
      collectionName: "Primitives",
      name: "gray/100",
      resolvedType: "COLOR",
      value: GRAY_100,
      description: "Lightest gray",
      scopes: ["FRAME_FILL", "SHAPE_FILL"],
      hiddenFromPublishing: true,
      codeSyntax: { WEB: "var(--gray-100)" },
    });
    expect(res.metadataChanged).toEqual(["description", "scopes", "hiddenFromPublishing", "codeSyntax"]);
    const v = sb.variables[0];
    expect(v.description).toBe("Lightest gray");
    expect(v.scopes).toEqual(["FRAME_FILL", "SHAPE_FILL"]);
    expect(v.hiddenFromPublishing).toBe(true);
    expect(v.codeSyntax).toEqual({ WEB: "var(--gray-100)" });
  });

  it("updates only metadata on an existing variable (no value needed) and removes codeSyntax with null", async () => {
    const sb = createPluginSandbox();
    const created = await sb.run("set_variable", {
      collectionName: "P", name: "space/2", resolvedType: "FLOAT", value: 8, codeSyntax: { WEB: "var(--space-2)", iOS: "space2" },
    });
    await sb.run("set_variable", { variableId: created.variableId, scopes: ["GAP"], codeSyntax: { iOS: null } });
    const v = sb.variables[0];
    expect(v.valuesByMode[sb.collections[0].defaultModeId]).toBe(8);
    expect(v.scopes).toEqual(["GAP"]);
    expect(v.codeSyntax).toEqual({ WEB: "var(--space-2)" });
  });

  it("validates scope combinations, scope names, BOOLEAN and platforms", async () => {
    const sb = createPluginSandbox();
    const base = { collectionName: "P", resolvedType: "FLOAT", value: 1 };
    await expect(sb.run("set_variable", { ...base, name: "a", scopes: ["ALL_SCOPES", "GAP"] })).rejects.toThrow(/ALL_SCOPES/);
    await expect(sb.run("set_variable", { ...base, name: "b", scopes: ["ALL_FILLS", "FRAME_FILL"] })).rejects.toThrow(/ALL_FILLS/);
    await expect(sb.run("set_variable", { ...base, name: "c", scopes: ["PADDING"] })).rejects.toThrow(/Invalid scopes: PADDING/);
    await expect(
      sb.run("set_variable", { collectionName: "P", name: "d", resolvedType: "BOOLEAN", value: true, scopes: ["ALL_SCOPES"] })
    ).rejects.toThrow(/BOOLEAN/);
    await expect(sb.run("set_variable", { ...base, name: "e", codeSyntax: { CSS: "x" } })).rejects.toThrow(/Invalid codeSyntax platform/);
  });
});

describe("read-bound-variables: get_variables and get_node_info", () => {
  it("get_variables returns alias values with the target name and the metadata", async () => {
    const { sb, gray100, semantic } = await primitivesAndSemantic();
    await sb.run("set_variable", {
      collectionName: "Semantic", name: "color/surface", aliasOf: "gray/100", codeSyntax: { WEB: "var(--color-surface)" },
    });
    const res = await sb.run("get_variables", { collectionName: "Semantic" });

    expect(res.collections).toHaveLength(1);
    const col = res.collections[0];
    expect(col.defaultModeId).toBe(semantic.defaultModeId);
    const surface = col.variables[0];
    expect(surface.valuesByMode[semantic.defaultModeId]).toEqual({
      type: "VARIABLE_ALIAS",
      id: gray100.variableId,
      name: "gray/100",
      collectionName: "Primitives",
      resolvedType: "COLOR",
    });
    expect(surface.codeSyntax).toEqual({ WEB: "var(--color-surface)" });
    expect(surface.scopes).toEqual(["ALL_SCOPES"]);
    expect(surface.description).toBe("");
  });

  it("get_variables without filters still returns every collection", async () => {
    const { sb } = await primitivesAndSemantic();
    const res = await sb.run("get_variables");
    expect(res.collections.map((c: any) => c.name)).toEqual(["Primitives", "Semantic"]);
  });

  it("get_node_info returns boundVariables with variable names, also inside fills", async () => {
    const { sb, gray100, space2 } = await primitivesAndSemantic();
    sb.addNode("1:1");
    await sb.run("apply_variable_to_node", { nodeId: "1:1", variableId: gray100.variableId, field: "fills/0/color" });
    await sb.run("apply_variable_to_node", { nodeId: "1:1", variableId: space2.variableId, field: "itemSpacing" });

    const info = await sb.run("get_node_info", { nodeId: "1:1" });
    expect(info.boundVariables.itemSpacing).toMatchObject({ id: space2.variableId, name: "space/2", collectionName: "Primitives" });
    expect(info.fills[0].boundVariables.color).toMatchObject({ id: gray100.variableId, name: "gray/100" });

    const many = await sb.run("get_nodes_info", { nodeIds: ["1:1"] });
    expect(many[0].document.boundVariables.itemSpacing.name).toBe("space/2");
  });
});

describe("opacity-variable: apply_variable_to_node FLOAT fields", () => {
  it.each([
    "opacity", "itemSpacing", "counterAxisSpacing", "paddingLeft", "cornerRadius", "topLeftRadius",
    "strokeWeight", "width", "height", "minWidth",
  ])("binds a FLOAT variable to %s", async (field) => {
    const sb = createPluginSandbox();
    const v = await sb.run("set_variable", { collectionName: "P", name: "n", resolvedType: "FLOAT", value: 45 });
    const node = sb.addNode("2:1");
    const res = await sb.run("apply_variable_to_node", { nodeId: "2:1", variableId: v.variableId, field });
    expect(res.boundFields).toEqual([field]);
    expect(node.boundVariables[field]).toEqual({ type: "VARIABLE_ALIAS", id: v.variableId });
  });

  it("expands padding shorthands to the four sides", async () => {
    const sb = createPluginSandbox();
    const v = await sb.run("set_variable", { collectionName: "P", name: "space/4", resolvedType: "FLOAT", value: 16 });
    const node = sb.addNode("2:2");
    const res = await sb.run("apply_variable_to_node", { nodeId: "2:2", variableId: "space/4", field: "padding" });
    expect(res.boundFields).toEqual(["paddingLeft", "paddingRight", "paddingTop", "paddingBottom"]);
    expect(Object.keys(node.boundVariables).sort()).toEqual(["paddingBottom", "paddingLeft", "paddingRight", "paddingTop"]);
    expect(node.boundVariables.paddingTop.id).toBe(v.variableId);
  });

  it("rejects wrong variable types and unknown fields", async () => {
    const sb = createPluginSandbox();
    const color = await sb.run("set_variable", { collectionName: "P", name: "c", resolvedType: "COLOR", value: GRAY_100 });
    const num = await sb.run("set_variable", { collectionName: "P", name: "n", resolvedType: "FLOAT", value: 1 });
    sb.addNode("2:3");
    await expect(sb.run("apply_variable_to_node", { nodeId: "2:3", variableId: color.variableId, field: "opacity" })).rejects.toThrow(
      /needs a FLOAT variable/
    );
    await expect(sb.run("apply_variable_to_node", { nodeId: "2:3", variableId: num.variableId, field: "fills/0/color" })).rejects.toThrow(
      /needs a COLOR variable/
    );
    await expect(sb.run("apply_variable_to_node", { nodeId: "2:3", variableId: num.variableId, field: "rotation" })).rejects.toThrow(
      /cannot be bound/
    );
  });
});

async function typographyTokens(sb: ReturnType<typeof createPluginSandbox>) {
  const ids: Record<string, string> = {};
  const add = async (name: string, resolvedType: string, value: any) => {
    ids[name] = (await sb.run("set_variable", { collectionName: "Primitives", name, resolvedType, value })).variableId;
  };
  await add("font/family/sans", "STRING", "Inter");
  await add("font/weight/semibold", "FLOAT", 600);
  await add("font/style/semibold", "STRING", "Semi Bold");
  await add("font/size/md", "FLOAT", 16);
  await add("font/line-height/md", "FLOAT", 24);
  await add("font/letter-spacing/tight", "FLOAT", -0.2);
  await add("font/paragraph-spacing/md", "FLOAT", 8);
  return ids;
}

describe("text-style-bind-variables", () => {
  it("bind_text_style_variables binds every typography field of an existing style by name", async () => {
    const sb = createPluginSandbox();
    const ids = await typographyTokens(sb);
    const style = sb.figma.createTextStyle();
    style.name = "Body/Regular";

    const res = await sb.run("bind_text_style_variables", {
      styleName: "Body/Regular",
      bindings: {
        fontSize: "font/size/md",
        fontFamily: "font/family/sans",
        fontWeight: ids["font/weight/semibold"],
        lineHeight: "font/line-height/md",
        letterSpacing: "font/letter-spacing/tight",
        paragraphSpacing: "font/paragraph-spacing/md",
      },
    });

    // fontFamily is bound first so the family exists before size/weight changes.
    expect(res.bound.map((b: any) => b.field)).toEqual([
      "fontFamily", "fontWeight", "fontSize", "lineHeight", "letterSpacing", "paragraphSpacing",
    ]);
    expect(style.boundVariables.fontSize).toEqual({ type: "VARIABLE_ALIAS", id: ids["font/size/md"] });
    expect(res.boundVariables.lineHeight.name).toBe("font/line-height/md");
    // current font plus the font the variables resolve to were loaded
    expect(sb.loadedFonts).toEqual(expect.arrayContaining(["Inter Regular", "Inter SemiBold"]));
  });

  it("follows aliases to find fonts to load, and unbinds with null", async () => {
    const sb = createPluginSandbox();
    const ids = await typographyTokens(sb);
    await sb.run("set_variable", { collectionName: "Semantic", name: "type/body/family", aliasOf: "font/family/sans" });
    await sb.run("set_variable", { collectionName: "Semantic", name: "type/body/style", aliasOf: "font/style/semibold" });
    const style = sb.figma.createTextStyle();
    style.name = "Body/Strong";

    await sb.run("bind_text_style_variables", {
      styleId: style.id,
      bindings: { fontFamily: "type/body/family", fontStyle: "type/body/style", fontSize: ids["font/size/md"] },
    });
    expect(sb.loadedFonts).toContain("Inter Semi Bold");

    await sb.run("bind_text_style_variables", { styleId: style.id, bindings: { fontSize: null } });
    expect(style.boundVariables.fontSize).toBeUndefined();
    expect(style.boundVariables.fontFamily).toBeDefined();
  });

  it("warns (does not fail) when a resolved font combination is missing, fails if the current font is missing", async () => {
    const sb = createPluginSandbox({ availableFonts: ["Inter Regular"] });
    await typographyTokens(sb);
    const style = sb.figma.createTextStyle();
    const res = await sb.run("bind_text_style_variables", { styleId: style.id, bindings: { fontWeight: "font/weight/semibold" } });
    expect(res.warnings).toEqual(["Font not available: Inter SemiBold"]);

    style.fontName = { family: "Nope", style: "Regular" };
    await expect(
      sb.run("bind_text_style_variables", { styleId: style.id, bindings: { fontSize: "font/size/md" } })
    ).rejects.toThrow(/Could not load font Nope Regular/);
  });

  it("rejects wrong types and unknown fields", async () => {
    const sb = createPluginSandbox();
    await typographyTokens(sb);
    const style = sb.figma.createTextStyle();
    await expect(
      sb.run("bind_text_style_variables", { styleId: style.id, bindings: { fontFamily: "font/size/md" } })
    ).rejects.toThrow(/needs a STRING variable/);
    await expect(
      sb.run("bind_text_style_variables", { styleId: style.id, bindings: { textCase: "font/size/md" } })
    ).rejects.toThrow(/cannot be bound on a text style/);
    await expect(sb.run("bind_text_style_variables", { styleName: "Missing", bindings: {} })).rejects.toThrow(/not found/);
  });

  it("create_text_style binds variables right after creating the style", async () => {
    const sb = createPluginSandbox();
    const ids = await typographyTokens(sb);
    const res = await sb.run("create_text_style", {
      name: "Heading/H1",
      fontFamily: "Inter",
      fontStyle: "Regular",
      fontSize: 16,
      paragraphSpacing: 4,
      variables: { fontSize: "font/size/md", lineHeight: "font/line-height/md" },
    });
    expect(res.bound.map((b: any) => b.variableName)).toEqual(["font/size/md", "font/line-height/md"]);
    const style = sb.textStyles.find((s) => s.id === res.id)!;
    expect(style.paragraphSpacing).toBe(4);
    expect(style.boundVariables.lineHeight.id).toBe(ids["font/line-height/md"]);
  });
});

describe("read-text-style-lineheight: get_styles", () => {
  it("returns full text style props and named bound variables", async () => {
    const sb = createPluginSandbox();
    await typographyTokens(sb);
    await sb.run("create_text_style", {
      name: "Body/Regular", fontFamily: "Inter", fontSize: 14, lineHeight: 20, lineHeightUnit: "PIXELS",
      letterSpacing: 2, letterSpacingUnit: "PERCENT", variables: { fontSize: "font/size/md" },
    });
    const res = await sb.run("get_styles");
    const t = res.texts[0];
    expect(t).toMatchObject({
      name: "Body/Regular",
      fontName: { family: "Inter", style: "Regular" },
      lineHeight: { value: 20, unit: "PIXELS" },
      letterSpacing: { value: 2, unit: "PERCENT" },
      paragraphSpacing: 0,
      textCase: "ORIGINAL",
    });
    expect(t.boundVariables.fontSize).toMatchObject({ name: "font/size/md", collectionName: "Primitives" });
  });
});
