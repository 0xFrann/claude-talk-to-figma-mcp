import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTools } from "../../src/talk_to_figma_mcp/tools";

jest.mock("../../src/talk_to_figma_mcp/utils/websocket", () => ({
  sendCommandToFigma: jest.fn(),
  joinChannel: jest.fn(),
}));

const { sendCommandToFigma } = jest.requireMock("../../src/talk_to_figma_mcp/utils/websocket");

function toolHandlers() {
  const handlers: Record<string, (args: any, extra?: any) => Promise<any>> = {};
  const server = {
    tool: (name: string, ...rest: any[]) => { handlers[name] = rest[rest.length - 1]; },
  } as unknown as McpServer;
  registerTools(server);
  return handlers;
}

describe("write tools show what Figma kept", () => {
  it("appends the values read back", async () => {
    sendCommandToFigma.mockResolvedValueOnce({ name: "Card", applied: { width: 120.001, height: 16 } });
    const response = await toolHandlers().resize_node({ nodeId: "1:1", width: 120, height: 16 });
    expect(response.content[1].text).toBe('Applied (read back from Figma): {"width":120.001,"height":16}');
    expect(response.isError).toBeUndefined();
  });

  it("marks NOT_APPLIED as an error", async () => {
    sendCommandToFigma.mockRejectedValueOnce(new Error('NOT_APPLIED: {"command":"move_node"}'));
    const response = await toolHandlers().move_node({ nodeId: "1:1", x: 1, y: 2 });
    expect(response.isError).toBe(true);
  });
});
