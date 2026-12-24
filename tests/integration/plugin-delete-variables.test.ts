import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHarness, MockNode } from "../helpers/plugin-harness";
import { registerVariableTools } from "../../src/talk_to_figma_mcp/tools/variable-tools";
import { fakeUi } from "../helpers/plugin-ui";

jest.mock("../../src/talk_to_figma_mcp/utils/websocket", () => ({ sendCommandToFigma: jest.fn().mockResolvedValue({}) }));

const FILE = "templatefile0000000000";
const OTHER_FILE = "designfile000000000000";
const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });

// The wait for Figma's events is the only one of exactly 1 s: the tests don't need it that long.
const hurry = ((work: () => void, ms?: number) => setTimeout(work, ms === 1000 ? 5 : ms)) as typeof setTimeout;

/** A file with two collections: "Old" (unused: V:1 color, V:2 size) and "Theme" (V:3), two pages and no uses. */
function file(options: Parameters<typeof createHarness>[0] = {}, fileKey = FILE) {
  const h = createHarness({ setTimeout: hurry, ...options });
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
  const listeners = new Set<(event: any) => void>();
  h.figma.on = (type: string, work: any) => { if (type === "documentchange") listeners.add(work); };
  // Figma tells of its own mark in the file as of any other change, some time after.
  h.figma.root.id = "0:0";
  h.figma.root.setPluginData = (_key: string, value: string) => {
    if (value) setTimeout(() => listeners.forEach((work) => work({ documentChanges: [{ type: "PROPERTY_CHANGE", id: "0:0", node: h.figma.root }] })), 1);
  };
  h.figma.clientStorage.getAsync = () => new Promise((resolve) => setImmediate(resolve));
  h.figma.off = (_type: string, work: any) => { listeners.delete(work); };
  /** What Figma says about 0.1 s after a change. */
  const told = (...nodes: MockNode[]) => listeners.forEach((work) => work({ documentChanges: nodes.map((n) => ({ type: "PROPERTY_CHANGE", id: n.id, node: n })) }));
  const names = () => ({ collections: collections.map((c) => c.name), variables: variables.map((v) => v.name) });
  return { ...h, collections, variables, styles, collection, variable, old, theme, node, run, names, listeners, told };
}

