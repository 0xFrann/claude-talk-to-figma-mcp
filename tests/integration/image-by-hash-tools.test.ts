import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerImageTools } from "../../src/talk_to_figma_mcp/tools/image-tools";
import { registerModificationTools } from "../../src/talk_to_figma_mcp/tools/modification-tools";

jest.mock("../../src/talk_to_figma_mcp/utils/websocket", () => ({
  sendCommandToFigma: jest.fn().mockResolvedValue({ name: "Mock", imageHash: "h1", scaleMode: "FILL" }),
}));

function capture(register: (s: McpServer) => void, toolName: string) {
  const server = new McpServer({ name: "t", version: "1.0.0" }, { capabilities: { tools: {} } });
  let handler: Function = () => {};
  let schema: z.ZodObject<any> = z.object({});
  const original = server.tool.bind(server);
  jest.spyOn(server, "tool").mockImplementation((...args: any[]) => {
    if (args.length === 4 && args[0] === toolName) {
      handler = args[3];
      schema = z.object(args[2]);
    }
    return (original as any)(...args);
  });
  register(server);
  return { call: async (a: any) => handler(schema.parse(a), { meta: {} }), schema };
}

const send = () => require("../../src/talk_to_figma_mcp/utils/websocket").sendCommandToFigma as jest.Mock;

beforeEach(() => send().mockClear());

describe("set_image_fill with imageHash", () => {
  it("sends only the hash", async () => {
    const t = capture(registerImageTools, "set_image_fill");
    await t.call({ nodeId: "1:1", imageHash: "h1" });
    expect(send().mock.calls[0][0]).toBe("set_image_fill");
    expect(send().mock.calls[0][1]).toEqual({ nodeId: "1:1", imageHash: "h1", scaleMode: "FILL" });
  });

  it("keeps the source payload unchanged", async () => {
    const t = capture(registerImageTools, "set_image_fill");
    await t.call({ nodeId: "1:1", imageSource: "http://x/y.png", sourceType: "url", scaleMode: "FIT" });
    expect(send().mock.calls[0][1]).toEqual({ nodeId: "1:1", imageSource: "http://x/y.png", sourceType: "url", scaleMode: "FIT" });
  });

  it("rejects both, and neither, without calling Figma", async () => {
    const t = capture(registerImageTools, "set_image_fill");
    await expect(t.call({ nodeId: "1:1", imageHash: "h1", imageSource: "x", sourceType: "url" })).rejects.toThrow(/not both/);
    await expect(t.call({ nodeId: "1:1" })).rejects.toThrow(/imageSource \+ sourceType, or imageHash/);
    await expect(t.call({ nodeId: "1:1", imageSource: "x" })).rejects.toThrow(/imageSource \+ sourceType, or imageHash/);
    expect(send()).not.toHaveBeenCalled();
  });

  it("rejects an empty hash in the schema", () => {
    const t = capture(registerImageTools, "set_image_fill");
    expect(t.schema.safeParse({ nodeId: "1:1", imageHash: "" }).success).toBe(false);
  });
});

describe("set_image with imageHash", () => {
  it("sends only the hash", async () => {
    const t = capture(registerModificationTools, "set_image");
    await t.call({ nodeId: "1:1", imageHash: "h1", scaleMode: "CROP" });
    expect(send().mock.calls[0][1]).toEqual({ nodeId: "1:1", imageHash: "h1", scaleMode: "CROP" });
  });

  it("keeps the imageData payload unchanged", async () => {
    const t = capture(registerModificationTools, "set_image");
    await t.call({ nodeId: "1:1", imageData: "AAAA" });
    expect(send().mock.calls[0][1]).toEqual({ nodeId: "1:1", imageData: "AAAA", scaleMode: "FILL" });
  });

  it("returns an error for both or neither, without calling Figma", async () => {
    const t = capture(registerModificationTools, "set_image");
    for (const args of [{ nodeId: "1:1", imageHash: "h1", imageData: "AAAA" }, { nodeId: "1:1" }]) {
      const r = await t.call(args);
      expect(r.content[0].text).toMatch(/exactly one of imageData or imageHash/);
    }
    expect(send()).not.toHaveBeenCalled();
  });
});
