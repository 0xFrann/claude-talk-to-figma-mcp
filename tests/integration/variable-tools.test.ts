/**
 * MCP-side tests for the token tools: schemas accept the new params, payloads
 * reach the plugin unchanged, and results are summarised for the model.
 */
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerVariableTools } from "../../src/talk_to_figma_mcp/tools/variable-tools";
import { registerStyleTools } from "../../src/talk_to_figma_mcp/tools/style-tools";
import { filterFigmaNode } from "../../src/talk_to_figma_mcp/utils/figma-helpers";

jest.mock("../../src/talk_to_figma_mcp/utils/websocket", () => ({
  sendCommandToFigma: jest.fn().mockResolvedValue({}),
}));

function makeServer() {
  const server = new McpServer({ name: "test-server", version: "1.0.0" }, { capabilities: { tools: {} } });
  const handlers: Record<string, Function> = {};
  const schemas: Record<string, z.ZodObject<any>> = {};
  const originalTool = server.tool.bind(server);
  jest.spyOn(server, "tool").mockImplementation((...args: any[]) => {
    if (args.length === 4) {
      const [name, , schema, handler] = args;
      handlers[name] = handler;
      schemas[name] = z.object(schema);
    }
    return (originalTool as any)(...args);
  });
  registerVariableTools(server);
  registerStyleTools(server);

  const mockSend: jest.Mock = require("../../src/talk_to_figma_mcp/utils/websocket").sendCommandToFigma;
  async function call(toolName: string, args: any = {}) {
    const validated = schemas[toolName].parse(args);
    return handlers[toolName](validated, { meta: {} });
  }
  return { call, mockSend, schemas };
}

beforeEach(() => {
  require("../../src/talk_to_figma_mcp/utils/websocket").sendCommandToFigma.mockReset();
});

describe("set_variable tool", () => {
  it("passes alias, mode and metadata params and reports the alias", async () => {
    const { call, mockSend } = makeServer();
    mockSend.mockResolvedValueOnce({
      variableId: "VariableID:9",
      variableName: "color/surface",
      collectionName: "Semantic",
      modeName: "Oscuro",
      aliasOf: { id: "VariableID:2", name: "gray/900" },
      metadataChanged: ["codeSyntax", "scopes"],
    });
    const res = await call("set_variable", {
      collectionName: "Semantic",
      name: "color/surface",
      aliasOf: "gray/900",
      modeName: "Oscuro",
      scopes: '["FRAME_FILL","SHAPE_FILL"]',
      codeSyntax: { WEB: "var(--color-surface)" },
      hiddenFromPublishing: "false",
    });
    const [cmd, payload] = mockSend.mock.calls[0];
    expect(cmd).toBe("set_variable");
    expect(payload).toMatchObject({
      aliasOf: "gray/900",
      modeName: "Oscuro",
      scopes: ["FRAME_FILL", "SHAPE_FILL"],
      codeSyntax: { WEB: "var(--color-surface)" },
      hiddenFromPublishing: false,
    });
    expect(res.content[0].text).toBe(
      'Set variable "color/surface" in collection "Semantic" (ID: VariableID:9) as alias of "gray/900" (VariableID:2) in mode "Oscuro"; updated codeSyntax, scopes'
    );
  });

  it("still accepts the original raw-value call shape", async () => {
    const { call, mockSend } = makeServer();
    mockSend.mockResolvedValueOnce({ variableId: "V:1", variableName: "gray/100", collectionName: "Primitives" });
    const res = await call("set_variable", { collectionName: "Primitives", name: "gray/100", resolvedType: "COLOR", value: { r: 1, g: 1, b: 1, a: 1 } });
    expect(res.content[0].text).toBe('Set variable "gray/100" in collection "Primitives" (ID: V:1)');
  });

  it("rejects unknown scopes at the schema", () => {
    const { schemas } = makeServer();
    expect(() => schemas.set_variable.parse({ name: "x", scopes: ["PADDING"] })).toThrow();
  });
});

describe("create_variable_collection / set_variable_mode tools", () => {
  it("create_variable_collection accepts modes as a JSON string", async () => {
    const { call, mockSend } = makeServer();
    mockSend.mockResolvedValueOnce({ id: "VariableCollectionId:1", name: "Semantic", modes: [] });
    const res = await call("create_variable_collection", { name: "Semantic", modes: '["Claro","Oscuro"]' });
    expect(mockSend).toHaveBeenCalledWith("create_variable_collection", { name: "Semantic", modes: ["Claro", "Oscuro"] });
    expect(res.content[0].text).toContain('Created variable collection "Semantic"');
  });

  it("set_variable_mode forwards rename params", async () => {
    const { call, mockSend } = makeServer();
    mockSend.mockResolvedValueOnce({ collectionName: "Semantic", action: "rename", modeId: "1:0", modes: [{ modeId: "1:0", name: "Claro" }] });
    const res = await call("set_variable_mode", { collectionName: "Semantic", action: "rename", modeName: "Mode 1", newName: "Claro" });
    expect(mockSend).toHaveBeenCalledWith("set_variable_mode", {
      collectionName: "Semantic", action: "rename", modeName: "Mode 1", newName: "Claro",
    });
    expect(res.content[0].text).toContain('Renamed mode 1:0 in collection "Semantic"');
  });

  it("surfaces plugin errors", async () => {
    const { call, mockSend } = makeServer();
    mockSend.mockRejectedValueOnce(new Error("in addMode: Limited to 1 modes only"));
    const res = await call("set_variable_mode", { collectionName: "S", action: "add", newName: "Oscuro" });
    expect(res.content[0].text).toBe("Error setting variable mode: in addMode: Limited to 1 modes only");
  });
});