function clock() {
  const c = { now: 1000, Date: null as unknown };
  c.Date = class extends Date { static now() { return c.now; } };
  return c;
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

    const c = clock();
    const long = file({ Date: c.Date });
    for (let i = 0; i < 1200; i++) long.node(long.pageA, `5:${i}`, "FRAME");
    Object.defineProperty(long.registry.get("5:700")!, "fills", { get() { c.now += 61000; return []; } });
    await expect(long.run({ dryRun: false })).rejects.toThrow(/NOT_CHECKED.*0 of 2 pages read: time limit reached/);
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
    const c = clock();
    const f = file({ Date: c.Date });
    f.node(f.pageA, "1:1", "FRAME");
    const last = f.node(f.pageA, "1:2", "FRAME");
    Object.defineProperty(last, "removed", { get: () => true });
    Object.defineProperty(last, "fills", { get() { throw new Error("The node does not exist"); } });
    Object.defineProperty(f.registry.get("1:1")!, "manualKeyframeTracks", { get() { c.now += 40; return {}; } });
    expect(await f.run()).toMatchObject({ complete: true, canDelete: true, checked: { layers: 1 } });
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
    f.figma.getLocalPaintStylesAsync = async () => { turns = 0; setImmediate(() => { turns++; }); return read(); }; // the last read counts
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

describe("plugin: delete_variables across calls", () => {
  type File = ReturnType<typeof file>;
  const paint: any = { type: "SOLID", boundVariables: { color: alias("V:1") } };
  /** 100 frames on the second page: reading one takes 1 s. */
  const slowFile = () => {
    const c = clock();
    const f = file({ Date: c.Date });
    let reads = 0;
    for (let i = 0; i < 100; i++) {
      const values = { fills: [] as any[] };
      Object.defineProperty(f.node(f.pageB, `5:${i}`, "FRAME", { values }), "fills", { get() { reads++; c.now += 1000; return values.fills; } });
    }
    return { ...f, c, count: () => { const n = reads; reads = 0; return n; } };
  };

  it("goes on where it was, keeps to its time, and the delete uses what the dry runs read", async () => {
    const f = slowFile();
    const first = await f.run();
    expect(first).toMatchObject({
      dryRun: true, unfinished: true, complete: false, canDelete: false, checked: { pages: 1, pagesInFile: 2, layersKept: 60, calls: 1 },
      refusedBecause: expect.stringMatching(/^NOT_CHECKED: the check is not finished, 1 of 2 pages read: time limit reached \(60 s\)\. Call again/),
    });
    expect(first.scanMs).toBeLessThanOrEqual(61000);
    expect(f.count()).toBe(60);
    expect(await f.run()).toMatchObject({ complete: true, canDelete: true, checked: { pages: 2, layers: 100, calls: 2 } });
    expect(f.count()).toBe(40);
    expect((await f.run({ dryRun: false })).deleted).toEqual({ collections: 1, variables: 2 });
    expect(f.count()).toBe(0);
    expect(f.listeners.size).toBe(0);
  });

  it("does not delete with an unfinished check, also with allowInUse", async () => {
    const f = slowFile();
    await expect(f.run({ dryRun: false, allowInUse: true })).rejects.toThrow(/^NOT_CHECKED: the check is not finished.*Nothing was deleted/);
    expect(f.names()).toEqual(ALL);
    expect((await f.run({ dryRun: false })).deleted).toEqual({ collections: 1, variables: 2 });
  });

  it("reads again what Figma says that changed, and only that", async () => {
    const f = slowFile();
    await f.run({ timeLimitSeconds: 75 });
    await f.run();
    f.count();
    const layer = f.registry.get("5:7")!;
    layer.values.fills = [paint];
    f.told(layer);
    await expect(f.run({ dryRun: false })).rejects.toThrow(/^IN_USE: 1 layers/);
    expect(f.count()).toBe(1);
    layer.values.fills = [];
    f.told(layer);
    expect(await f.run()).toMatchObject({ canDelete: true });
  });

  it("does not keep a layer that changed while it was being read", async () => {
    const f = file();
    const values = { regions: {} as any };
    let exports = 0;
    const vector: MockNode = f.node(f.pageA, "1:1", "VECTOR", {
      fills: [], vectorNetwork: { regions: [] },
      exportAsync: async () => {
        const read = values.regions;
        if (exports++ === 0) {
          values.regions = { 1: { fills: [paint] } };
          vector.vectorNetwork = { regions: [{ fills: [paint] }] };
          f.told(vector);
        }
        return { document: { id: "1:1", type: "VECTOR", fillOverrideTable: read } };
      },
    });
    expect(await f.run()).toMatchObject({ canDelete: false, users: { layers: 1 } });
  });

  // Each one changes the file after a finished dry run, and Figma says nothing.
  const silent: [string, (f: File) => void, (f: File) => void][] = [
    ["a new layer", () => {}, (f) => f.node(f.pageB, "9:9", "FRAME", { fills: [paint] })],
    ["a mode set on a layer", (f) => f.node(f.pageB, "1:1", "FRAME"), (f) => { f.registry.get("1:1")!.explicitVariableModes = { "C:1": "C:1-dark" }; }],
    ["a mode set on a page", () => {}, (f) => { f.pageB.explicitVariableModes = { "C:1": "C:1-dark" }; }],
    ["the easing of a keyframe", (f) => f.node(f.pageB, "1:1", "FRAME", { manualKeyframeTracks: {} }), (f) => { f.registry.get("1:1")!.manualKeyframeTracks = { OPACITY: { keyframes: [{ easing: alias("V:2") }] } }; }],
    ["an animation style", (f) => f.node(f.pageB, "1:1", "FRAME", { animationStyles: [] }), (f) => { f.registry.get("1:1")!.animationStyles = [{ props: { easing: alias("V:2") } }]; }],
    ["a type of layer never seen to give an event", (f) => f.node(f.pageB, "1:1", "STICKY", { fills: [] }), (f) => { f.registry.get("1:1")!.fills = [paint]; }],
    ["a property newer than the tool", (f) => { const n = f.node(f.pageB, "1:1", "FRAME"); Object.setPrototypeOf(n, Object.create(Object.getPrototypeOf(n), { glow: { get() { return n.light; } } })); }, (f) => { f.registry.get("1:1")!.light = alias("V:1"); }],
    ["a style", () => {}, (f) => { f.styles.Paint.push({ id: "S:1", name: "Late", type: "PAINT", paints: [paint] }); }],
    ["an alias", () => {}, (f) => { f.variable("V:4", "theme/alias", f.theme, alias("V:1")); }],
    ["the canvas of a page", () => {}, (f) => { f.pageB.prototypeBackgrounds = [paint]; }],
  ];
  it.each(silent)("sees without being told: %s", async (_what, before, after) => {
    const f = file();
    before(f);
    expect(await f.run()).toMatchObject({ canDelete: true });
    after(f);
    await expect(f.run({ dryRun: false })).rejects.toThrow(/^IN_USE: 1 /);
    expect(f.names().collections).toContain("Old");
  });

  it("reads again the layers inside an instance when the instance, or the layer they come from, changed", async () => {
    const f = file();
    const source = f.node(f.pageA, "5:5", "RECTANGLE", { fills: [] });
    const instance = f.node(f.pageB, "1:1", "INSTANCE");
    const inside = f.mk("I1:1;5:5", "RECTANGLE", { fills: [] });
    instance.appendChild(inside);
    for (const changed of [source, instance]) {
      inside.fills = [];
      f.told(inside);
      expect(await f.run()).toMatchObject({ canDelete: true });
      inside.fills = [paint];
      f.told(changed);
      expect(await f.run()).toMatchObject({ canDelete: false, uses: [{ id: "I1:1;5:5" }] });
    }
  });

  it("throws away what it kept: connection lost, other targets, a variable more, 15 minutes", async () => {
    const f = slowFile();
    const again = async (change: () => void, params: any = {}) => {
      await f.run({ timeLimitSeconds: 75 });
      await f.run({ timeLimitSeconds: 75 });
      f.count();
      change();
      await f.run({ timeLimitSeconds: 75, ...params });
      expect(f.count()).toBe(75);
      expect(f.listeners.size).toBe(1);
      f.figma.ui.onmessage({ type: "connection-lost" });
      expect(f.listeners.size).toBe(0);
    };
    await again(() => f.figma.ui.onmessage({ type: "connection-lost" }));
    await again(() => {}, { collections: undefined, variables: [{ id: "V:1", name: "old/color" }] });
    await again(() => { f.variable("V:9", "old/new", f.old); });
    await again(() => { f.c.now += 16 * 60 * 1000; });
    await f.run();
    f.c.now += 16 * 60 * 1000;
    f.told(f.registry.get("5:1")!);
    expect(f.listeners.size).toBe(0);
  });

  it("does not go on after losing the connection in the middle", async () => {
    const f = file();
    f.node(f.pageA, "1:1", "VECTOR", { fills: [], vectorNetwork: {}, exportAsync: async () => { f.figma.ui.onmessage({ type: "connection-lost" }); return {}; } });
    for (const dryRun of [true, false]) await expect(f.run({ dryRun })).rejects.toThrow(/^CALLER_GONE: nothing was deleted/);
    expect(f.names()).toEqual(ALL);
  });

  it("refuses when the collection gets a variable during the check", async () => {
    const f = file();
    f.node(f.pageA, "1:1", "VECTOR", { fills: [], exportAsync: async () => { if (f.variables.length === 3) f.variable("V:9", "old/new", f.old); return {}; } });
    await expect(f.run({ dryRun: false })).rejects.toThrow(/^NOT_CHECKED: the variables to delete changed during the check/);
    expect((await f.run({ dryRun: false })).deleted).toEqual({ collections: 1, variables: 3 });
  });

  describe("outlines of vectors", () => {
    const vector = (f: File, parent: MockNode, id: string, table: any, extra: any = {}) => {
      const seen = { exports: 0, networks: 0 };
      const n = f.mk(id, "VECTOR", { fills: [], ...extra });
      n.exportAsync = async () => { seen.exports++; return { document: { id, type: "VECTOR", fillOverrideTable: table } }; };
      Object.defineProperty(n, "vectorNetwork", { get() { seen.networks++; return { regions: Object.values(table ?? {}).filter(Boolean) }; } });
      parent.appendChild(n);
      return seen;
    };

    it.each([["plain", [] as any], ["mixed", Symbol("mixed")]])("with %s fills are read once from Figma's JSON, and never point by point", async (_what, fills) => {
      const f = file();
      const table = { 1: null, 2: { fills: [{ type: "SOLID" }] }, 3: { fills: [{ type: "SOLID" }] } };
      const all = [vector(f, f.pageA, "5:5", table, { fills })].concat(
        [1, 2, 3].map((i) => vector(f, f.node(f.pageB, `1:${i}`, "INSTANCE"), `I1:${i};5:5`, table, { fills })));
      const reads = () => all.map((v) => [v.exports, v.networks]);
      const once = [[1, 0], [1, 0], [1, 0], [1, 0]];
      expect(await f.run()).toMatchObject({ canDelete: true });
      expect(reads()).toEqual(once);
      expect(await f.run()).toMatchObject({ canDelete: true });
      expect((await f.run({ dryRun: false })).deleted).toEqual({ collections: 1, variables: 2 });
      expect(reads()).toEqual(once);
    });

    it.each([["plain", [] as any], ["mixed", Symbol("mixed")]])("are read in a copy too, when only it uses the variable, with %s fills", async (_what, fills) => {
      const f = file();
      vector(f, f.pageA, "5:5", { 1: { fills: [{ type: "SOLID" }] } }, { fills });
      vector(f, f.node(f.pageB, "1:1", "INSTANCE"), "I1:1;5:5", { 1: { fills: [paint] } }, { fills });
      await expect(f.run({ dryRun: false })).rejects.toThrow(/^IN_USE: 1 layers/);
    });

    it("do not hide a fill of the layer that the mixed regions cover", async () => {
      const f = file();
      const seen = vector(f, f.pageA, "1:1", { 1: { fills: [{ type: "SOLID" }] } }, { fills: Symbol("mixed"), boundVariables: { fills: [alias("V:1")] } });
      expect(await f.run()).toMatchObject({ users: { layers: 1 }, uses: [{ uses: [{ field: "fills", variable: "old/color" }] }] });
      expect(seen.networks).toBe(0);
    });

    it("are found in every copy when a region uses the variable", async () => {
      const f = file();
      for (const i of [1, 2]) vector(f, f.node(f.pageB, `1:${i}`, "INSTANCE"), `I1:${i};5:5`, { 1: { fills: [paint] } }, { fills: Symbol("mixed") });
      expect(await f.run()).toMatchObject({ users: { layers: 2 }, uses: [{ uses: [{ field: "fills", variable: "old/color" }] }, {}] });
    });

    it.each<[string, (n: MockNode) => void]>([
      ["it fails", (n) => { n.exportAsync = async () => { throw new Error("no"); }; }],
      ["it is of another layer", (n) => { n.exportAsync = async () => ({ document: { id: "7:7", type: "VECTOR" } }); }],
      ["it does not explain mixed fills", (n) => { n.fills = Symbol("mixed"); n.exportAsync = async () => ({ document: { id: "1:1", type: "VECTOR" } }); }],
    ])("are read point by point when the JSON is no use: %s", async (_what, change) => {
      const f = file();
      const seen = vector(f, f.pageA, "1:1", { 1: { fills: [paint] } });
      change(f.registry.get("1:1")!);
      await expect(f.run({ dryRun: false })).rejects.toThrow(/^IN_USE: 1 layers/);
      expect(seen.networks).toBeGreaterThan(0);
    });
  });

  it("gives Figma back every 30 ms in the long part, and stops at the limit in the last check too", async () => {
    const c = clock();
    let turns = 0;
    const f = file({ Date: c.Date, setTimeout: ((work: () => void, ms?: number) => { if (ms === 1) turns++; return hurry(work, ms); }) as typeof setTimeout });
    for (let i = 0; i < 100; i++) Object.defineProperty(f.node(f.pageA, `5:${i}`, "FRAME"), "fills", { get() { c.now += 10; return []; } });
    await f.run();
    expect(turns).toBeGreaterThanOrEqual(33);
    for (const layer of f.pageA.children) Object.defineProperty(layer, "manualKeyframeTracks", { get() { c.now += 1000; return {}; } });
    const start = c.now;
    await expect(f.run({ dryRun: false })).rejects.toThrow(/^NOT_CHECKED: the check is not finished, every layer was read once but not the last check.*timeLimitSeconds up to 75/);
    expect(c.now - start).toBeLessThanOrEqual(61000);
    expect(f.names()).toEqual(ALL);
  });

  it("names a layer bound just before the delete, which Figma tells only after it", async () => {
    const f = file();
    const layer = f.node(f.pageA, "1:1", "FRAME", { fills: [] });
    const remove = f.old.remove;
    f.old.remove = () => { remove(); layer.fills = [paint]; f.told(layer); };
    expect(await f.run({ dryRun: false })).toMatchObject({
      deleted: { collections: 1 }, boundMeanwhile: [{ id: "1:1", type: "FRAME", uses: [{ field: "fills", name: "old/color" }] }], boundMeanwhileTotal: 1,
    });
  });

  it("does not accuse a style, a layer that uses something else, nor one that was already in use", async () => {
    const f = file();
    const width = { boundVariables: { width: alias("V:2") } };
    for (let i = 0; i < 1000; i++) f.node(f.pageA, `5:${i}`, "FRAME", { name: `Used ${i}`, ...width });
    const other = f.node(f.pageA, "1:1", "FRAME", { fills: [] });
    const remove = f.old.remove;
    let change = () => {};
    f.old.remove = () => {
      remove();
      other.fills = [{ type: "SOLID", boundVariables: { color: alias("V:3") } }];
      change();
      f.listeners.forEach((work) => work({ documentChanges: [{ type: "STYLE_PROPERTY_CHANGE", id: "S:1", style: { id: "S:1", type: "PAINT" } }] }));
      f.told(...f.pageA.children);
    };
    const r = await f.run({ dryRun: false, allowInUse: true });
    expect(r.usesOmitted).toBeGreaterThan(20);
    expect(r).not.toHaveProperty("boundMeanwhile");
    expect(r).not.toHaveProperty("changedNotRead");

    const g = file();
    const used = g.node(g.pageA, "1:1", "FRAME", width);
    const removeToo = g.old.remove;
    g.old.remove = () => { removeToo(); used.fills = [paint]; g.told(used); };
    expect((await g.run({ dryRun: false, allowInUse: true })).boundMeanwhile).toEqual([{ id: "1:1", name: used.name, type: "FRAME", uses: [{ field: "fills", name: "old/color" }] }]);
  });

  it("gives the total when it does not list every layer bound meanwhile, and counts apart the ones it can't read", async () => {
    const f = file();
    for (let i = 0; i < 31; i++) f.node(f.pageA, `5:${i}`, "FRAME", { fills: [] });
    const remove = f.old.remove;
    f.old.remove = () => {
      remove();
      f.pageA.children.slice(0, 30).forEach((layer) => { layer.fills = [paint]; });
      Object.defineProperty(f.pageA.children[30], "fills", { get() { throw new Error("no"); } });
      f.told(...f.pageA.children);
    };
    const r = await f.run({ dryRun: false });
    expect(r).toMatchObject({ boundMeanwhileTotal: 30, boundMeanwhileOmitted: 10, changedNotRead: 1 });
    expect(r.boundMeanwhile).toHaveLength(20);
  });

  it("says in the dry run that the delete stops Figma, and for how long without the pauses", async () => {
    const c = clock();
    const f = file({ Date: c.Date, setTimeout: ((work: () => void, ms?: number) => { if (ms === 1) c.now += 50; return hurry(work, ms); }) as typeof setTimeout });
    for (let i = 0; i < 40; i++) Object.defineProperty(f.node(f.pageA, `5:${i}`, "FRAME"), "manualKeyframeTracks", { get() { c.now += 100; return {}; } });
    const r = await f.run();
    expect(r.timesMs.lastCheck).toBeGreaterThan(5500);
    expect(r.deleteStopsFigma).toEqual({ seconds: 4, note: expect.stringMatching(/The real delete stops Figma.*for about 4 s.*estimate/) });
    expect(await f.run({ dryRun: false })).not.toHaveProperty("deleteStopsFigma");
  });
});

describe("plugin: delete_variables with Figma's tab hidden behind another", () => {
  type File = ReturnType<typeof file>;
  const paint: any = { type: "SOLID", boundVariables: { color: alias("V:1") } };
  /** Timers and events only come when the test says (minute()); each turn takes 10 ms. */
  const hidden = () => {
    const c = clock();
    const timers: (() => void)[] = [];
    const f = file({ Date: c.Date, setTimeout: ((work: () => void) => { timers.push(work); return timers.length; }) as unknown as typeof setTimeout });
    const marks: string[] = [];
    let waiting: MockNode[] = [];
    let marked = false;
    let removed = false;
    const remove = f.old.remove;
    f.old.remove = () => { removed = true; remove(); };
    f.figma.root.setPluginData = (_key: string, value: string) => { marks.push(value); if (value) marked = true; };
    let nextMinute = 0;
    const minute = () => {
      timers.splice(0).forEach((work) => work());
      const changes: any[] = waiting.map((n) => ({ type: "PROPERTY_CHANGE", id: n.id, node: n }));
      if (marked) changes.push({ type: "PROPERTY_CHANGE", id: "0:0", node: f.figma.root });
      waiting = [];
      marked = false;
      if (changes.length) f.listeners.forEach((work) => work({ documentChanges: changes }));
    };
    const ui = fakeUi(() => {
      c.now += 10;
      if (nextMinute && c.now >= nextMinute) { nextMinute += 60000; minute(); }
    });
    ui.onmessage = f.figma.ui.onmessage;
    f.figma.ui = ui;
    return { ...f, c, marks, change: (n: MockNode) => { waiting.push(n); }, everyMinuteFrom: (ms: number) => { nextMinute = c.now + ms; }, wasRemoved: () => removed };
  };
  const slow = (f: File & { c: { now: number } }, field: string, count: number, ms: number) => {
    for (let i = 0; i < count; i++) Object.defineProperty(f.node(f.pageA, `5:${i}`, "FRAME"), field, { get() { f.c.now += ms; return field === "fills" ? [] : {}; } });
  };

  it("does not wait for timers: a dry run finishes, writes nothing and says what it may miss", async () => {
    const f = hidden();
    slow(f, "fills", 100, 40);
    const r = await f.run();
    expect(r).toMatchObject({ canDelete: true, checked: { pages: 2, layers: 100 }, figmaHidden: expect.stringMatching(/up to a minute late.*may be missing here/) });
    expect(r.scanMs).toBeLessThan(10000);
    expect(f.marks).toEqual([]);
  });

  it("keeps to its time without timers, also when a page never loads", async () => {
    const f = hidden();
    slow(f, "fills", 100, 1000);
    expect((await f.run({ timeLimitSeconds: 20 })).scanMs).toBeLessThan(21100);
    f.pageB.loadAsync = () => new Promise(() => {});
    const r = await f.run({ timeLimitSeconds: 20 });
    expect(r).toMatchObject({ unfinished: true, canDelete: false });
    expect(r.scanMs).toBeLessThan(21100);
  });

  it("does not delete before Figma has told of every change, however late", async () => {
    const f = hidden();
    const layer = f.node(f.pageA, "1:1", "FRAME", { fills: [] });
    expect(await f.run()).toMatchObject({ canDelete: true });
    layer.fills = [paint];
    f.change(layer);
    f.everyMinuteFrom(50000);
    await expect(f.run({ dryRun: false })).rejects.toThrow(/^IN_USE: 1 layers/);
    expect(f.wasRemoved()).toBe(false);
    expect(f.marks.filter(Boolean)).toHaveLength(1);
    expect(f.marks[f.marks.length - 1]).toBe("");
  });

  it("refuses, with nothing deleted, if Figma does not tell in time, and deletes in the next call", async () => {
    const f = hidden();
    f.node(f.pageA, "1:1", "FRAME", { fills: [] });
    await expect(f.run({ dryRun: false, allowInUse: true })).rejects.toThrow(/^NOT_CHECKED: the check is not finished.*Figma has not told yet what changed since.*Nothing was deleted/);
    expect(f.wasRemoved()).toBe(false);
    expect(f.marks[f.marks.length - 1]).toBe("");
    f.everyMinuteFrom(30000);
    const r = await f.run({ dryRun: false });
    expect(r).toMatchObject({ deleted: { collections: 1, variables: 2 }, lastMomentNotChecked: expect.stringMatching(/has not told yet/) });
  });

  it("does not start a last check that will not fit, and it fits in the next call", async () => {
    const f = hidden();
    slow(f, "manualKeyframeTracks", 30, 1000);
    expect(await f.run()).toMatchObject({ canDelete: true, deleteStopsFigma: { seconds: 30 } });
    f.everyMinuteFrom(50000);
    const start = f.c.now;
    await expect(f.run({ dryRun: false })).rejects.toThrow(/^NOT_CHECKED: the check is not finished.*no time left in this call for the last check \(about 30 s\)/);
    expect(f.c.now - start).toBeLessThan(31000);
    expect((await f.run({ dryRun: false })).deleted).toEqual({ collections: 1, variables: 2 });
    expect(f.c.now - start).toBeLessThan(90000);
  });

  it("refuses when styles and variables never arrive together", async () => {
    const f = hidden();
    f.everyMinuteFrom(1000);
    f.figma.getLocalTextStylesAsync = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); return []; };
    await expect(f.run({ dryRun: false, allowInUse: true })).rejects.toThrow(/^NOT_CHECKED.*at the same moment/);
    expect(f.wasRemoved()).toBe(false);
  });

  it("refuses while Figma's storage does not answer: its silence does not prove that they arrived together", async () => {
    const f = hidden();
    f.everyMinuteFrom(1000);
    const { getAsync } = f.figma.clientStorage;
    f.figma.clientStorage.getAsync = () => new Promise(() => {});
    expect(await f.run()).toMatchObject({ canDelete: false, refusedBecause: expect.stringMatching(/^NOT_CHECKED/), notChecked: [expect.stringMatching(/storage does not answer/)] });
    f.everyMinuteFrom(1000);
    await expect(f.run({ dryRun: false, allowInUse: true })).rejects.toThrow(/^NOT_CHECKED.*storage does not answer/);
    expect(f.wasRemoved()).toBe(false);
    f.figma.clientStorage.getAsync = getAsync;
    f.everyMinuteFrom(1000);
    expect((await f.run({ dryRun: false })).deleted).toEqual({ collections: 1, variables: 2 });
  });

  it("refuses when the storage stops answering at the very moment of the read", async () => {
    const f = hidden();
    f.everyMinuteFrom(1000);
    const { getAsync } = f.figma.clientStorage;
    const { getLocalPaintStylesAsync } = f.figma;
    let asked = 0;
    // answers until the read is about to start: whatever is asked last before it gets nothing
    const pending: (() => void)[] = [];
    f.figma.clientStorage.getAsync = () => new Promise<void>((resolve) => {
      asked++;
      pending.push(resolve);
      setImmediate(() => { const mine = pending.indexOf(resolve); if (mine !== -1) pending.splice(mine, 1)[0](); });
    });
    f.figma.getLocalPaintStylesAsync = () => {
      pending.length = 0;
      f.figma.clientStorage.getAsync = () => new Promise(() => {});
      return getLocalPaintStylesAsync();
    };
    await expect(f.run({ dryRun: false, allowInUse: true })).rejects.toThrow(/^NOT_CHECKED.*storage does not answer/);
    expect(asked).toBeGreaterThan(0);
    expect(f.wasRemoved()).toBe(false);
    f.figma.clientStorage.getAsync = getAsync;
    f.figma.getLocalPaintStylesAsync = getLocalPaintStylesAsync;
    f.everyMinuteFrom(1000);
    expect((await f.run({ dryRun: false })).deleted).toEqual({ collections: 1, variables: 2 });
  });

  it("reads again when the storage answers long after the read", async () => {
    const f = hidden();
    const { getAsync } = f.figma.clientStorage;
    const { getLocalPaintStylesAsync } = f.figma;
    let reads = 0;
    f.figma.getLocalPaintStylesAsync = () => { reads++; return getLocalPaintStylesAsync(); };
    f.figma.clientStorage.getAsync = async () => {
      await getAsync();
      if (reads === 1) { f.c.now += 200; f.styles.Paint.push({ id: "S:1", name: "Late", type: "PAINT", paints: [paint] }); }
    };
    expect(await f.run()).toMatchObject({ canDelete: false, refusedBecause: expect.stringMatching(/^IN_USE: 1 styles/) });
    expect(reads).toBe(3); // the last one is the one it uses
  });
});

