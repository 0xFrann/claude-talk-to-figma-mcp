import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHarness, MockNode } from "../helpers/plugin-harness";
import { registerVariableTools } from "../../src/talk_to_figma_mcp/tools/variable-tools";

jest.mock("../../src/talk_to_figma_mcp/utils/websocket", () => ({ sendCommandToFigma: jest.fn().mockResolvedValue({}) }));

const FILE = "templatefile0000000000";
const OTHER_FILE = "designfile000000000000";
const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });

/** A file with two collections: "Old" (unused: V:1 color, V:2 size) and "Theme" (V:3), two pages and no uses. */
function file(options: Parameters<typeof createHarness>[0] = {}, fileKey = FILE) {
  const h = createHarness(options);
  const collections: any[] = [];
  const variables: any[] = [];
  const styles: Record<string, any[]> = { Paint: [], Text: [], Effect: [], Grid: [] };
  const drop = (list: any[], one: any) => { if (list.includes(one)) list.splice(list.indexOf(one), 1); };
  const collection = (id: string, name: string, extra: any = {}) => {
    const c: any = {
      id, name, key: `key-${id}`, remote: false, isExtension: false, variableIds: [],
      modes: [{ modeId: `${id}-light`, name: "Light" }, { modeId: `${id}-dark`, name: "Dark" }],
      getPublishStatusAsync: async () => "UNPUBLISHED",
      remove() {
        variables.filter((v) => v.variableCollectionId === id).forEach((v) => drop(variables, v));
        drop(collections, c);
      },
      ...extra,
    };
    collections.push(c);
    return c;
  };
  const variable = (id: string, name: string, owner: any, value: any = 1) => {
    const v: any = {
      id, name, key: `key-${id}`, remote: false, resolvedType: "FLOAT", variableCollectionId: owner.id,
      valuesByMode: { [owner.modes[0].modeId]: value },
      remove() { drop(variables, v); drop(owner.variableIds, id); },
    };
    owner.variableIds.push(id);
    variables.push(v);
    return v;
  };
  const old = collection("C:1", "Old");
  const theme = collection("C:2", "Theme");
  variable("V:1", "old/color", old);
  variable("V:2", "old/size", old);
  variable("V:3", "theme/size", theme);
  h.figma.fileKey = fileKey;
  h.figma.root.name = "Untitled";
  h.figma.variables = {
    getLocalVariableCollectionsAsync: async () => collections.slice(),
    getLocalVariablesAsync: async () => variables.slice(),
    getVariableCollectionByIdAsync: async (id: string) => collections.find((c) => c.id === id) ?? null,
    getVariableByIdAsync: async (id: string) => variables.find((v) => v.id === id) ?? null,
  };
  for (const kind of Object.keys(styles)) h.figma[`getLocal${kind}StylesAsync`] = async () => styles[kind].slice();
  const node = (page: MockNode, id: string, type: string, props: any = {}) => {
    const n = h.mk(id, type, props);
    page.appendChild(n);
    return n;
  };
  const run = (params: any = {}) => h.run("delete_variables", { fileKey, collections: [{ id: "C:1", name: "Old" }], ...params }) as Promise<any>;
  const names = () => ({ collections: collections.map((c) => c.name), variables: variables.map((v) => v.name) });
  return { ...h, collections, variables, styles, collection, variable, old, theme, node, run, names };
}

const ALL = { collections: ["Old", "Theme"], variables: ["old/color", "old/size", "theme/size"] };

