import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import { createHarness } from "../helpers/plugin-harness";

const CODE = fs.readFileSync(path.join(__dirname, "../../src/claude_mcp_plugin/code.js"), "utf8");

describe("plugin: writes are read back", () => {
  it("fails when Figma ignores a resize", async () => {
    const h = createHarness();
    h.mk("1:1", "TEXT", { width: 203, height: 15, resize() {} });
    await expect(h.run("resize_node", { nodeId: "1:1", width: 120, height: 16 })).rejects.toThrow(
      /NOT_APPLIED: resize_node on 1:1: width requested 120, got 203; height requested 16, got 15/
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
    await expect(h.run("move_node", { nodeId: "1:1", x: 40, y: 0 })).rejects.toThrow(/x requested 40, got 0/);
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

  it("has a check or an explicit exemption for every write command", () => {
    const sandbox: any = { figma: { showUI() {}, on() {}, ui: {}, clientStorage: { getAsync: async () => undefined } }, console, __html__: "", setTimeout, clearTimeout };
    vm.createContext(sandbox);
    vm.runInContext(CODE, sandbox);
    const checked: string[] = vm.runInContext("Object.keys(WRITE_CHECKS)", sandbox);
    const exempt = [
      "set_multiple_text_contents", "set_selection_colors", "set_current_page", "set_annotation",
      "set_reactions", "set_svg", "set_variable_mode",
      "bind_text_style_variables", "bind_component_property", "apply_image_transform", "apply_operations",
    ];
    const writes = Array.from(CODE.matchAll(/case "((?:set|rename|resize|move|rotate|apply|bind|switch)_[a-z_]+)":/g), (m) => m[1]);
    expect(writes.filter((c) => !checked.includes(c) && !exempt.includes(c))).toEqual([]);
  });
});
