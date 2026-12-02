import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerModificationTools } from "../../src/talk_to_figma_mcp/tools/modification-tools";
import { registerComponentTools } from "../../src/talk_to_figma_mcp/tools/component-tools";
import { filterFigmaNode } from "../../src/talk_to_figma_mcp/utils/figma-helpers";

jest.mock("../../src/talk_to_figma_mcp/utils/websocket", () => ({
  sendCommandToFigma: jest.fn().mockResolvedValue({ name: "Mock" }),
}));

const tools: Record<string, { schema: z.ZodObject<any>; handler: Function }> = {};
beforeAll(() => {
  const server = new McpServer({ name: "t", version: "1" }, { capabilities: { tools: {} } });
  const orig = server.tool.bind(server);
  jest.spyOn(server, "tool").mockImplementation((...args: any[]) => {
    if (args.length === 4) tools[args[0]] = { schema: z.object(args[2]), handler: args[3] };
    return (orig as any)(...args);
  });
  registerModificationTools(server);
  registerComponentTools(server);
});
const send = () => require("../../src/talk_to_figma_mcp/utils/websocket").sendCommandToFigma as jest.Mock;
async function call(name: string, args: any) {
  send().mockClear();
  await tools[name].handler(tools[name].schema.parse(args), { meta: {} });
  return send().mock.calls[0];
}

describe("layout/component tool params", () => {
  it("set_auto_layout forwards sizing params", async () => {
    const [cmd, p] = await call("set_auto_layout", {
      nodeId: "1", layoutSizingHorizontal: "FILL", primaryAxisSizingMode: "AUTO", counterAxisSpacing: "3", minWidth: "10", maxWidth: null,
    });
    expect(cmd).toBe("set_auto_layout");
    expect(p).toMatchObject({ layoutSizingHorizontal: "FILL", primaryAxisSizingMode: "AUTO", counterAxisSpacing: 3, minWidth: 10, maxWidth: null });
  });
  it("set_child_layout validates enums", async () => {
    const [cmd, p] = await call("set_child_layout", { nodeId: "1", layoutGrow: 1, layoutAlign: "STRETCH", layoutPositioning: "ABSOLUTE" });
    expect(cmd).toBe("set_child_layout");
    expect(p.layoutPositioning).toBe("ABSOLUTE");
    expect(() => tools.set_child_layout.schema.parse({ nodeId: "1", layoutSizingHorizontal: "BAD" })).toThrow();
  });
  it("set_stroke_style accepts dashPattern as JSON string", async () => {
    const [cmd, p] = await call("set_stroke_style", { nodeId: "1", dashPattern: "[4,4]", strokeBottomWeight: 2 });
    expect(cmd).toBe("set_stroke_style");
    expect(p.dashPattern).toEqual([4, 4]);
  });
  it("component property tools forward to plugin commands", async () => {
    expect((await call("get_component_properties", { nodeId: "1" }))[0]).toBe("get_component_properties");
    const [c, p] = await call("add_component_property", { nodeId: "1", name: "Icon", type: "BOOLEAN", defaultValue: true });
    expect([c, p.type, p.defaultValue]).toEqual(["add_component_property", "BOOLEAN", true]);
    expect((await call("edit_component_property", { nodeId: "1", name: "Icon", newName: "Ico" }))[0]).toBe("edit_component_property");
    expect((await call("delete_component_property", { nodeId: "1", name: "Icon" }))[0]).toBe("delete_component_property");
    const [, bp] = await call("bind_component_property", { nodeId: "1", field: "visible", propertyName: "Icon" });
    expect(bp.field).toBe("visible");
  });
  it("set_instance_variant accepts boolean values", async () => {
    const [, p] = await call("set_instance_variant", { nodeId: "1", properties: { Icon: false, Label: "x" } });
    expect(p.properties).toEqual({ Icon: false, Label: "x" });
  });
  it("filterFigmaNode keeps layout/stroke/effects/component extras", () => {
    const out = filterFigmaNode({ id: "1", name: "n", type: "FRAME", layout: { layoutMode: "HORIZONTAL" }, strokeInfo: { dashPattern: [1] }, effects: [{ type: "DROP_SHADOW" }], component: { x: 1 } });
    expect(out).toMatchObject({ layout: { layoutMode: "HORIZONTAL" }, strokeInfo: { dashPattern: [1] }, effects: [{ type: "DROP_SHADOW" }], component: { x: 1 } });
  });
});