describe("plugin: delete_variables", () => {
  it("only reports unless dryRun is exactly false", async () => {
    for (const dryRun of [undefined, true, "false", 0, null]) {
      const f = file();
      const r = await f.run({ dryRun });
      expect(r).toMatchObject({
        dryRun: true, canDelete: true, refusedBecause: null, inUse: false, complete: true,
        file: { fileKey: FILE, name: "Untitled" },
        target: {
          collections: [{ id: "C:1", name: "Old", variables: 2, publishStatus: "UNPUBLISHED", modes: [{ modeId: "C:1-light", name: "Light" }, { modeId: "C:1-dark", name: "Dark" }] }],
          variableCount: 2,
          variables: [["V:1", "old/color", "FLOAT", "C:1", 0], ["V:2", "old/size", "FLOAT", "C:1", 0]],
        },
        checked: { pages: 2, pagesInFile: 2 },
        before: { collections: 2, variables: 3 },
      });
      expect(f.names()).toEqual(ALL);
    }
  });

  it("deletes an unused collection and gives the counts read again", async () => {
    const f = file();
    const r = await f.run({ dryRun: false });
    expect(r).toMatchObject({ deleted: { collections: 1, variables: 2 }, before: { collections: 2, variables: 3 }, after: { collections: 1, variables: 1 }, leftWithoutVariable: [] });
    expect(r.notVisible).toMatch(/Other files.*not checked/);
    expect(f.names()).toEqual({ collections: ["Theme"], variables: ["theme/size"] });
  });

  it("deletes single variables and keeps their collection", async () => {
    const f = file();
    const r = await f.run({ collections: undefined, variables: [{ id: "V:1", name: "old/color" }], dryRun: false });
    expect(r.deleted).toEqual({ collections: 0, variables: 1 });
    expect(f.names()).toEqual({ collections: ["Old", "Theme"], variables: ["old/size", "theme/size"] });
  });

  it("deletes nothing in another file with the same collection name and id", async () => {
    const design = file({}, OTHER_FILE);
    await expect(design.run({ fileKey: FILE, dryRun: false })).rejects.toThrow(/WRONG_FILE: this command is for file templatefile/);
    expect(design.names()).toEqual(ALL);
    const unknown = file();
    unknown.figma.fileKey = undefined;
    await expect(unknown.run({ dryRun: false })).rejects.toThrow(/WRONG_FILE/);
    await expect(file().run({ fileKey: undefined })).rejects.toThrow("Missing fileKey parameter");
  });

  it("deletes nothing if one id or name does not match, and says which", async () => {
    const f = file();
    const wrong = f.run({
      collections: [{ id: "C:1", name: "Old" }, { id: "C:2", name: "Old" }, { id: "C:9", name: "Gone" }],
      variables: [{ id: "V:3", name: "theme/Size" }], dryRun: false, allowInUse: true,
    });
    await expect(wrong).rejects.toThrow(/NOT_MATCHED: nothing was deleted.*C:2 is named "Theme" here, not "Old".*C:9 \("Gone"\) is not in this file.*V:3 is named "theme\/size" here/);
    await expect(f.run({ collections: [{ id: "C:1" }], dryRun: false })).rejects.toThrow(/Missing id or name in collections\[0\]/);
    await expect(f.run({ collections: [] })).rejects.toThrow("Missing collections or variables");
    expect(f.names()).toEqual(ALL);
    expect(f.pageB.loaded).toBe(false);
  });

  it("refuses library collections, and collections that extend or are extended", async () => {
    const f = file();
    f.figma.variables.getVariableCollectionByIdAsync = async (id: string) => ({ id, name: "Kit", remote: true });
    await expect(f.run({ collections: [{ id: "C:lib/1", name: "Kit" }], dryRun: false })).rejects.toThrow(/NOT_MATCHED.*"Kit".*comes from a library/);
    f.collection("C:3", "Brand", { isExtension: true, parentVariableCollectionId: "C:1", rootVariableCollectionId: "C:1" });
    await expect(f.run({ dryRun: false, allowInUse: true })).rejects.toThrow(/is extended by "Brand"/);
    await expect(f.run({ collections: [{ id: "C:3", name: "Brand" }], dryRun: false })).rejects.toThrow(/extends another collection/);
    expect(f.variables).toHaveLength(3);
  });

  type File = ReturnType<typeof file>;
  // Figma's layers have their properties on the prototype.
  const newer = (node: MockNode, field: string, get: () => unknown) =>
    Object.setPrototypeOf(node, Object.create(Object.getPrototypeOf(node), { [field]: { get } }));
  const paint: any = { type: "SOLID", boundVariables: { color: alias("V:1") } };
  const uses: [string, (f: File) => void, any][] = [
    ["a layer deep on a page that is not loaded", (f) => {
      const frame = f.node(f.pageB, "2:1", "FRAME");
      frame.appendChild(f.mk("2:2", "RECTANGLE", { name: "Box", boundVariables: { width: alias("V:2") } }));
    }, { kind: "layer", id: "2:2", name: "Box", type: "RECTANGLE", page: "Other", uses: [{ field: "width", variable: "old/size" }] }],
    ["a fill", (f) => f.node(f.pageA, "1:1", "FRAME", { fills: [paint], boundVariables: { fills: [alias("V:1")] } }), { id: "1:1", uses: [{ field: "fills", variable: "old/color" }] }],
    ["a gradient stop", (f) => f.node(f.pageA, "1:1", "FRAME", { strokes: [{ type: "GRADIENT_LINEAR", gradientStops: [{ boundVariables: { color: alias("V:1") } }] }] }), { uses: [{ field: "strokes" }] }],
    ["a range of a text", (f) => f.node(f.pageA, "1:1", "TEXT", { fills: Symbol("mixed"), getStyledTextSegments: () => [{ fills: [] }, { fills: [paint] }] }), { type: "TEXT", uses: [{ field: "fills" }] }],
    ["the canvas color of a page", (f) => { f.pageB.backgrounds = [paint]; }, { kind: "page", id: "0:2", uses: [{ field: "backgrounds", variable: "old/color" }] }],
    ["the underline color of a text", (f) => f.node(f.pageA, "1:1", "TEXT", { textDecorationColor: { value: paint }, getStyledTextSegments: () => [] }), { uses: [{ field: "textDecorationColor" }] }],
    ["the underline color of a range", (f) => f.node(f.pageA, "1:1", "TEXT", { textDecorationColor: Symbol("mixed"), getStyledTextSegments: (fields: string[]) => [fields.includes("textDecorationColor") ? { textDecorationColor: { value: paint } } : {}] }), { uses: [{ field: "textDecorationColor" }] }],
    ["a range of a text on a path", (f) => f.node(f.pageA, "1:1", "TEXT_PATH", { fills: Symbol("mixed"), vectorNetwork: { regions: [] }, getStyledTextSegments: () => [{ fills: [paint] }] }), { type: "TEXT_PATH", uses: [{ field: "fills" }] }],
    ["the fill of a table cell", (f) => f.node(f.pageA, "1:1", "TABLE", { numRows: 1, numColumns: 2, cellAt: (_r: number, c: number) => ({ fills: c ? [paint] : [] }) }), { type: "TABLE", uses: [{ field: "fills" }] }],
    ["the text of a table cell", (f) => f.node(f.pageA, "1:1", "TABLE", { numRows: 2, numColumns: 1, cellAt: (row: number) => ({ fills: [], text: { fills: row ? [paint] : [], getStyledTextSegments: () => [] } }) }), { type: "TABLE", uses: [{ field: "fills" }] }],
    ["a range of the text of a sticky", (f) => f.node(f.pageA, "1:1", "STICKY", { fills: [], text: { fills: Symbol("mixed"), getStyledTextSegments: () => [{ fills: [paint] }] } }), { type: "STICKY" }],
    ["the text of a shape", (f) => f.node(f.pageA, "1:1", "SHAPE_WITH_TEXT", { text: { fills: [paint], getStyledTextSegments: () => [] } }), { type: "SHAPE_WITH_TEXT" }],
    ["the label of a connector", (f) => f.node(f.pageA, "1:1", "CONNECTOR", { textBackground: { fills: [paint] } }), { type: "CONNECTOR" }],
    ["a property newer than the tool", (f) => newer(f.node(f.pageA, "1:1", "FRAME"), "glow", () => ({ by: { 1: "VariableID:key-V:1/2:3" } })), { uses: [{ field: "glow", variable: "old/color" }] }],
    ["a region of a vector", (f) => f.node(f.pageA, "1:1", "VECTOR", { fills: Symbol("mixed"), vectorNetwork: { regions: [{ fills: [paint] }] } }), { uses: [{ field: "fills" }] }],
    ["a layer inside an instance", (f) => {
      const instance = f.node(f.pageA, "1:1", "INSTANCE");
      instance.appendChild(f.mk("I1:1;5:5", "FRAME", { boundVariables: { itemSpacing: alias("V:2") } }));
    }, { id: "I1:1;5:5" }],
    ["a property of an instance", (f) => f.node(f.pageA, "1:1", "INSTANCE", { componentProperties: { "Label#1": { type: "TEXT", value: "a", boundVariables: { value: alias("V:1") } } } }), { uses: [{ field: "componentProperties" }] }],
    ["a property definition of a component", (f) => f.node(f.pageA, "1:1", "COMPONENT", { componentPropertyDefinitions: { "Label#1": { type: "TEXT", boundVariables: { defaultValue: alias("V:1") } } } }), { uses: [{ field: "componentPropertyDefinitions" }] }],
    ["a prototype action", (f) => f.node(f.pageA, "1:1", "FRAME", { reactions: [{ actions: [{ type: "CONDITIONAL", conditionalBlocks: [{ actions: [{ type: "SET_VARIABLE", variableId: "V:1" }] }] }] }] }), { uses: [{ field: "reactions", variable: "old/color" }] }],
    ["a prototype action that sets the mode", (f) => f.node(f.pageA, "1:1", "FRAME", { reactions: [{ actions: [{ type: "SET_VARIABLE_MODE", variableCollectionId: "C:1" }] }] }), { uses: [{ field: "reactions", collection: "Old" }] }],
    ["an explicit mode on a layer", (f) => f.node(f.pageA, "1:1", "FRAME", { explicitVariableModes: { "C:1": "C:1-dark" } }), { uses: [{ field: "explicitVariableModes", collection: "Old", mode: "Dark" }] }],
    ["an explicit mode on a page", (f) => { f.pageB.explicitVariableModes = { "C:1": "C:1-dark" }; }, { kind: "page", id: "0:2", uses: [{ field: "explicitVariableModes" }] }],
    ["a style", (f) => { f.styles.Paint.push({ id: "S:1", name: "Brand", type: "PAINT", paints: [paint] }); }, { kind: "style", id: "S:1", name: "Brand", uses: [{ field: "paints" }] }],
    ["a text style", (f) => { f.styles.Text.push({ id: "S:2", name: "Body", type: "TEXT", boundVariables: { fontSize: alias("V:2") } }); }, { kind: "style", id: "S:2", uses: [{ field: "fontSize", variable: "old/size" }] }],
    ["an alias from another collection", (f) => { f.variable("V:4", "theme/alias", f.theme, alias("V:1")); }, { kind: "variable", id: "V:4", name: "theme/alias", collection: "Theme", uses: [{ field: "alias", variable: "old/color" }] }],
    ["a color with the opacity of a variable", (f) => { f.variable("V:4", "theme/alias", f.theme, { color: { r: 0, g: 0, b: 0 }, opacity: alias("V:2") }); }, { kind: "variable", id: "V:4" }],
    ["an override in an extended collection of another one", (f) => { f.collection("C:3", "Brand", { parentVariableCollectionId: "C:2", variableOverrides: { "V:3": { m: alias("V:2") } } }); }, { kind: "collection", id: "C:3" }],
    ["a layer that came from a library and names the variable by key", (f) => f.node(f.pageA, "1:1", "INSTANCE", { boundVariables: { width: alias("VariableID:key-V:2/9:9") } }), { uses: [{ variable: "old/size" }] }],
  ];

  it.each(uses)("refuses when it is used by %s", async (_what, use, expected) => {
    const f = file();
    use(f);
    const before = f.names();
    const dry = await f.run();
    expect(dry).toMatchObject({ canDelete: false, refusedBecause: expect.stringMatching(/^IN_USE: 1 /), inUse: true });
    expect(dry.uses).toHaveLength(1);
    expect(dry.uses[0]).toMatchObject(expected);
    await expect(f.run({ dryRun: false })).rejects.toThrow(/^IN_USE: .*Nothing was deleted/);
    expect(f.names()).toEqual(before);

    const r = await f.run({ dryRun: false, allowInUse: true });
    expect(r.leftWithoutVariable).toEqual(dry.uses);
    expect(f.collections.map((c) => c.name)).not.toContain("Old");
  });

  it("does not count aliases inside what is deleted, nor the modes of a collection that stays", async () => {
    const f = file();
    f.variables[0].valuesByMode = { m: alias("V:2") };
    f.node(f.pageA, "1:1", "FRAME", { explicitVariableModes: { "C:1": "C:1-dark", "C:2": "C:2-dark" }, boundVariables: { width: alias("V:3") } });
    const both = [{ id: "V:1", name: "old/color" }, { id: "V:2", name: "old/size" }];
    expect(await f.run({ collections: undefined, variables: both })).toMatchObject({ inUse: false, canDelete: true });
    // V:1 stays and points to V:2
    expect(await f.run({ collections: undefined, variables: [both[1]] })).toMatchObject({ inUse: true, users: { variables: 1 } });
  });

  it("refuses, also with allowInUse, when a page or a layer could not be read", async () => {
    const broken: [string, (f: File) => void][] = [
      ['page "Other"', (f) => { f.pageB.loadAsync = async () => { throw "Unable to establish connection to Figma after 10 seconds"; }; }],
      ["fills of FRAME 1:1", (f) => { Object.defineProperty(f.node(f.pageA, "1:1", "FRAME"), "fills", { get() { throw new Error("cannot read"); } }); }],
      ["PaintStyles", (f) => { f.figma.getLocalPaintStylesAsync = async () => { throw new Error("no styles"); }; }],
      ["it lists variables that Figma does not return: V:8", (f) => { f.old.variableIds.push("V:8"); }],
    ];
    const add = (type: string, props: any) => (f: File) => { f.node(f.pageB, "1:1", type, props); };
    broken.push(
      ["HOLOGRAM 1:1", add("HOLOGRAM", {})],
      ["strokes of FRAME 1:1", add("FRAME", { strokes: Symbol("mixed") })],
      ["effects of FRAME 1:1", add("FRAME", { effects: [new (class Shader {})()] })],
      ["boundVariables of FRAME 1:1", add("FRAME", { boundVariables: { width: { type: "VARIABLE_ALIAS" } } })],
      ["text ranges of TEXT 1:1", add("TEXT", { getStyledTextSegments() { throw new Error("font not loaded"); } })],
      ["cells of TABLE 1:1", add("TABLE", { numRows: 1, numColumns: 1, cellAt() { throw new Error("no"); } })],
      ["glow of FRAME 1:1", (f) => { newer(f.node(f.pageB, "1:1", "FRAME"), "glow", () => { throw new Error("no"); }); }],
      ["a type of style", (f) => { f.styles.Paint.push({ id: "S:9", name: "New", type: "SOUND" }); }],
    );
    for (const [what, breakIt] of broken) {
      const f = file();
      breakIt(f);
      const dry = await f.run();
      expect(dry).toMatchObject({ complete: false, canDelete: false, notCheckedCount: 1 });
      expect(dry.notChecked[0]).toContain(what);
      await expect(f.run({ dryRun: false, allowInUse: true })).rejects.toThrow(/^NOT_CHECKED: .*Nothing was deleted/);
      expect(f.names()).toEqual(ALL);
    }
  });

  it("refuses when a page does not load in time, or the walk runs out of it", async () => {
    const slow = file();
    slow.pageB.loadAsync = () => new Promise(() => {});
    await expect(slow.run({ dryRun: false, timeLimitSeconds: 1 })).rejects.toThrow(/NOT_CHECKED.*time limit reached/);
    expect(slow.names()).toEqual(ALL);

    let now = 0;
    class Clock extends Date { static now() { return now; } }
    const long = file({ Date: Clock });
    for (let i = 0; i < 1200; i++) long.node(long.pageA, `5:${i}`, "FRAME");
    Object.defineProperty(long.registry.get("5:700")!, "fills", { get() { now = 61000; return []; } });
    await expect(long.run({ dryRun: false })).rejects.toThrow(/NOT_CHECKED.*Current.*1 more pages: time limit reached/);
    expect(long.names()).toEqual(ALL);
  });

  it("does not take a layer that can't be read for one that is gone", async () => {
    const f = file();
    const frame = f.node(f.pageA, "1:1", "FRAME");
    frame.appendChild(f.mk("1:2", "RECTANGLE", { fills: [paint] }));
    for (const field of ["type", "fills", "children"]) {
      Object.defineProperty(frame, field, { configurable: true, get() { throw new Error("The node does not exist"); } });
      await expect(f.run({ dryRun: false, allowInUse: true })).rejects.toThrow(/^NOT_CHECKED/);
      delete frame[field];
      frame.type = "FRAME";
    }
    // Said to be removed, but nobody had a turn to remove it.
    frame.removed = true;
    Object.defineProperty(frame, "fills", { get() { throw new Error("The node does not exist"); } });
    await expect(f.run({ dryRun: false, allowInUse: true })).rejects.toThrow(/^NOT_CHECKED/);
    expect(f.names()).toEqual(ALL);
  });

  it("skips in a dry run a layer that somebody removed during a pause", async () => {
    const f = file();
    for (let i = 0; i < 600; i++) f.node(f.pageA, `5:${i}`, "FRAME");
    const last = f.registry.get("5:599")!;
    Object.defineProperty(last, "removed", { get: () => true });
    Object.defineProperty(last, "fills", { get() { throw new Error("The node does not exist"); } });
    expect(await f.run()).toMatchObject({ complete: true, canDelete: true, checked: { layers: 599 } });
  });

  it("sees a style made while it reads the variables", async () => {
    const f = file();
    const read = f.figma.variables.getLocalVariablesAsync;
    let reads = 0;
    f.figma.variables.getLocalVariablesAsync = async () => {
      if (++reads === 2) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        f.styles.Paint.push({ id: "S:1", name: "Late", type: "PAINT", paints: [paint] });
      }
      return read();
    };
    await expect(f.run({ dryRun: false })).rejects.toThrow(/^IN_USE: 1 styles/);
    expect(f.names()).toEqual(ALL);
  });

  it("refuses when styles and variables never arrive together", async () => {
    const f = file();
    f.figma.getLocalTextStylesAsync = () => new Promise((resolve) => setTimeout(() => resolve([]), 10));
    await expect(f.run({ dryRun: false, allowInUse: true })).rejects.toThrow(/^NOT_CHECKED.*at the same moment/);
    expect(f.names()).toEqual(ALL);
  });

  it("does not delete if the plugin lost its connection during the check, but does if it was before", async () => {
    const f = file();
    const load = f.pageB.loadAsync;
    f.pageB.loadAsync = async () => { await load(); setTimeout(() => f.figma.ui.onmessage({ type: "connection-lost" }), 0); };
    await expect(f.run({ dryRun: false })).rejects.toThrow(/^CALLER_GONE: nothing was deleted/);
    expect(f.names()).toEqual(ALL);
    f.pageB.loadAsync = load;
    expect((await f.run({ dryRun: false })).deleted).toEqual({ collections: 1, variables: 2 });
  });

  it("gives every error of its own a code", async () => {
    const f = file();
    f.figma.variables.getLocalVariablesAsync = async () => { throw "offline"; };
    await expect(f.run({ dryRun: false })).rejects.toThrow("NOT_CHECKED: nothing was deleted. offline");
  });

  it("gives nobody a turn between the check and the delete", async () => {
    const f = file();
    for (let i = 0; i < 1500; i++) f.node(f.pageB, `5:${i}`, "FRAME");
    let turns = 0;
    const read = f.figma.getLocalPaintStylesAsync;
    f.figma.getLocalPaintStylesAsync = async () => { setImmediate(() => { turns++; }); return read(); };
    const remove = f.old.remove;
    let turnsAtRemove = -1;
    f.old.remove = () => { turnsAtRemove = turns; remove(); };
    await f.run({ dryRun: false });
    expect(turnsAtRemove).toBe(0);
  });

  it("says exactly what was deleted when it fails half way", async () => {
    const f = file();
    f.variables[1].remove = () => { throw "Figma said no"; };
    const all = f.run({ collections: undefined, variables: [{ id: "V:1", name: "old/color" }, { id: "V:2", name: "old/size" }, { id: "V:3", name: "theme/size" }], dryRun: false });
    const error: Error = await all.then(() => { throw new Error("it did not fail"); }, (e) => e);
    expect(error.message).toMatch(/^PARTLY_DELETED: failed at V:2 \("old\/size"\): Figma said no/);
    expect(JSON.parse(error.message.slice(error.message.indexOf(". {") + 2))).toMatchObject({
      deleted: { collections: [], variables: [{ id: "V:1", name: "old/color" }] },
      stillThere: { collections: [], variables: [{ id: "V:2" }, { id: "V:3" }] },
      before: { collections: 2, variables: 3 }, after: { collections: 2, variables: 2 },
    });
  });

  it("does not trust a remove() that did nothing, nor a second read that fails", async () => {
    const f = file();
    f.old.remove = () => {};
    await expect(f.run({ dryRun: false })).rejects.toThrow(/^NOT_DELETED: nothing was deleted: Figma kept some of it/);
    const g = file();
    const remove = g.old.remove;
    g.old.remove = () => { remove(); g.figma.variables.getLocalVariablesAsync = async () => { throw new Error("offline"); }; };
    await expect(g.run({ dryRun: false })).rejects.toThrow(/^NOT_CONFIRMED: .*offline.*"figmaAcceptedDeleting":\[\{"id":"C:1","name":"Old"\}\]/);
  });

  it("reads hidden layers inside instances and puts the setting back", async () => {
    const f = file();
    f.figma.skipInvisibleInstanceChildren = true;
    const seen: boolean[] = [];
    Object.defineProperty(f.node(f.pageA, "1:1", "INSTANCE"), "fills", { get() { seen.push(f.figma.skipInvisibleInstanceChildren); return []; } });
    await f.run();
    expect(seen).toEqual([false]);
    expect(f.figma.skipInvisibleInstanceChildren).toBe(true);
  });

  it("says when the collection is published, and keeps a long answer short with exact totals", async () => {
    const f = file();
    f.old.getPublishStatusAsync = async () => "CURRENT";
    for (let i = 0; i < 1000; i++) f.node(f.pageA, `5:${i}`, "FRAME", { boundVariables: { width: alias("V:2") } });
    for (let i = 0; i < 1000; i++) f.variable(`V:1${i}`, `old/many/${i}`, f.old);
    const r = await f.run();
    expect(r.notVisible).toMatch(/C:1 CURRENT, so other files may use them/);
    expect(r.users.layers).toBe(1000);
    expect(r.uses.length + r.usesOmitted).toBe(1000);
    expect(r.target.variables.length + r.target.variablesOmitted).toBe(1002);
    expect(JSON.stringify(r).length).toBeLessThan(48000);
  });
});

