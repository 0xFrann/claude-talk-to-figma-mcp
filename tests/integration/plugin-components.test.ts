import { createHarness } from "../helpers/plugin-harness";

function setup() {
  const h = createHarness();
  const set = h.mk("2:1", "COMPONENT_SET", { componentPropertyDefinitions: {} as any });
  let n = 0;
  set.addComponentProperty = jest.fn((name: string, type: string, def: any) => {
    const key = type === "VARIANT" ? name : `${name}#${++n}:0`;
    set.componentPropertyDefinitions[key] = { type, defaultValue: def };
    return key;
  });
  set.editComponentProperty = jest.fn((key: string, p: any) => {
    const def = set.componentPropertyDefinitions[key];
    delete set.componentPropertyDefinitions[key];
    const nk = p.name ? `${p.name}#${key.split("#")[1]}` : key;
    set.componentPropertyDefinitions[nk] = { ...def, ...(p.defaultValue !== undefined ? { defaultValue: p.defaultValue } : {}) };
    return nk;
  });
  set.deleteComponentProperty = jest.fn((key: string) => { delete set.componentPropertyDefinitions[key]; });
  const variant = h.mk("2:2", "COMPONENT");
  set.appendChild(variant);
  return { h, set, variant };
}

describe("plugin: component properties", () => {
  it("add/get/edit/delete via base names", async () => {
    const { h, set } = setup();
    const add = await h.run("add_component_property", { nodeId: "2:1", name: "Label", type: "TEXT", defaultValue: "Hi" });
    expect(add.propertyName).toBe("Label#1:0");
    await h.run("add_component_property", { nodeId: "2:1", name: "Icon", type: "BOOLEAN", defaultValue: true });
    const got = await h.run("get_component_properties", { nodeId: "2:1" });
    expect(Object.keys(got.componentPropertyDefinitions)).toEqual(["Label#1:0", "Icon#2:0"]);
    const ed = await h.run("edit_component_property", { nodeId: "2:1", name: "Label", newName: "Title", defaultValue: "Yo" });
    expect(ed.propertyName).toBe("Title#1:0");
    expect(set.editComponentProperty).toHaveBeenCalledWith("Label#1:0", { name: "Title", defaultValue: "Yo" });
    await h.run("delete_component_property", { nodeId: "2:1", name: "Icon" });
    expect(set.deleteComponentProperty).toHaveBeenCalledWith("Icon#2:0");
    await expect(h.run("delete_component_property", { nodeId: "2:1", name: "Nope" })).rejects.toThrow(/not found/);
  });

  it("rejects invalid type, VARIANT on a lone component, and variant children", async () => {
    const { h, variant } = setup();
    await expect(h.run("add_component_property", { nodeId: "2:1", name: "x", type: "NUMBER", defaultValue: 1 })).rejects.toThrow(/Invalid type/);
    await expect(h.run("get_component_properties", { nodeId: variant.id })).rejects.toThrow(/variant/);
    h.mk("2:9", "COMPONENT");
    await expect(h.run("add_component_property", { nodeId: "2:9", name: "v", type: "VARIANT", defaultValue: "a" })).rejects.toThrow(/COMPONENT_SET/);
    h.mk("2:8", "FRAME");
    await expect(h.run("get_component_properties", { nodeId: "2:8" })).rejects.toThrow(/COMPONENT/);
  });

  it("bind_component_property binds characters/visible and unbinds", async () => {
    const { h, set, variant } = setup();
    await h.run("add_component_property", { nodeId: "2:1", name: "Label", type: "TEXT", defaultValue: "Hi" });
    await h.run("add_component_property", { nodeId: "2:1", name: "Icon", type: "BOOLEAN", defaultValue: true });
    const text = h.mk("2:3", "TEXT", { componentPropertyReferences: {} });
    const icon = h.mk("2:4", "FRAME", { componentPropertyReferences: {} });
    variant.appendChild(text);
    variant.appendChild(icon);
    await h.run("bind_component_property", { nodeId: "2:3", field: "characters", propertyName: "Label" });
    await h.run("bind_component_property", { nodeId: "2:4", field: "visible", propertyName: "Icon" });
    expect(text.componentPropertyReferences).toEqual({ characters: "Label#1:0" });
    expect(icon.componentPropertyReferences).toEqual({ visible: "Icon#2:0" });
    await h.run("bind_component_property", { nodeId: "2:4", field: "visible" });
    expect(icon.componentPropertyReferences).toEqual({});
    await expect(h.run("bind_component_property", { nodeId: "2:3", field: "fills", propertyName: "Label" })).rejects.toThrow(/Invalid field/);
    void set;
  });

  it("set_instance_variant sets boolean/text props resolving base names", async () => {
    const h = createHarness();
    const componentProperties: Record<string, any> = {
      "Label#1:0": { type: "TEXT" }, "Icon#2:0": { type: "BOOLEAN" }, size: { type: "VARIANT" },
    };
    const setProperties = jest.fn((values: Record<string, unknown>) => {
      Object.entries(values).forEach(([key, value]) => { componentProperties[key].value = value; });
    });
    h.mk("3:1", "INSTANCE", { componentProperties, setProperties });
    await h.run("set_instance_variant", { nodeId: "3:1", properties: { Label: "Go", Icon: false, size: "lg" } });
    // the variant goes first, the other properties after re-reading the instance
    expect(setProperties).toHaveBeenNthCalledWith(1, { size: "lg" });
    expect(setProperties).toHaveBeenNthCalledWith(2, { "Label#1:0": "Go", "Icon#2:0": false });
  });

  it("get_node_info on a component set returns definitions and references", async () => {
    const { h, set } = setup();
    set.exportAsync = async () => ({ document: { id: "2:1", type: "COMPONENT_SET", name: "S" } });
    await h.run("add_component_property", { nodeId: "2:1", name: "Label", type: "TEXT", defaultValue: "Hi" });
    const doc = await h.run("get_node_info", { nodeId: "2:1" });
    expect(doc.component.componentPropertyDefinitions["Label#1:0"].type).toBe("TEXT");
  });
});

