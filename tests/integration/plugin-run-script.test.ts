import { createHarness } from "../helpers/plugin-harness";

function setup() {
  const h = createHarness();
  const root = h.mk("1:0", "FRAME", { name: "Root" });
  h.pageA.appendChild(root);
  ["1:1", "1:2"].forEach((id) => root.appendChild(h.mk(id, "RECTANGLE", { name: "old" })));
  return h;
}

const names = (h: ReturnType<typeof createHarness>) => ["1:1", "1:2"].map((id) => h.registry.get(id)?.name);

describe("plugin: run_script", () => {
  it("loops over found nodes and returns a value", async () => {
    const h = setup();
    const code = `const page = await api.find({ rootId: "1:0", types: ["RECTANGLE"] });
      for (const node of page.nodes) await api.run("rename_node", { nodeId: node.id, name: "new" });
      return { renamed: page.nodes.length, first: (await api.get("1:1")).name };`;
    const result = await h.run("run_script", { code });
    expect(result).toMatchObject({ ok: true, writes: 2, value: { renamed: 2, first: "new" } });
  });

  it.each([
    ["the script throws", `await api.run("rename_node", { nodeId: "1:1", name: "new" }); throw new Error("boom");`, /boom/],
    ["a write fails and the script swallows it", `await api.run("rename_node", { nodeId: "1:1", name: "new" }); await api.run("rename_node", { nodeId: "9:9", name: "x" }).catch(() => {}); return 1;`, /Node not found/],
    ["a write is not awaited and fails", `api.run("rename_node", { nodeId: "1:1", name: "new" }); api.run("rename_node", { nodeId: "9:9", name: "x" }).catch(() => {});`, /Node not found/],
    ["it deletes without permission", `await api.run("rename_node", { nodeId: "1:1", name: "new" }); await api.remove("1:2");`, /allowRemove/],
    ["it asks for a command outside the list", `await api.run("rename_node", { nodeId: "1:1", name: "new" }); await api.run("delete_page", {});`, /not allowed/],
  ])("leaves everything as before when %s", async (_label, code, message) => {
    const h = setup();
    const run = h.run("run_script", { code });
    await expect(run).rejects.toThrow(message as RegExp);
    await expect(run).rejects.toThrow(/"rolledBack":true/);
    expect(names(h)).toEqual(["old", "old"]);
  });

  it("removes only after the script succeeds", async () => {
    const h = setup();
    await h.run("run_script", { code: `await api.remove("1:2"); return (await api.get("1:2")).name;`, allowRemove: true });
    expect(h.registry.has("1:2")).toBe(false);
  });

  it("rejects removing the same node twice", async () => {
    const h = setup();
    const run = h.run("run_script", { code: `await api.remove("1:2"); await api.remove("1:2");`, allowRemove: true });
    await expect(run).rejects.toThrow(/already being removed/);
    expect(h.registry.has("1:2")).toBe(true);
  });

  it("uses parentId for creations", async () => {
    const h = setup();
    h.figma.createRectangle = () => h.mk("5:1", "RECTANGLE", { width: 100, height: 100, resize() {} });
    await h.run("run_script", { code: `await api.run("create_rectangle", { x: 0, y: 0, width: 100, height: 100 });`, parentId: "1:0" });
    expect(h.registry.get("5:1")!.parent!.id).toBe("1:0");
  });

  it.each([
    ["an endless loop", "while (true) {}"],
    ["endless recursion", "const f = () => f(); return f();"],
    ["a string that keeps doubling", `let s = "xxxxxxxx"; while (true) s += s;`],
  ])("cuts %s and reverts", async (_label, tail) => {
    const h = setup();
    const run = h.run("run_script", { code: `await api.run("rename_node", { nodeId: "1:1", name: "new" }); ${tail}`, timeoutMs: 1000 });
    await expect(run).rejects.toThrow(/SCRIPT_FAILED.*"rolledBack":true/);
    expect(names(h)).toEqual(["old", "old"]);
  });

  it("reports a syntax error without touching anything", async () => {
    const h = setup();
    await expect(h.run("run_script", { code: "return (" })).rejects.toThrow(/could not be parsed/);
  });
});

describe("plugin: run_script cannot be escaped", () => {
  it.each([
    [`await handleCommand("delete_node", { nodeId: "1:2" })`],
    [`(await getNodeByIdSafe("1:2")).name = "x"`],
    [`await executeOperation("delete_node", { nodeId: "1:2" }, [])`],
    [`return figma`],
    [`return this`],
    [`return this.figma`],
    [`return globalThis`],
    [`return eval("figma")`],
    [`return (0, eval)("figma")`],
    [`return Function("return figma")()`],
    [`return (async () => {}).constructor("return figma")()`],
    [`return api.run.constructor("return figma")()`],
    [`return [].constructor.constructor("return figma")()`],
    [`return ({})["cons" + "tructor"]`],
    [`return ({}).__proto__`],
    [`const o = {}; o.__proto__ = { a: 1 }`],
    [`return "".constructor`],
    [`BATCH_COMMANDS.push("delete_page")`],
    [`}); await handleCommand("delete_node", { nodeId: "1:2" }); (async function () {`],
    [`api.run = null`],
    [`Math.abs = null`],
    [`return import("figma")`],
    [`return new Function("return figma")`],
  ])("rejects %s", async (code) => {
    const h = setup();
    await expect(h.run("run_script", { code })).rejects.toThrow();
    expect(names(h)).toEqual(["old", "old"]);
  });

  it("cannot reach members of its own functions", async () => {
    const h = setup();
    const result = await h.run("run_script", { code: "return [api.run.call === undefined, typeof api.run.apply];" });
    expect(result.value).toEqual([true, "undefined"]);
  });

  it.each([
    ["a cycle", "const o = {}; o.self = o; return o;"],
    ["a function", "return { f: () => 1 };"],
  ])("reverts when the return value is %s", async (_label, tail) => {
    const h = setup();
    const code = `await api.run("rename_node", { nodeId: "1:1", name: "new" }); await api.remove("1:2"); ${tail}`;
    await expect(h.run("run_script", { code, allowRemove: true })).rejects.toThrow(/SCRIPT_FAILED.*JSON value/);
    expect(names(h)).toEqual(["old", "old"]);
  });
});

describe("plugin: run_script language", () => {
  it.each([
    ["let total = 0; for (let i = 0; i < 5; i++) { if (i === 2) continue; total += i } return total", 8],
    ["const { a, b: c } = { a: 1, b: 2 }; const [d] = [3]; return `${a + c + d}px`", "6px"],
    ["return [1, 2, 3, 4].filter(n => n % 2 === 0).map((n) => n * 10).reduce((t, n) => t + n, 0)", 60],
    ["const x = null; return [x?.name ?? 'none', Math.round(2.6), 'Ab'.toUpperCase(), Object.keys({ k: 1 })]", ["none", 3, "AB", ["k"]]],
    ["const fs = []; for (let i = 0; i < 3; i++) fs.push(() => i); return fs.map(f => f())", [0, 1, 2]],
    ["// note\nconst base = { x: 1 }\nreturn { ...base, list: [...[1], 2] }", { x: 1, list: [1, 2] }],
  ])("runs %s", async (code, expected) => {
    const h = setup();
    const result = await h.run("run_script", { code });
    expect(result.value).toEqual(expected);
  });
});
