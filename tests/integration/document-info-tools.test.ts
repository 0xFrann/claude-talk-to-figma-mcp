import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerDocumentTools } from "../../src/talk_to_figma_mcp/tools/document-tools";

jest.mock("../../src/talk_to_figma_mcp/utils/websocket", () => ({
  sendCommandToFigma: jest.fn(),
  joinChannel: jest.fn(),
}));

const send = () => require("../../src/talk_to_figma_mcp/utils/websocket").sendCommandToFigma as jest.Mock;

function getHandler() {
  const server = new McpServer({ name: "t", version: "1.0.0" }, { capabilities: { tools: {} } });
  let handler: Function = () => {};
  const original = server.tool.bind(server);
  jest.spyOn(server, "tool").mockImplementation((...args: any[]) => {
    if (args[0] === "get_document_info") handler = args[args.length - 1];
    return (original as any)(...args);
  });
  registerDocumentTools(server);
  return () => handler({}, { meta: {} });
}

function mockFigma(ping: unknown) {
  send().mockImplementation(async (command: string) => {
    if (command === "get_document_info") return { name: "Doc", id: "0:0" };
    if (command === "ping") {
      if (ping instanceof Error) throw ping;
      return ping;
    }
  });
}

beforeEach(() => send().mockReset());

describe("get_document_info file identity", () => {
  it("adds fileKey and fileName from the ping", async () => {
    mockFigma({ status: "ok", fileKey: "abc123", fileName: "Landing" });
    const res = await getHandler()();
    expect(send().mock.calls.map((c: any[]) => c[0])).toEqual(["get_document_info", "ping"]);
    expect(JSON.parse(res.content[0].text)).toEqual({ name: "Doc", id: "0:0", fileKey: "abc123", fileName: "Landing" });
    expect(res.content).toHaveLength(1);
  });

  it("sends the ping with a short explicit timeout", async () => {
    mockFigma({ status: "ok", fileKey: "abc123", fileName: "Landing" });
    await getHandler()();
    const pingCall = send().mock.calls.find((c: any[]) => c[0] === "ping");
    expect(pingCall[2]).toBe(12000);
  });

  it("says so when fileKey is null", async () => {
    mockFigma({ status: "ok", fileKey: null, fileName: "Draft" });
    const res = await getHandler()();
    expect(JSON.parse(res.content[0].text).fileKey).toBeNull();
    expect(res.content[1].text).toMatch(/fileKey is null/);
    expect(res.content[1].text).toContain("Draft");
  });

  it("still returns the document when the ping fails", async () => {
    mockFigma(new Error("timeout"));
    const res = await getHandler()();
    expect(JSON.parse(res.content[0].text).name).toBe("Doc");
    expect(res.content[1].text).toMatch(/unavailable.*timeout/);
  });
});
