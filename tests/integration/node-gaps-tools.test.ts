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

describe("run_script (MCP side)", () => {
  it("forwards the code and marks failures as errors", async () => {
    sendCommandToFigma.mockRejectedValueOnce(new Error("SCRIPT_FAILED: {}"));
    const { run_script } = tools();
    const response = await run_script.run({ code: "return 1", allowRemove: "false" });
    expect(sendCommandToFigma).toHaveBeenCalledWith("run_script", { code: "return 1", allowRemove: false });
    expect(response.isError).toBe(true);
    expect(run_script.schema.safeParse({ code: "" }).success).toBe(false);
  });
});
