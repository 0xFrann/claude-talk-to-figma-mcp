import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTools } from "../../src/talk_to_figma_mcp/tools";

jest.mock("../../src/talk_to_figma_mcp/utils/websocket", () => ({
  sendCommandToFigma: jest.fn(),
  joinChannel: jest.fn(),
}));

const { sendCommandToFigma } = jest.requireMock("../../src/talk_to_figma_mcp/utils/websocket");

function tools() {
  const found: Record<string, { schema: z.ZodObject<any>; run: (args: any) => Promise<any> }> = {};
  const server = {
    tool: (name: string, _description: string, shape: any, handler: any) => {
      found[name] = { schema: z.object(shape), run: (args) => handler(found[name].schema.parse(args), {}) };
    },
  } as unknown as McpServer;
  registerTools(server);
  return found;
}

beforeEach(() => sendCommandToFigma.mockReset());

describe("node gap tools (MCP side)", () => {
  it("set_text_properties accepts JSON ranges, forwards them and rejects bad truncation", async () => {
    sendCommandToFigma.mockResolvedValue({ name: "T", maxLines: 2 });
    const { set_text_properties } = tools();
    const response = await set_text_properties.run({ nodeId: "1:1", maxLines: "2", ranges: '[{"start":0,"end":3,"variableId":"V:1"}]' });
    expect(sendCommandToFigma).toHaveBeenCalledWith("set_text_properties", { nodeId: "1:1", maxLines: 2, ranges: [{ start: 0, end: 3, variableId: "V:1" }] });
    expect(response.content[0].text).toContain('"maxLines":2');
    expect(set_text_properties.schema.safeParse({ nodeId: "1:1", textTruncation: "CLIP" }).success).toBe(false);
  });

  it("set_text_properties forwards textAutoResize and rejects unknown values", async () => {
    sendCommandToFigma.mockResolvedValue({ name: "T", textAutoResize: "HEIGHT" });
    const { set_text_properties } = tools();
    const response = await set_text_properties.run({ nodeId: "1:1", textAutoResize: "HEIGHT" });
    expect(sendCommandToFigma).toHaveBeenCalledWith("set_text_properties", { nodeId: "1:1", textAutoResize: "HEIGHT" });
    expect(response.content[0].text).toContain('"textAutoResize":"HEIGHT"');
    expect(set_text_properties.schema.safeParse({ nodeId: "1:1", textAutoResize: "FILL" }).success).toBe(false);
  });

  it("set_node_properties forwards arcData and isExposedInstance and reports them", async () => {
    sendCommandToFigma.mockResolvedValue({ name: "E", arcData: { innerRadius: 0.5 }, isExposedInstance: true });
    const { set_node_properties } = tools();
    const response = await set_node_properties.run({ nodeId: "1:1", arcData: '{"innerRadius":0.5}', isExposedInstance: "true" });
    expect(sendCommandToFigma).toHaveBeenCalledWith("set_node_properties", expect.objectContaining({ arcData: { innerRadius: 0.5 }, isExposedInstance: true }));
    expect(response.content[0].text).toContain('arcData={"innerRadius":0.5}, isExposedInstance=true');
    expect(set_node_properties.schema.safeParse({ nodeId: "1:1", arcData: { innerRadius: 2 } }).success).toBe(false);
  });

  it("set_auto_layout accepts GRID with its counts and gaps", async () => {
    sendCommandToFigma.mockResolvedValue({ name: "G" });
    const { set_auto_layout } = tools();
    await set_auto_layout.run({ nodeId: "1:1", layoutMode: "GRID", gridRowCount: "2", gridColumnCount: 3, gridRowGap: 4, gridColumnGap: 8 });
    expect(sendCommandToFigma).toHaveBeenCalledWith("set_auto_layout", { nodeId: "1:1", layoutMode: "GRID", gridRowCount: 2, gridColumnCount: 3, gridRowGap: 4, gridColumnGap: 8 });
    expect(set_auto_layout.schema.safeParse({ nodeId: "1:1", gridRowCount: 0 }).success).toBe(false);
  });
});