describe("plugin: never fall back to figma.currentPage", () => {
  it("create_component_set appends to the source parent on another page", async () => {
    const h = createHarness();
    const frame = h.mk("4:0", "FRAME");
    h.pageB.appendChild(frame);
    const a = h.mk("4:1", "COMPONENT");
    const b = h.mk("4:2", "COMPONENT");
    frame.appendChild(a);
    frame.appendChild(b);
    const r = await h.run("create_component_set", { componentIds: ["4:1", "4:2"], name: "Btn" });
    expect(h.figma.combineAsVariants).toHaveBeenCalledWith([a, b], frame);
    const set = h.registry.get(r.id)!;
    expect(set.parent).toBe(frame);
    expect(h.pageA.children).toHaveLength(0);
  });

  it("create_component_set uses the page when components sit directly on another page", async () => {
    const h = createHarness();
    const a = h.mk("4:1", "COMPONENT");
    h.pageB.appendChild(a);
    const r = await h.run("create_component_set", { componentIds: ["4:1"] });
    expect(h.registry.get(r.id)!.parent).toBe(h.pageB);
    expect(h.pageA.children).toHaveLength(0);
  });

  it("create_component_set honours explicit parentId", async () => {
    const h = createHarness();
    const a = h.mk("4:1", "COMPONENT");
    h.pageB.appendChild(a);
    const r = await h.run("create_component_set", { componentIds: ["4:1"], parentId: "0:2" });
    expect(h.registry.get(r.id)!.parent).toBe(h.pageB);
  });

  it.each(["RECTANGLE", "FRAME"])("create_component_from_node (%s fallback) keeps result on the source page", async (type) => {
    const h = createHarness();
    h.pageB.loaded = true;
    const node = h.mk("5:1", type, { x: 1, y: 2, width: 10, height: 10, children: [], clone() { return h.mk("5:9", type); }, resize() {} });
    h.pageB.appendChild(node);
    // force the manual (non createComponentFromNode) path
    const r = await h.run("create_component_from_node", { nodeId: "5:1", name: "C" });
    const comp = h.registry.get(r.id)!;
    expect(comp.parent).toBe(h.pageB);
    expect(h.pageA.children).toHaveLength(0);
  });

  it("create_component_from_node with node nested in a frame on another page", async () => {
    const h = createHarness();
    const frame = h.mk("5:0", "FRAME");
    h.pageB.appendChild(frame);
    const node = h.mk("5:1", "RECTANGLE", { x: 0, y: 0, width: 10, height: 10, clone() { return h.mk("5:9", "RECTANGLE"); } });
    frame.appendChild(node);
    const r = await h.run("create_component_from_node", { nodeId: "5:1" });
    expect(h.registry.get(r.id)!.parent).toBe(frame);
    expect(h.pageA.children).toHaveLength(0);
  });
});