describe("plugin: delete_variables while others change the file", () => {
  const paint: any = { type: "SOLID", boundVariables: { color: alias("V:1") } };
  /**
   * Time is not real: it goes on 1 ms each time the plugin waits. Figma tells of every change, the mark and its clearing
   * included, `notice` ms after it. The storage answers after `storage(n)` ms, for its question number n.
   */
  const busy = (notice: number, storage: (question: number) => number) => {
    const c = clock();
    let timers: { at: number; work: () => void }[] = [];
    const after = (ms: number, work: () => void) => { timers.push({ at: c.now + ms, work }); return timers.length; };
    const f = file({ Date: c.Date, setTimeout: ((work: () => void, ms = 0) => after(ms, work)) as unknown as typeof setTimeout });
    const change = (n: any) => after(notice, () => f.listeners.forEach((work) => work({ documentChanges: [{ type: "PROPERTY_CHANGE", id: n.id, node: n }] })));
    const log: string[] = [];
    let data = "";
    f.figma.root.setPluginData = (_key: string, value: string) => {
      if (value === data) return;
      data = value;
      if (value) log.push("mark");
      change(f.figma.root);
    };
    let questions = 0;
    const asked: ((question: number) => void)[] = [];
    f.figma.clientStorage.getAsync = (key: string) => new Promise<void>((resolve) => {
      if (key !== "delete_variables") return resolve(); // the plugin's own settings
      const question = ++questions;
      asked.forEach((work) => work(question));
      const ms = storage(question);
      if (ms === 0) resolve(); else if (ms !== Infinity) after(ms, resolve);
    });
    const read = f.figma.getLocalPaintStylesAsync;
    f.figma.getLocalPaintStylesAsync = () => { log.push("read"); return new Promise((resolve) => after(2, () => resolve(read()))); };
    const remove = f.old.remove;
    f.old.remove = () => { log.push("delete"); remove(); };
    const bind = (layer: MockNode) => { log.push("bind"); layer.fills = [paint]; change(layer); };
    const del = async (params: any = {}) => {
      let ended = false;
      const work = f.run({ dryRun: false, ...params }).then((value) => ({ value, error: "" }), (error) => ({ value: undefined as any, error: String(error.message) })).finally(() => { ended = true; });
      while (!ended) {
        await new Promise((resolve) => setImmediate(resolve));
        c.now += 1;
        const due = timers.filter((t) => t.at <= c.now);
        timers = timers.filter((t) => t.at > c.now);
        due.forEach((t) => t.work());
      }
      return work;
    };
    return { ...f, c, after, log, bind, del, onQuestion: (work: (question: number) => void) => { asked.push(work); } };
  };

  it.each([
    ["style", 3], ["style", 60], ["variable", 3], ["variable", 60],
  ])("a %s made right after a read is never missed (storage at %i ms)", async (kind, ms) => {
    for (const which of [1, 2]) {
      const f = busy(100, () => ms);
      f.onQuestion((question) => {
        if (question === which) f.after(3, () => {
          f.log.push("made");
          if (kind === "style") f.styles.Paint.push({ id: "S:1", name: "New", type: "PAINT", paints: [paint] });
          else f.variable("V:9", "theme/new", f.theme, alias("V:1"));
        });
      });
      const { value, error } = await f.del();
      const deletedAt = f.log.indexOf("delete");
      if (deletedAt === -1) expect(error).toMatch(/^IN_USE/);
      else {
        expect(value.deleted.collections).toBe(1);
        expect(f.log.slice(0, deletedAt)).not.toContain("made");
      }
      if (which === 1) expect(error).toMatch(/^IN_USE/);
    }
  });

  it.each([
    ["80 ms", 100, () => 80], ["80 ms", 4000, () => 80],
    ["300 ms, three times", 4000, (n: number) => (n <= 3 ? 300 : 3)],
    ["3 s", 4000, (n: number) => (n === 1 ? 3000 : 3)],
  ])("a layer bound while the storage takes %s, and told %i ms later, stops the delete", async (_name, notice, storage) => {
    const f = busy(notice, storage);
    const layer = f.node(f.pageA, "1:1", "FRAME", { fills: [] });
    f.onQuestion((question) => { if (question === 1) f.after(10, () => f.bind(layer)); });
    expect((await f.del()).error).toMatch(/^IN_USE: 1 layers/);
    expect(f.names()).toEqual(ALL);
  });

  it("marks again before it repeats the last read, and does not take the clearing of a mark for the next one", async () => {
    // question 2 is the one of the last read: its answer comes before the lists
    const f = busy(4000, (question) => (question === 2 ? 1 : 3));
    const layer = f.node(f.pageA, "1:1", "FRAME", { fills: [] });
    f.onQuestion((question) => { if (question === 2) f.after(1, () => f.bind(layer)); });
    expect((await f.del()).error).toMatch(/^IN_USE: 1 layers/);
    expect(f.log).toEqual(["read", "mark", "read", "bind", "mark", "read"]);
  });

  // The limit that is left: no order of mark and read can see it, because Figma has not told of it yet.
  it("names a layer bound after the mark if Figma tells of it only after the mark", async () => {
    const f = busy(100, () => 3);
    const layer = f.node(f.pageA, "1:1", "FRAME", { fills: [] });
    f.after(50, () => { expect(f.log).toEqual(["read", "mark"]); f.bind(layer); });
    expect((await f.del()).value).toMatchObject({ deleted: { collections: 1 }, boundMeanwhile: [{ id: "1:1" }], boundMeanwhileTotal: 1 });
  });

  it("reads as soon as it hears the mark, also if the UI stopped answering", async () => {
    const f = busy(100, () => 3);
    const { postMessage } = f.figma.ui;
    f.figma.ui.postMessage = (message: any) => { if (!f.log.includes("mark")) postMessage(message); };
    let heardAt = 0;
    let readAt = 0;
    f.listeners.add((event) => { if (event.documentChanges[0].id === "0:0" && !heardAt) heardAt = f.c.now; });
    f.onQuestion((question) => { if (question === 2) readAt = f.c.now; });
    expect((await f.del()).value.deleted).toEqual({ collections: 1, variables: 2 });
    expect(heardAt).toBeGreaterThan(0);
    expect(readAt - heardAt).toBeLessThan(5);
  });

  it("says that the storage is late when it always is, before leaving any mark", async () => {
    const f = busy(100, () => 300);
    const { error } = await f.del({ allowInUse: true });
    expect(error).toMatch(/^NOT_CHECKED: Figma's storage answers too late.*Call again, with the file's tab in front.*Nothing was deleted/);
    expect(error).not.toMatch(/did not give/);
    expect(f.log).not.toContain("mark");
    expect(f.names()).toEqual(ALL);
    expect((await f.del({ dryRun: true })).value).toMatchObject({ canDelete: false, notChecked: [expect.stringMatching(/storage answers too late/)] });
  });
});

