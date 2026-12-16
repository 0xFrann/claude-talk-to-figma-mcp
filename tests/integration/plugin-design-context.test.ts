import { createHarness } from "../helpers/plugin-harness";

function setup() {
  const h = createHarness();
  const variables: Record<string, any> = {
    "v:accent": { name: "color/accent", codeSyntax: { WEB: "var(--x-color-accent)" }, variableCollectionId: "c", valuesByMode: { m: { type: "VARIABLE_ALIAS", id: "v:gray" } } },
    "v:gray": { name: "gray/900", codeSyntax: {}, variableCollectionId: "c", valuesByMode: { m: { r: 0, g: 0, b: 0 } } },
    "v:gap": { name: "spacing/gap", codeSyntax: { WEB: "--x-gap" }, variableCollectionId: "c", valuesByMode: { m: 6 } },
    "v:raw": { name: "size/odd", codeSyntax: {}, variableCollectionId: "c", valuesByMode: { m: 13 } },
  };
  h.figma.variables = {
    getVariableByIdAsync: async (id: string) => variables[id] ?? null,
    getVariableCollectionByIdAsync: async () => ({ defaultModeId: "m" }),
  };
  h.figma.getStyleByIdAsync = async () => ({ name: "Label/Medium" });
  const set = h.mk("9:0", "COMPONENT_SET", { name: "Button", key: "set-key" });
  const main = h.mk("9:1", "COMPONENT", { name: "variant=primary" });
  set.appendChild(main);
  const root = h.mk("1:0", "INSTANCE", {
    getMainComponentAsync: async () => main,
    componentProperties: { variant: { value: "primary" }, "Label#1:0": { value: "Go" } },
    fills: [{ type: "SOLID", boundVariables: { color: { id: "v:accent" } } }],
    boundVariables: { itemSpacing: { id: "v:gap" }, height: { id: "v:raw" } },
    getCSSAsync: async () => ({ display: "flex" }),
  });
  root.appendChild(h.mk("1:1", "TEXT", { characters: "Go", textStyleId: "S:1" }));
  root.appendChild(h.mk("1:2", "VECTOR", { exportAsync: async () => "<svg/>" }));
  root.appendChild(h.mk("1:3", "FRAME", { visible: false }));
  return h;
}

describe("plugin: get_design_context", () => {
  it("maps variables to var() with fallbacks and describes components", async () => {
    const h = setup();
    const result = await h.run("get_design_context", { nodeId: "1:0" });
    expect(result.tree.css).toEqual({ display: "flex" });
    expect(result.tree.tokens).toEqual({
      background: "var(--x-color-accent, #000000)",
      gap: "var(--x-gap, 6px)",
      height: "13px",
    });
    expect(result.variables).toEqual({ "var(--x-color-accent)": "#000000", "var(--x-gap)": "6px" });
    expect(result.unmapped).toEqual(["size/odd"]);
    expect(result.tree.component).toEqual({ name: "Button", key: "set-key", props: { variant: "primary", Label: "Go" } });
    expect(result.tree.children.map((c: any) => c.id)).toEqual(["1:1", "1:2"]);
    expect(result.tree.children[0]).toMatchObject({ text: "Go", textStyle: "Label/Medium" });
    expect(result.assets).toEqual({ "1:2": "<svg/>" });
    expect(result.truncated).toBe(false);
  });

  it("stops at the requested depth and says so", async () => {
    const h = setup();
    const result = await h.run("get_design_context", { nodeId: "1:0", depth: 0 });
    expect(result.tree.childCount).toBe(2);
    expect(result.truncated).toBe(true);
  });

  it("refuses a page", async () => {
    const h = setup();
    await expect(h.run("get_design_context", { nodeId: "0:1" })).rejects.toThrow(/not a page/);
  });
});
