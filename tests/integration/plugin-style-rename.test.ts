/**
 * Plugin-side tests for renaming in place: set_variable with variableId + name,
 * rename_style and get_style_consumers (CAPABILITY-GAPS: variable-rename,
 * style-rename, style-consumers). The `figma` global is an in-memory fake.
 */
import { createPluginSandbox } from "../helpers/plugin-sandbox";

describe("variable-rename: set_variable with variableId and a new name", () => {
  it("renames the variable in place, keeping its id and value", async () => {
    const sb = createPluginSandbox();
    const created = await sb.run("set_variable", { collectionName: "Semantic", name: "size/screen", resolvedType: "FLOAT", value: 1440 });
    const res = await sb.run("set_variable", { variableId: created.variableId, name: "layout/screen" });

    expect(res.variableId).toBe(created.variableId);
    expect(res.metadataChanged).toContain("name");
    const v = sb.variables.find((x) => x.id === created.variableId)!;
    expect(v.name).toBe("layout/screen");
    expect(Object.values(v.valuesByMode)).toEqual([1440]);
    expect(sb.variables).toHaveLength(1);
  });

  it("still requires a value when nothing changes", async () => {
    const sb = createPluginSandbox();
    const created = await sb.run("set_variable", { collectionName: "P", name: "n", resolvedType: "FLOAT", value: 1 });
    await expect(sb.run("set_variable", { variableId: created.variableId, name: "n" })).rejects.toThrow(/Missing value/);
  });
});

describe("style-rename / style-consumers", () => {
  async function withStyle() {
    const sb = createPluginSandbox();
    const style = await sb.run("create_text_style", { name: "Body/Bold", fontFamily: "Inter", fontSize: 14 });
    return { sb, style };
  }

  it("rename_style renames by id and reports the old name", async () => {
    const { sb, style } = await withStyle();
    const res = await sb.run("rename_style", { styleId: style.id, name: "Body/Semibold" });
    expect(res).toMatchObject({ id: style.id, oldName: "Body/Bold", name: "Body/Semibold", type: "TEXT" });
    expect(sb.textStyles[0].name).toBe("Body/Semibold");
  });

  it("rename_style rejects missing params and unknown ids", async () => {
    const { sb, style } = await withStyle();
    await expect(sb.run("rename_style", { name: "x" })).rejects.toThrow(/Missing styleId/);
    await expect(sb.run("rename_style", { styleId: style.id })).rejects.toThrow(/Missing name/);
    await expect(sb.run("rename_style", { styleId: "S:nope", name: "x" })).rejects.toThrow(/Style not found/);
  });

  it("get_style_consumers lists nodes with their page, capped by limit", async () => {
    const { sb, style } = await withStyle();
    const page = { id: "0:1", name: "Page 1", type: "PAGE", parent: null };
    const frame = { id: "1:1", name: "Card", type: "FRAME", parent: page };
    const texts = [1, 2, 3].map((i) => ({ id: `1:${i + 1}`, name: `Label ${i}`, type: "TEXT", parent: frame }));
    (sb.textStyles[0] as any).getStyleConsumersAsync = async () => texts.map((node) => ({ node, fields: ["text"] }));

    const res = await sb.run("get_style_consumers", { styleId: style.id, limit: 2 });
    expect(res.count).toBe(3);
    expect(res.consumers).toHaveLength(2);
    expect(res.consumers[0]).toEqual({ id: "1:2", name: "Label 1", type: "TEXT", page: { id: "0:1", name: "Page 1" }, fields: ["text"] });
  });
});