describe("plugin: delete_variables with a UI that does not answer", () => {
  it.each([["one answer", 1], ["all of them", Infinity]])("%s lost: it keeps to its 2 s and deletes nothing", async (_name, lost) => {
    for (const dryRun of [true, false]) {
      const f = file();
      const { postMessage } = f.figma.ui;
      let turns = 0;
      f.figma.ui.postMessage = (message: any) => { if (message.type !== "turn" || ++turns > lost) postMessage(message); };
      f.pageB.loadAsync = () => new Promise(() => {});
      f.pageB.loaded = false;
      const start = Date.now();
      const text = await f.run({ dryRun, timeLimitSeconds: 2 }).then((r) => JSON.stringify(r), (error) => String(error.message));
      expect(text).toMatch(/NOT_CHECKED/);
      expect(Date.now() - start).toBeLessThan(4500);
      expect(f.names()).toEqual(ALL);
    }
  }, 15000);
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

  it("says to call again when the check is not finished, and warns of what was bound meanwhile", async () => {
    const { send, call } = tool();
    const target = { collections: [{}], variableCount: 2 };
    send.mockResolvedValueOnce({ dryRun: true, target, inUse: false, unfinished: true, checked: { pages: 3, pagesInFile: 81 } });
    expect((await call({ file: FILE, collections: [{ id: "C:1", name: "Old" }] })).content[0].text).toMatch(/^NOT FINISHED, nothing was deleted: 3 of 81 pages read\. Call again with the same parameters/);
    send.mockResolvedValueOnce({ dryRun: false, target, inUse: false, deleted: { collections: 1, variables: 2 }, boundMeanwhile: [{ id: "1:1" }], boundMeanwhileTotal: 30, boundMeanwhileOmitted: 29, changedNotRead: 2, lastMomentNotChecked: "Figma has not told yet" });
    expect((await call({ file: FILE, collections: [{ id: "C:1", name: "Old" }], dryRun: false })).content[0].text).toMatch(/WARNING: 30 layer\(s\) were bound to them just before the delete.*2 layer\(s\) that changed.*could not be read.*Figma has not told yet\..*The list of boundMeanwhile is cut: it has 1 of 30\./);
  });

  it("says in words that the delete stops Figma, and which lists are cut", async () => {
    const { send, call } = tool();
    send.mockResolvedValueOnce({
      dryRun: true, target: { collections: [{}], variableCount: 900, variables: [1, 2], variablesOmitted: 898 }, inUse: false, canDelete: true,
      deleteStopsFigma: { seconds: 6, note: "The real delete stops Figma for about 6 s" },
    });
    const args = { file: FILE, collections: [{ id: "C:1", name: "Old" }] };
    expect((await call(args)).content[0].text).toMatch(/Repeat with dryRun: false to delete\. The real delete stops Figma for about 6 s: tell whoever.*The list of variables is cut: it has 2 of 900\./);
    send.mockResolvedValueOnce({
      dryRun: true, target: { collections: [{}], variableCount: 1 }, inUse: true, canDelete: false, refusedBecause: "NOT_CHECKED", uses: [1], usesOmitted: 9, notChecked: [1], notCheckedCount: 3,
    });
    expect((await call(args)).content[0].text).toMatch(/The list of uses is cut: it has 1 of 10\. The list of notChecked is cut: it has 1 of 3\./);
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
