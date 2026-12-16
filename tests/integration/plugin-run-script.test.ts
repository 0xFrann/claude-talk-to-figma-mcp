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

  it("does not expose figma", async () => {
    const h = setup();
    const result = await h.run("run_script", { code: "return [typeof figma, typeof globalThis, typeof Function];" });
    expect(result.value).toEqual(["undefined", "undefined", "undefined"]);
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

  it("stops a script that never ends waiting", async () => {
    const h = setup();
    const run = h.run("run_script", { code: `await api.run("rename_node", { nodeId: "1:1", name: "new" }); await new Promise(() => {});`, timeoutMs: 1000 });
    await expect(run).rejects.toThrow(/exceeded 1000 ms/);
    expect(names(h)).toEqual(["old", "old"]);
  });

  it("reports a syntax error without touching anything", async () => {
    const h = setup();
    await expect(h.run("run_script", { code: "return (" })).rejects.toThrow(/could not be parsed/);
  });
});
