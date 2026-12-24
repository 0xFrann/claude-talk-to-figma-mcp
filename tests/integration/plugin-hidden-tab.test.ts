import fs from "fs";
import path from "path";
import { createHarness } from "../helpers/plugin-harness";
import { fakeUi } from "../helpers/plugin-ui";

const FONT = { family: "Inter", style: "Regular" };

/**
 * Figma's tab behind another, as measured live on 2026-12-24: no timer comes, and Figma's calls that wait on timers of
 * their own hang from the sixth in a row without a message in between.
 */
function hiddenTab() {
  let now = 1_000_000;
  const clock = class extends Date { static now() { return now; } };
  const h = createHarness({ Date: clock, setTimeout: (() => 1) as unknown as typeof setTimeout });
  let chained = 0;
  const ui = fakeUi(() => { now += 5; chained = 0; });
  ui.onmessage = h.figma.ui.onmessage;
  h.figma.ui = ui;
  const onTimers = <T>(value: T) => () => (++chained > 5 ? new Promise<T>(() => {}) : Promise.resolve(value));
  h.figma.loadFontAsync = onTimers(undefined);
  h.figma.clientStorage.getAsync = () => new Promise(() => {});
  const text = (id: string) => h.mk(id, "TEXT", { name: id, characters: "old", fontName: FONT, fontSize: 10, fills: [], getRangeAllFontNames: () => [FONT] });
  return { ...h, onTimers, text, elapsed: () => now - 1_000_000 };
}

describe("plugin: Figma's tab hidden behind another", () => {
  it("find_nodes goes through a big frame", async () => {
    const h = hiddenTab();
    const root = h.mk("1:0", "FRAME");
    for (let i = 0; i < 3000; i++) root.appendChild(h.mk(`2:${i}`, "RECTANGLE", { name: i === 2999 ? "last" : "r" }));
    const found = await h.run("find_nodes", { rootId: "1:0", nameContains: "last" });
    expect(found.nodes.map((n: any) => n.id)).toEqual(["2:2999"]);
    expect(h.elapsed()).toBeLessThan(1000);
  });

  it("set_selection_colors changes every layer", async () => {
    const h = hiddenTab();
    const root = h.mk("1:0", "FRAME");
    const layers = Array.from({ length: 200 }, (_, i) => h.mk(`2:${i}`, "RECTANGLE", { fills: [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }] }));
    layers.forEach((n) => root.appendChild(n));
    await h.run("set_selection_colors", { nodeId: "1:0", r: 1, g: 0, b: 0 });
    expect(layers.every((n) => (n as any).fills[0].color.r === 1)).toBe(true);
  });

  it("set_multiple_text_contents writes every text and keeps its second between groups", async () => {
    const h = hiddenTab();
    const root = h.mk("1:0", "FRAME");
    const texts = Array.from({ length: 12 }, (_, i) => h.text(`3:${i}`));
    texts.forEach((t) => root.appendChild(t));
    const r = await h.run("set_multiple_text_contents", { nodeId: "1:0", text: texts.map((t) => ({ nodeId: t.id, text: "new" })) });
    expect(r.replacementsApplied).toBe(12);
    expect(texts.every((t: any) => t.characters === "new")).toBe(true);
    expect(h.elapsed()).toBeGreaterThanOrEqual(2000);
    expect(h.elapsed()).toBeLessThan(4000);
  });

  it("scan_text_nodes with highlight gives the fills back", async () => {
    const h = hiddenTab();
    const root = h.mk("1:0", "FRAME");
    const text: any = h.text("3:0");
    root.appendChild(text);
    expect((await h.run("scan_text_nodes", { nodeId: "1:0", highlight: true })).count).toBe(1);
    expect(text.fills).toEqual([]);
  });

  it("get_design_context reads the CSS and the icons of layers that follow one another", async () => {
    const h = hiddenTab();
    const root = h.mk("1:0", "FRAME", { getCSSAsync: h.onTimers({}) });
    for (let i = 0; i < 8; i++) {
      root.appendChild(h.mk(`4:${i}`, "VECTOR", { getCSSAsync: h.onTimers({ width: "10px" }), exportAsync: h.onTimers("<svg/>") }));
    }
    const r = await h.run("get_design_context", { nodeId: "1:0" });
    expect(r.tree.children.map((c: any) => c.css.width)).toEqual(Array(8).fill("10px"));
    expect(Object.keys(r.assets).length).toBeGreaterThan(0);
  });

  it("an export that never ends fails at its 60 s, not when a timer comes", async () => {
    const h = hiddenTab();
    h.mk("1:0", "FRAME", { width: 1, height: 1, exportAsync: () => new Promise(() => {}) });
    await expect(h.run("export_node_as_image", { nodeId: "1:0" })).rejects.toThrow("Export timed out after 60s");
    expect(h.elapsed()).toBeLessThan(61_000);
  });

  it("notices that the tab is hidden even when timers of 0 ms come on time", async () => {
    let now = 0;
    const clock = class extends Date { static now() { return now; } };
    const h = createHarness({ Date: clock, setTimeout: ((work: () => void, ms: number) => { if (!ms) setImmediate(work); return 1; }) as unknown as typeof setTimeout });
    const ui = fakeUi(() => { now += 5; });
    ui.onmessage = h.figma.ui.onmessage;
    h.figma.ui = ui;
    await h.sandbox.giveTurn();
    expect(h.sandbox.timersAreLate()).toBe(true);
  });

  it("does not take its own work for a hidden tab", async () => {
    let now = 0;
    const clock = class extends Date { static now() { return now; } };
    const h = createHarness({ Date: clock });
    const turn = h.sandbox.giveTurn();
    now += 500; // the plugin was busy, and the timer comes right after
    await turn;
    expect(h.sandbox.timersAreLate()).toBe(false);
  });

  it("no other code waits on a timer, nor calls Figma's functions that do, on its own", () => {
    const code = fs.readFileSync(path.join(__dirname, "../../src/claude_mcp_plugin/code.js"), "utf8");
    const rest = code.slice(code.indexOf("// ─── UI window"));
    const direct = rest.split("\n").filter((line) => !/^\s*\/\//.test(line) &&
      (/\bsetTimeout\(/.test(line) || /figma\.loadFontAsync/.test(line) || (/getCSSAsync\(|"SVG_STRING"/.test(line) && !/afterTurn/.test(line))));
    // the dry run of delete_variables: its loop goes on without this timer
    expect(direct.map((line) => line.trim())).toEqual(["setTimeout(function () { waited = true; }, DELETE_VARIABLES_EVENT_MS);"]);
  });

  it("the UI sends the turn back", () => {
    const html = fs.readFileSync(path.join(__dirname, "../../src/claude_mcp_plugin/ui.html"), "utf8");
    expect(html).toMatch(/case "turn":[^\n]*\n\s*this\.post\(\{ type: "turn" \}\);/);
  });
});
