import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import { createHarness } from "../helpers/plugin-harness";
import { fakeUi } from "../helpers/plugin-ui";

const CODE = fs.readFileSync(path.join(__dirname, "../../src/claude_mcp_plugin/code.js"), "utf8");

describe("plugin: writes are read back", () => {
  it("fails when Figma ignores a resize", async () => {
    const h = createHarness();
    h.mk("1:1", "TEXT", { width: 203, height: 15, resize() {} });
    await expect(h.run("resize_node", { nodeId: "1:1", width: 120, height: 16 })).rejects.toThrow(
      /NOT_APPLIED: .*"command":"resize_node","nodeId":"1:1".*"width","requested":120,"actual":203.*"height","requested":16,"actual":15/
    );
  });

  it("returns the applied values, tolerating float rounding", async () => {
    const h = createHarness();
    h.mk("1:1", "FRAME", {
      width: 1, height: 1,
      resize(this: any, w: number, ht: number) { this.width = w + 0.001; this.height = ht; },
    });
    const result = await h.run("resize_node", { nodeId: "1:1", width: 120, height: 16 });
    expect(result.applied).toEqual({ width: 120.001, height: 16 });
  });

  it("fails when auto layout ignores a move", async () => {
    const h = createHarness();
    const node: any = h.mk("1:1", "FRAME");
    Object.defineProperty(node, "x", { get: () => 0, set: () => {}, enumerable: true });
    Object.defineProperty(node, "y", { get: () => 0, set: () => {}, enumerable: true });
    await expect(h.run("move_node", { nodeId: "1:1", x: 40, y: 0 })).rejects.toThrow(/"field":"x","requested":40,"actual":0/);
  });

  it("compares colors with what Figma stored", async () => {
    const h = createHarness();
    h.mk("1:1", "FRAME", { fills: [] });
    const result = await h.run("set_fill_color", { nodeId: "1:1", color: { r: 0.1, g: 0.2, b: 0.3 } });
    expect(result.applied["fills.0.color.r"]).toBeCloseTo(0.1);
    expect(result.applied["fills.0.opacity"]).toBe(1);
  });

  it("reports text that Figma refused to write", async () => {
    const h = createHarness();
    h.figma.loadFontAsync = async () => {};
    const node: any = h.mk("1:1", "TEXT", { fontName: { family: "Inter", style: "Regular" } });
    Object.defineProperty(node, "characters", {
      get: () => "old",
      set: () => { throw new Error("read only"); },
      enumerable: true,
    });
    await expect(h.run("set_text_content", { nodeId: "1:1", text: "new" })).rejects.toThrow(/NOT_APPLIED/);
  });

  it("does not paint text nodes while replacing several texts", async () => {
    const h = createHarness();
    h.figma.loadFontAsync = async () => {};
    const fills = [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }];
    const writes: unknown[] = [];
    const node: any = h.mk("1:1", "TEXT", { fontName: { family: "Inter", style: "Regular" }, characters: "old" });
    Object.defineProperty(node, "fills", { get: () => fills, set: (v) => writes.push(v), enumerable: true });
    const result = await h.run("set_multiple_text_contents", { nodeId: "0:1", text: [{ nodeId: "1:1", text: "new" }] });
    expect(result.replacementsApplied).toBe(1);
    expect(writes).toEqual([]);
  });

  it("accepts a rotation that wraps around 180 degrees", async () => {
    const h = createHarness();
    let rotation = 0;
    const node: any = h.mk("1:1", "FRAME");
    Object.defineProperty(node, "rotation", { get: () => rotation, set: (v) => { rotation = v === 180 ? -179.999995 : v; }, enumerable: true });
    await expect(h.run("rotate_node", { nodeId: "1:1", angle: 180 })).resolves.toMatchObject({ applied: { rotation: 180 } });
    await expect(h.run("rotate_node", { nodeId: "1:1", angle: 10, relative: true })).resolves.toBeDefined();
  });

  it("does not let a nearby color pass", async () => {
    const h = createHarness();
    const node: any = h.mk("1:1", "FRAME");
    Object.defineProperty(node, "fills", { get: () => [{ type: "SOLID", color: { r: 0.509, g: 0, b: 0 }, opacity: 1 }], set: () => {}, enumerable: true });
    await expect(h.run("set_fill_color", { nodeId: "1:1", color: { r: 0.5, g: 0, b: 0 } })).rejects.toThrow(/fills\.0\.color\.r/);
  });

  it("keeps a created node and reports what was ignored", async () => {
    const h = createHarness();
    h.figma.createRectangle = () => {
      const rect = h.mk("9:1", "RECTANGLE", { width: 100, height: 100, resize() {} });
      Object.defineProperty(rect, "x", { get: () => 0, set: () => {}, enumerable: true });
      return rect;
    };
    const result = await h.run("create_rectangle", { parentId: "0:2", x: 40, y: 0, width: 100, height: 100 });
    expect(result.id).toBe("9:1");
    expect(result.notApplied).toEqual([{ field: "x", requested: 40, actual: 0 }]);
  });

  it("fails when a delete does not remove the node", async () => {
    const h = createHarness();
    h.mk("1:1", "FRAME").remove = () => {};
    await expect(h.run("delete_node", { nodeId: "1:1" })).rejects.toThrow(/NOT_APPLIED/);
  });

  it("classifies every command of the plugin", () => {
    const sandbox: any = { figma: { showUI() {}, on() {}, ui: fakeUi(), clientStorage: { getAsync: async () => undefined } }, console, __html__: "", setTimeout, clearTimeout };
    vm.createContext(sandbox);
    vm.runInContext(CODE, sandbox);
    const verified: string[] = vm.runInContext("Object.keys(WRITE_CHECKS).concat(Object.keys(CREATE_CHECKS))", sandbox);
    const unverified: Record<string, string> = {
      ping: "read", scan_text_nodes: "read", export_node_as_image: "read", load_font_async: "loads a font, writes nothing", delete_variables: "reads the file again by itself, see plugin-delete-variables.test.ts", apply_operations: "each operation is verified on its own",
      set_current_page: "blocked by the relay", find_nodes: "read", notify: "UI toast, not a plugin command", turn: "answer of the UI to a pause, not a plugin command",
    };
    const commands = Array.from(CODE.matchAll(/^    case "([a-z_]+)":/gm), (m) => m[1]).filter((c) => !c.startsWith("get_"));
    expect(commands.length).toBeGreaterThan(80);
    expect(commands.filter((c) => !verified.includes(c) && !(c in unverified))).toEqual([]);
  });

  it.each(["DROP_SHADOW", "LAYER_BLUR"])("keeps a radius of 0 on a %s", async (type) => {
    const h = createHarness();
    const node = h.mk("1:1", "FRAME", { effects: [] });
    await h.run("set_effects", { nodeId: "1:1", effects: [{ type, radius: 0 }] });
    expect(node.effects[0].radius).toBe(0);
  });
});
