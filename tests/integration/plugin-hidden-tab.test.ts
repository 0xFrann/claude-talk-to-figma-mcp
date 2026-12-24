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
});

const HTML = fs.readFileSync(path.join(__dirname, "../../src/claude_mcp_plugin/ui.html"), "utf8");
/** The ui.html from before "turn", the one that stays open if only code.js is loaded again. */
const OLD_HTML = HTML.replace(/ *case "turn":[^\n]*\n[^\n]*\n *break;\n/, "");

/** The real handleFigmaMessage of a ui.html: `post` gets what it sends to code.js. */
function realUi(html: string, post: (message: any) => void) {
  const body = html.slice(html.indexOf("        handleFigmaMessage(message) {"));
  const method = body.slice(0, body.indexOf("\n        }\n") + 10);
  return new Function(`return ({ ${method} })`)().handleFigmaMessage.bind({ post });
}

/**
 * A plugin whose UI answers only when `answers(n)` says so, for the turn number n. Time is not real: it goes on 5 ms
 * each time the plugin waits, and every timer comes `late` ms after its time.
 */
function withUi(answers: (turn: number) => boolean, late = 0, html = HTML) {
  let now = 1_000_000;
  let turns = 0;
  let timers: { at: number; work: () => void }[] = [];
  const clock = class extends Date { static now() { return now; } };
  const fake = (work: () => void, ms = 0) => { timers.push({ at: now + ms + late, work }); return 1; };
  const h = createHarness({ Date: clock, setTimeout: fake as unknown as typeof setTimeout });
  const { onmessage } = h.figma.ui;
  const ui: any = { onmessage };
  const receive = realUi(html, (message) => setImmediate(() => ui.onmessage(message)));
  ui.postMessage = (message: any) => { if (message.type !== "turn" || answers(++turns)) receive(message); };
  h.figma.ui = ui;
  /** Runs a command until it ends, and gives how long it took. */
  const time = async (work: Promise<any>) => {
    const start = now;
    let ended = false;
    const outcome = work.then((value) => ({ value, error: undefined }), (error) => ({ value: undefined, error: String(error.message || error) })).finally(() => { ended = true; });
    while (!ended) {
      if (now - start > 400_000) throw new Error("it hangs");
      await new Promise((resolve) => setImmediate(resolve));
      now += 5;
      const due = timers.filter((t) => t.at <= now);
      timers = timers.filter((t) => t.at > now);
      due.forEach((t) => t.work());
    }
    return { ...(await outcome), ms: now - start };
  };
  return { ...h, time, turns: () => turns };
}

describe("plugin: a UI that does not answer", () => {
  const MINUTE = 60_000;
  const never = () => false;
  const font = { family: "Inter", style: "Regular" };
  const loadFont = (h: ReturnType<typeof withUi>) => { h.figma.loadFontAsync = async () => undefined; return () => h.run("load_font_async", font); };
  const layers = (h: ReturnType<typeof withUi>, count: number) => {
    const root = h.mk("1:0", "FRAME");
    for (let i = 0; i < count; i++) root.appendChild(h.mk(`2:${i}`, "RECTANGLE"));
    return () => h.run("find_nodes", { rootId: "1:0", nameContains: "zzz" });
  };

  it("one answer lost: that wait ends after a second, and the next ones at once", async () => {
    const h = withUi((turn) => turn !== 1);
    const load = loadFont(h);
    const first = await h.time(load());
    expect(first.error).toBeUndefined();
    expect(first.ms).toBeGreaterThanOrEqual(1000);
    expect(first.ms).toBeLessThan(1200);
    for (let i = 0; i < 3; i++) expect((await h.time(load())).ms).toBeLessThan(50);
    expect(h.sandbox.turnWithoutTimer && (await h.time(h.sandbox.turnWithoutTimer())).ms).toBeLessThan(20);
  });

  it("one answer lost with the tab hidden: the next wait asks again, and frees the first too", async () => {
    const h = withUi((turn) => turn !== 1, MINUTE);
    const load = loadFont(h);
    const first = load();
    const later = (async () => { while (h.sandbox.Date.now() < 1_002_000) await new Promise((resolve) => setImmediate(resolve)); await load(); })();
    const both = await h.time(Promise.all([first, later]));
    expect(both.error).toBeUndefined();
    expect(both.ms).toBeLessThan(2100);
  });

  it("one answer lost with the tab hidden and nobody else waiting: the timer ends it, late", async () => {
    const h = withUi((turn) => turn !== 1, MINUTE);
    const load = loadFont(h);
    expect((await h.time(load())).ms).toBeLessThan(MINUTE + 1200);
    expect((await h.time(load())).ms).toBeLessThan(50);
  });

  it.each([["in front", 0], ["hidden", MINUTE]])("no answer at all, %s: fonts load, and only the first waits", async (_name, late) => {
    const h = withUi(never, late);
    const load = loadFont(h);
    expect((await h.time(load())).ms).toBeLessThan(late + 1200);
    for (let i = 0; i < 3; i++) expect((await h.time(load())).ms).toBeLessThan(50);
  });

  it.each([["one answer lost", (turn: number) => turn !== 1], ["no answer at all", never]])("%s: a limit is still a limit", async (_name, answers) => {
    const h = withUi(answers);
    h.mk("1:0", "FRAME", { width: 1, height: 1, exportAsync: () => new Promise(() => {}) });
    const r = await h.time(h.run("export_node_as_image", { nodeId: "1:0" }));
    expect(r.error).toMatch(/Export timed out after 60s/);
    expect(r.ms).toBeGreaterThanOrEqual(60_000);
    expect(r.ms).toBeLessThan(61_500);
  });

  it("no answer at all with the tab hidden: the limit comes late, but comes", async () => {
    const h = withUi(never, MINUTE);
    h.mk("1:0", "FRAME", { width: 1, height: 1, exportAsync: () => new Promise(() => {}) });
    const r = await h.time(h.run("export_node_as_image", { nodeId: "1:0" }));
    expect(r.error).toMatch(/Export timed out after 60s/);
    expect(r.ms).toBeLessThan(60_000 + 2 * MINUTE);
  });

  it("no answer at all: long searches go on with timers, as they did before", async () => {
    const h = withUi(never);
    const r = await h.time(layers(h, 3000)());
    expect(r.value.scanned).toBe(3001);
    expect(r.ms).toBeLessThan(1500);
  });

  it("goes back to the UI when it answers again", async () => {
    let answers = false;
    const h = withUi(() => answers, MINUTE);
    const load = loadFont(h);
    await h.time(load());
    answers = true;
    await h.time(load());
    expect((await h.time(layers(h, 3000)())).ms).toBeLessThan(1000);
  });

  it("the new code.js works with the old ui.html, and without delay with the new one", async () => {
    expect(OLD_HTML.length).toBeLessThan(HTML.length);
    expect(OLD_HTML).not.toContain('"turn"');
    const old = withUi(() => true, 0, OLD_HTML);
    expect((await old.time(loadFont(old)())).ms).toBeLessThan(1200);
    const found = await old.time(layers(old, 3000)());
    expect(found.value.scanned).toBe(3001);
    expect(found.ms).toBeLessThan(500);
    expect(old.turns()).toBeGreaterThan(1);

    const same = withUi(() => true);
    expect((await same.time(loadFont(same)())).ms).toBeLessThan(20);
  });
});