describe("bind_text_style_variables / create_text_style tools", () => {
  it("validates binding fields and forwards them", async () => {
    const { call, mockSend, schemas } = makeServer();
    mockSend.mockResolvedValueOnce({
      styleName: "Body/Regular",
      bound: [{ field: "fontSize", variableName: "font/size/md" }, { field: "lineHeight", variableName: null }],
    });
    const res = await call("bind_text_style_variables", {
      styleName: "Body/Regular",
      bindings: '{"fontSize":"font/size/md","lineHeight":null}',
    });
    expect(mockSend.mock.calls[0][1].bindings).toEqual({ fontSize: "font/size/md", lineHeight: null });
    expect(res.content[0].text).toContain('Bound text style "Body/Regular": fontSize → font/size/md, lineHeight unbound');
    expect(() => schemas.bind_text_style_variables.parse({ styleName: "x", bindings: { textCase: "v" } })).toThrow();
  });

  it("create_text_style forwards variables and paragraphSpacing", async () => {
    const { call, mockSend } = makeServer();
    mockSend.mockResolvedValueOnce({ id: "S:1", name: "Body/Regular", key: "k", bound: [{ field: "fontSize", variableName: "font/size/md" }] });
    const res = await call("create_text_style", {
      name: "Body/Regular", fontFamily: "Inter", fontSize: 14, paragraphSpacing: 4, variables: { fontSize: "font/size/md" },
    });
    expect(mockSend.mock.calls[0][1]).toMatchObject({ paragraphSpacing: 4, variables: { fontSize: "font/size/md" } });
    expect(res.content[0].text).toContain("Bound: fontSize → font/size/md");
  });
});

describe("apply_variable_to_node tool", () => {
  it("mentions expanded fields", async () => {
    const { call, mockSend } = makeServer();
    mockSend.mockResolvedValueOnce({
      nodeName: "Button", variableName: "space/4", field: "padding",
      boundFields: ["paddingLeft", "paddingRight", "paddingTop", "paddingBottom"],
    });
    const res = await call("apply_variable_to_node", { nodeId: "1:1", variableId: "space/4", field: "padding" });
    expect(res.content[0].text).toBe(
      'Bound variable "space/4" to field "padding" (paddingLeft, paddingRight, paddingTop, paddingBottom) on node "Button"'
    );
  });
});

describe("filterFigmaNode keeps variable bindings (read-bound-variables)", () => {
  it("keeps node and paint boundVariables, explicit modes, styles and opacity", () => {
    const alias = { type: "VARIABLE_ALIAS", id: "VariableID:1", name: "gray/100" };
    const out = filterFigmaNode({
      id: "1:1", name: "Card", type: "FRAME", opacity: 0.45,
      fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 }, boundVariables: { color: alias } }],
      strokes: [{ type: "SOLID", color: { r: 0, g: 0, b: 0, a: 1 }, boundVariables: { color: alias } }],
      boundVariables: { itemSpacing: alias },
      explicitVariableModes: { "VariableCollectionId:1": "1:1" },
      styles: { text: "S:1" },
    });
    expect(out.boundVariables).toEqual({ itemSpacing: alias });
    expect(out.fills[0].boundVariables).toEqual({ color: alias });
    expect(out.strokes[0].boundVariables).toEqual({ color: alias });
    expect(out.explicitVariableModes).toEqual({ "VariableCollectionId:1": "1:1" });
    expect(out.styles).toEqual({ text: "S:1" });
    expect(out.opacity).toBe(0.45);
  });
});

describe("rename_style / get_style_consumers tools", () => {
  it("rename_style forwards id and name and reports both names", async () => {
    const { call, mockSend, schemas } = makeServer();
    mockSend.mockResolvedValueOnce({ id: "S:1,", oldName: "Body/Bold", name: "Body/Semibold" });
    const res = await call("rename_style", { styleId: "S:1,", name: "Body/Semibold" });
    expect(mockSend).toHaveBeenCalledWith("rename_style", { styleId: "S:1,", name: "Body/Semibold" });
    expect(res.content[0].text).toBe('Renamed style "Body/Bold" → "Body/Semibold" (S:1,)');
    expect(() => schemas.rename_style.parse({ styleId: "S:1,", name: "" })).toThrow();
  });

  it("get_style_consumers forwards limit and returns the plugin result as JSON", async () => {
    const { call, mockSend } = makeServer();
    const result = { id: "S:1,", name: "Caption/Small", count: 1, consumers: [{ id: "1:2", name: "x", type: "TEXT" }] };
    mockSend.mockResolvedValueOnce(result);
    const res = await call("get_style_consumers", { styleId: "S:1,", limit: 10 });
    expect(mockSend).toHaveBeenCalledWith("get_style_consumers", { styleId: "S:1,", limit: 10 });
    expect(JSON.parse(res.content[0].text)).toEqual(result);
  });

  it("surfaces plugin errors", async () => {
    const { call, mockSend } = makeServer();
    mockSend.mockRejectedValueOnce(new Error("Style not found with ID: S:9"));
    const res = await call("rename_style", { styleId: "S:9", name: "x" });
    expect(res.content[0].text).toBe("Error renaming style: Style not found with ID: S:9");
  });
});
