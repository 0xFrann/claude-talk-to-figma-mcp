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

describe("plugin: get_design_context review fixes", () => {
  const color = { name: "bg", codeSyntax: { WEB: "--x-bg" }, resolveForConsumer: () => ({ value: { r: 0, g: 0, b: 0 } }) };
  const paint = { type: "SOLID", opacity: 0.5, boundVariables: { color: { id: "v:bg" } } };

  function harness() {
    const h = createHarness();
    h.figma.variables = { getVariableByIdAsync: async () => color };
    return h;
  }

  it("uses the node's mode, paint opacity, side strokes and icon colors", async () => {
    const h = harness();
    const root = h.mk("1:0", "FRAME", { fills: [paint], boundVariables: { strokeTopWeight: { id: "v:bg" } } });
    const icon = h.mk("1:1", "FRAME", { exportAsync: async () => "<svg/>" });
    icon.appendChild(h.mk("1:2", "VECTOR", { fills: [{ ...paint, opacity: 1 }] }));
    root.appendChild(icon);
    const result = await h.run("get_design_context", { nodeId: "1:0" });
    expect(result.tree.tokens.background).toBe("color-mix(in srgb, var(--x-bg, #000000) 50%, transparent)");
    expect(result.tree.tokens["border-top-width"]).toContain("--x-bg");
    expect(result.tree.children[0].iconTokens).toEqual({ fill: "var(--x-bg, #000000)" });
  });

  it("stays small with 20,000 layers and a 3 MB icon", async () => {
    const h = harness();
    const root = h.mk("1:0", "FRAME");
    root.appendChild(h.mk("1:1", "VECTOR", { exportAsync: async () => "x".repeat(3 * 1024 * 1024) }));
    for (let i = 0; i < 20000; i++) root.appendChild(h.mk(`2:${i}`, "RECTANGLE"));
    const result = await h.run("get_design_context", { nodeId: "1:0" });
    expect(JSON.stringify(result).length).toBeLessThan(56 * 1024);
    expect(result.truncated).toBe(true);
    expect(result.tree.childCount).toBe(20001);
    expect(result.tree.children[0].assetOmitted).toBeGreaterThan(3000000);
  });

  it("degrades a layer whose export or CSS fails", async () => {
    const h = harness();
    const root = h.mk("1:0", "FRAME");
    const fail = async () => { throw new Error("nope"); };
    root.appendChild(h.mk("1:1", "VECTOR", { exportAsync: fail }));
    root.appendChild(h.mk("1:2", "RECTANGLE", { getCSSAsync: fail }));
    const result = await h.run("get_design_context", { nodeId: "1:0" });
    expect(result.warnings).toEqual(["1:1: SVG export failed: nope", "1:2: CSS unavailable: nope"]);
    expect(result.tree.children).toHaveLength(2);
  });
});

describe("plugin: get_design_context css variables", () => {
  it("wraps bare custom properties in var() like tokens do", async () => {
    const h = createHarness();
    h.mk("1:0", "FRAME", {
      getCSSAsync: async () => ({
        gap: "--x-gap",
        padding: "--x-a --x-b",
        width: "calc(--x-w * 2)",
        background: "var(--x-bg, #fff)",
        color: "var( --x-c)",
        "font-family": "Foo--Bar",
      }),
    });
    const result = await h.run("get_design_context", { nodeId: "1:0" });
    expect(result.tree.css).toEqual({
      gap: "var(--x-gap)",
      padding: "var(--x-a) var(--x-b)",
      width: "calc(var(--x-w) * 2)",
      background: "var(--x-bg, #fff)",
      color: "var( --x-c)",
      "font-family": "Foo--Bar",
    });
  });
});