describe("find_nodes (MCP side)", () => {
  it("accepts JSON arrays and returns the page as JSON", async () => {
    sendCommandToFigma.mockResolvedValue({ nodes: [], scanned: 3, nextCursor: null });
    const { find_nodes } = tools();
    const response = await find_nodes.run({ rootId: "0:1", types: '["TEXT"]', rawValues: "true" });
    expect(sendCommandToFigma).toHaveBeenCalledWith("find_nodes", { rootId: "0:1", types: ["TEXT"], rawValues: true });
    expect(response.content[0].text).toBe('{"nodes":[],"scanned":3,"nextCursor":null}');
    expect(find_nodes.schema.safeParse({ rootId: "0:1", limit: 5000 }).success).toBe(false);
  });
});

describe("get_design_context (MCP side)", () => {
  it("returns the tree as JSON and attaches the screenshot", async () => {
    sendCommandToFigma.mockResolvedValueOnce({ tree: { id: "1:1" } }).mockResolvedValueOnce({ imageData: "aGk=", mimeType: "image/png" });
    const response = await tools().get_design_context.run({ nodeId: "1:1" });
    expect(response.content).toEqual([
      { type: "text", text: '{"tree":{"id":"1:1"}}' },
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ]);
  });

  it("still answers when the screenshot fails", async () => {
    sendCommandToFigma.mockResolvedValueOnce({ tree: {} }).mockRejectedValueOnce(new Error("timeout"));
    const response = await tools().get_design_context.run({ nodeId: "1:1" });
    expect(response.content[1].text).toBe("No screenshot: timeout");
  });
});

describe("set_annotation tool (MCP side)", () => {
  it("keeps the old payload when only nodeId and label are given", async () => {
    sendCommandToFigma.mockResolvedValue({ name: "F", annotationCount: 2, labels: ["a", "b"] });
    const { set_annotation } = tools();
    const response = await set_annotation.run({ nodeId: "1:1", label: "b" });
    expect(sendCommandToFigma).toHaveBeenCalledWith("set_annotation", { nodeId: "1:1", label: "b" });
    expect(response.content[0].text).toContain("Added annotation \"b\"");
    expect(response.content[0].text).toContain("2 total annotations");
  });

  it("says how many annotations a list appended", async () => {
    sendCommandToFigma.mockResolvedValue({ name: "F", annotationCount: 3, added: 2, labels: ["a", "x", "y"] });
    const { set_annotation } = tools();
    const response = await set_annotation.run({ nodeId: "1:1", annotations: ["x", "y"] });
    expect(response.content[0].text).toContain("Added 2 annotation(s)");
  });

  it("forwards mode, index and a JSON annotations list, and reports the count", async () => {
    sendCommandToFigma.mockResolvedValue({ name: "F", annotationCount: 1, labels: ["x"] });
    const { set_annotation } = tools();
    const replaced = await set_annotation.run({ nodeId: "1:1", mode: "replace", annotations: '["x"]' });
    expect(sendCommandToFigma).toHaveBeenCalledWith("set_annotation", { nodeId: "1:1", mode: "replace", annotations: ["x"] });
    expect(replaced.content[0].text).toContain("1 annotations now");
    sendCommandToFigma.mockResolvedValue({ name: "F", annotationCount: 0, labels: [] });
    const deleted = await set_annotation.run({ nodeId: "1:1", mode: "delete", index: "0" });
    expect(sendCommandToFigma).toHaveBeenLastCalledWith("set_annotation", { nodeId: "1:1", mode: "delete", index: 0 });
    expect(deleted.content[0].text).toContain("0 annotations left");
  });

  it("rejects an unknown mode and a negative index; returns plugin errors as text", async () => {
    const { set_annotation } = tools();
    expect(() => set_annotation.run({ nodeId: "1:1", mode: "wipe" })).toThrow();
    expect(() => set_annotation.run({ nodeId: "1:1", mode: "delete", index: -1 })).toThrow();
    sendCommandToFigma.mockRejectedValue(new Error("Index 4 is out of range"));
    const response = await set_annotation.run({ nodeId: "1:1", mode: "delete", index: 4 });
    expect(response.content[0].text).toBe("Error setting annotation: Index 4 is out of range");
  });
});