describe("MCP: delete_variables", () => {
  function tool() {
    const server = new McpServer({ name: "t", version: "1" }, { capabilities: { tools: {} } });
    const spy = jest.spyOn(server, "tool");
    registerVariableTools(server);
    const [, , schema, handler] = spy.mock.calls.find((c: any[]) => c[0] === "delete_variables") as any[];
    const send: jest.Mock = require("../../src/talk_to_figma_mcp/utils/websocket").sendCommandToFigma;
    send.mockReset();
    return { send, call: async (args: any) => handler(z.object(schema).parse(args), {}) };
  }
  const link = `https://www.figma.com/design/${FILE}/Template?node-id=1-2`;

  it("takes a link, JSON and booleans as strings, and passes the file key", async () => {
    const { send, call } = tool();
    send.mockResolvedValueOnce({ dryRun: false, target: { collections: [{}], variableCount: 2 }, inUse: true, deleted: { collections: 1, variables: 2 } });
    const res = await call({ file: link, collections: '[{"id":"C:1","name":"Old"}]', dryRun: "false" });
    expect(send).toHaveBeenCalledWith("delete_variables", { fileKey: FILE, collections: [{ id: "C:1", name: "Old" }], dryRun: false });
    expect(res.content[0].text).toMatch(/^Deleted 1 collection\(s\) and 2 variable\(s\), confirmed.*leftWithoutVariable/);
  });

  it("says that a dry run deleted nothing, and why it would be refused", async () => {
    const { send, call } = tool();
    send.mockResolvedValue({ dryRun: true, target: { collections: [], variableCount: 1 }, inUse: true, canDelete: false, refusedBecause: "IN_USE: 1 layers" });
    const res = await call({ file: FILE, variables: [{ id: "V:1", name: "a" }] });
    expect(res.content[0].text).toMatch(/^DRY RUN, nothing was deleted\..*It would be refused: IN_USE/);
  });

  it.each([
    "Figma plugin disconnected while processing command",
    "Command timed out waiting for Figma plugin response",
    "Request to Figma timed out",
    "Request to Figma timed out while queued",
    "Connection closed with code 1006: No reason provided",
  ])("does not say that a delete failed when only the connection did: %s", async (message) => {
    const { send, call } = tool();
    send.mockRejectedValue(new Error(message));
    const target = { file: FILE, collections: [{ id: "C:1", name: "Old" }] };
    const text = (await call({ ...target, dryRun: false })).content[0].text;
    expect(text).toMatch(/UNKNOWN RESULT.*may have happened.*repeat the same call as a dry run/);
    expect(text).toContain(message);
    expect((await call(target)).content[0].text).toBe(`Error deleting variables: ${message}`);
  });

  it.each(["IN_USE: 1 layers", "CALLER_GONE: nothing", "PARTLY_DELETED: failed", "Not connected to Figma. Attempting to connect...", "No Figma plugin connected to this channel"])(
    "does not call the result unknown when it is known: %s", async (message) => {
      const { send, call } = tool();
      send.mockRejectedValue(new Error(message));
      const res = await call({ file: FILE, collections: [{ id: "C:1", name: "Old" }], dryRun: false });
      expect(res).toMatchObject({ isError: true, content: [{ text: `Error deleting variables: ${message}` }] });
    });

  it("needs the file, an id and a name, and marks a refusal as an error", async () => {
    const { send, call } = tool();
    await expect(call({ collections: [{ id: "C:1", name: "Old" }] })).rejects.toThrow();
    await expect(call({ file: FILE, collections: [{ id: "C:1" }] })).rejects.toThrow();
    expect(await call({ file: "nope", collections: [{ id: "C:1", name: "Old" }] })).toMatchObject({ isError: true });
    expect(send).not.toHaveBeenCalled();
    send.mockRejectedValueOnce(new Error("WRONG_FILE: this command is for file x"));
    const res = await call({ file: FILE, collections: [{ id: "C:1", name: "Old" }] });
    expect(res).toMatchObject({ isError: true, content: [{ text: "Error deleting variables: WRONG_FILE: this command is for file x" }] });
  });
});
