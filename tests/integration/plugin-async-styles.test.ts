import { createHarness } from "../helpers/plugin-harness";

function syncSetterThrows(node: any, prop: string) {
  let value: any = "";
  Object.defineProperty(node, prop, {
    get: () => value,
    set: () => { throw new Error(`Cannot call with documentAccess: dynamic-page. Use ${prop}Async`); },
    configurable: true,
  });
  return (v: any) => { value = v; };
}

describe("plugin: dynamic-page style setters", () => {
  it("set_effect_style_id uses setEffectStyleIdAsync (sync setter would throw)", async () => {
    const h = createHarness();
    h.figma.getLocalEffectStylesAsync = async () => [{ id: "S:1", name: "shadow" }];
    const n = h.mk("1:1", "FRAME", { effects: [] });
    const store = syncSetterThrows(n, "effectStyleId");
    n.setEffectStyleIdAsync = jest.fn(async (id: string) => { store(id); });
    const r = await h.run("set_effect_style_id", { nodeId: "1:1", effectStyleId: "S:1" });
    expect(n.setEffectStyleIdAsync).toHaveBeenCalledWith("S:1");
    expect(r.effectStyleId).toBe("S:1");
  });

  it("set_effect_style_id falls back to the sync setter when no async one exists", async () => {
    const h = createHarness();
    h.figma.getLocalEffectStylesAsync = async () => [{ id: "S:1", name: "shadow" }];
    const n = h.mk("1:1", "FRAME", { effects: [], effectStyleId: "" });
    const r = await h.run("set_effect_style_id", { nodeId: "1:1", effectStyleId: "S:1" });
    expect(n.effectStyleId).toBe("S:1");
    expect(r.effectStyleId).toBe("S:1");
  });

  it("set_effect_style_id rejects an unknown style id", async () => {
    const h = createHarness();
    h.figma.getLocalEffectStylesAsync = async () => [];
    h.mk("1:1", "FRAME", { effects: [], effectStyleId: "" });
    await expect(h.run("set_effect_style_id", { nodeId: "1:1", effectStyleId: "S:9" })).rejects.toThrow(/not found/);
  });

  it("set_text_style_id uses setTextStyleIdAsync", async () => {
    const h = createHarness();
    h.figma.getLocalTextStylesAsync = async () => [{ id: "T:1", key: "k", name: "body" }];
    h.figma.loadFontAsync = async () => {};
    const n = h.mk("1:1", "TEXT", { fontName: { family: "Inter", style: "Regular" } });
    const store = syncSetterThrows(n, "textStyleId");
    n.setTextStyleIdAsync = jest.fn(async (id: string) => { store(id); });
    const r = await h.run("set_text_style_id", { nodeId: "1:1", textStyleId: "T:1" });
    expect(n.setTextStyleIdAsync).toHaveBeenCalledWith("T:1");
    expect(r.textStyleId).toBe("T:1");
  });
});
