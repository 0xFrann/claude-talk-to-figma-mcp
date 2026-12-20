import { createHarness } from "../helpers/plugin-harness";

function frame(h: ReturnType<typeof createHarness>, labels: string[], extra: Record<string, any> = {}) {
  return h.mk("1:1", "FRAME", { annotations: labels.map((label) => ({ label, properties: [] })), ...extra });
}
const labels = (node: any) => node.annotations.map((a: any) => a.label ?? a.labelMarkdown);

describe("plugin: set_annotation modes", () => {
  it("appends by default, as before", async () => {
    const h = createHarness();
    const node = frame(h, ["Deseable 1"]);
    const result = await h.run("set_annotation", { nodeId: "1:1", label: "Nueva" });
    expect(labels(node)).toEqual(["Deseable 1", "Nueva"]);
    expect(result.annotationCount).toBe(2);
    expect(result.applied["annotations.length"]).toBe(2);
  });

  it("still requires a label without mode", async () => {
    const h = createHarness();
    frame(h, []);
    await expect(h.run("set_annotation", { nodeId: "1:1" })).rejects.toThrow(/Missing label parameter/);
  });

  it("replaces all annotations with a label or a list", async () => {
    const h = createHarness();
    const node = frame(h, ["a", "b"]);
    await h.run("set_annotation", { nodeId: "1:1", mode: "replace", label: "solo" });
    expect(labels(node)).toEqual(["solo"]);
    const result = await h.run("set_annotation", { nodeId: "1:1", mode: "replace", annotations: ["x", { label: "y" }] });
    expect(labels(node)).toEqual(["x", "y"]);
    expect(result.annotationCount).toBe(2);
  });

  it("clears all with replace and an empty list", async () => {
    const h = createHarness();
    const node = frame(h, ["a", "b"]);
    const result = await h.run("set_annotation", { nodeId: "1:1", mode: "replace", annotations: [] });
    expect(node.annotations).toEqual([]);
    expect(result.annotationCount).toBe(0);
  });

  it("refuses replace without label or annotations (no accidental clear)", async () => {
    const h = createHarness();
    const node = frame(h, ["a"]);
    await expect(h.run("set_annotation", { nodeId: "1:1", mode: "replace" })).rejects.toThrow(/needs label or annotations/);
    expect(labels(node)).toEqual(["a"]);
  });

  it("replaces one annotation by index and keeps the others", async () => {
    const h = createHarness();
    const node = frame(h, ["a", "b", "c"]);
    await h.run("set_annotation", { nodeId: "1:1", mode: "replace", index: 1, label: "B" });
    expect(labels(node)).toEqual(["a", "B", "c"]);
  });

  it("deletes one by index or all without index", async () => {
    const h = createHarness();
    const node = frame(h, ["a", "b", "c"]);
    const one = await h.run("set_annotation", { nodeId: "1:1", mode: "delete", index: 0 });
    expect(labels(node)).toEqual(["b", "c"]);
    expect(one.annotationCount).toBe(2);
    const all = await h.run("set_annotation", { nodeId: "1:1", mode: "delete" });
    expect(node.annotations).toEqual([]);
    expect(all.annotationCount).toBe(0);
  });

  it("rejects an index out of range without writing", async () => {
    const h = createHarness();
    const node = frame(h, ["a", "b"]);
    await expect(h.run("set_annotation", { nodeId: "1:1", mode: "delete", index: 2 })).rejects.toThrow(/out of range.*2 annotation/);
    await expect(h.run("set_annotation", { nodeId: "1:1", mode: "replace", index: 5, label: "x" })).rejects.toThrow(/out of range/);
    expect(labels(node)).toEqual(["a", "b"]);
  });

  it("rejects bad modes, negative indexes and index with append", async () => {
    const h = createHarness();
    frame(h, ["a"]);
    await expect(h.run("set_annotation", { nodeId: "1:1", mode: "wipe", label: "x" })).rejects.toThrow(/Invalid mode/);
    await expect(h.run("set_annotation", { nodeId: "1:1", mode: "delete", index: -1 })).rejects.toThrow(/Invalid index/);
    await expect(h.run("set_annotation", { nodeId: "1:1", index: 0, label: "x" })).rejects.toThrow(/index only works/);
  });

  it("keeps labelMarkdown-only annotations when rewriting", async () => {
    const h = createHarness();
    const node = h.mk("1:1", "FRAME", { annotations: [{ labelMarkdown: "**md**", properties: [] }] });
    await h.run("set_annotation", { nodeId: "1:1", label: "two" });
    expect(labels(node)).toEqual(["**md**", "two"]);
  });

  it("fails with NOT_APPLIED when Figma keeps the old annotations", async () => {
    const h = createHarness();
    const node = frame(h, ["a", "b"]);
    const kept = node.annotations;
    Object.defineProperty(node, "annotations", { get: () => kept, set: () => {} });
    await expect(h.run("set_annotation", { nodeId: "1:1", mode: "delete", index: 0 })).rejects.toThrow(/NOT_APPLIED/);
  });

  it("explains a node without annotations", async () => {
    const h = createHarness();
    h.mk("1:1", "PAGE_X", {});
    await expect(h.run("set_annotation", { nodeId: "1:1", label: "x" })).rejects.toThrow(/not available on this node type/);
  });
});

describe("plugin: annotations read back with both label and labelMarkdown", () => {
  // Like Figma: reads return both fields, writing both is rejected
  function strictNode(h: ReturnType<typeof createHarness>) {
    let stored: any[] = [
      { label: "a", labelMarkdown: "a", properties: [] },
      { label: "bold", labelMarkdown: "**bold**", properties: [] },
    ];
    const node = h.mk("1:1", "FRAME", {});
    Object.defineProperty(node, "annotations", {
      get() { return stored.map((a) => ({ ...a })); },
      set(list: any[]) {
        list.forEach((a) => { if (a.label !== undefined && a.labelMarkdown !== undefined) throw new Error("both label and labelMarkdown"); });
        stored = list.map((a) => (a.label !== undefined ? { ...a, labelMarkdown: a.label } : { ...a, label: String(a.labelMarkdown).replace(/\*/g, "") }));
      },
    });
    return node;
  }

  it("keeps the markdown of the other annotations on delete and replace", async () => {
    const h = createHarness();
    const node = strictNode(h);
    const result = await h.run("set_annotation", { nodeId: "1:1", mode: "delete", index: 0 });
    expect(node.annotations.map((a: any) => a.labelMarkdown)).toEqual(["**bold**"]);
    expect(result.annotationCount).toBe(1);
    await h.run("set_annotation", { nodeId: "1:1", mode: "replace", index: 0, label: "new" });
    expect(node.annotations[0].label).toBe("new");
  });

  it("appends next to a markdown annotation and reports how many it added", async () => {
    const h = createHarness();
    const node = strictNode(h);
    const result = await h.run("set_annotation", { nodeId: "1:1", annotations: ["x", "y"] });
    expect(node.annotations.map((a: any) => a.labelMarkdown)).toEqual(["a", "**bold**", "x", "y"]);
    expect(result.added).toBe(2);
  });
});
