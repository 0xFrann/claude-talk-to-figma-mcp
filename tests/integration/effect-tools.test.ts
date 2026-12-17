import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

jest.mock("../../src/talk_to_figma_mcp/utils/websocket", () => ({ sendCommandToFigma: jest.fn() }));

import { sendCommandToFigma } from "../../src/talk_to_figma_mcp/utils/websocket";
import { registerStyleTools } from "../../src/talk_to_figma_mcp/tools/style-tools";
import { registerModificationTools } from "../../src/talk_to_figma_mcp/tools/modification-tools";

const send = sendCommandToFigma as jest.Mock;

function makeServer() {
  const tools: Record<string, { schema: z.ZodTypeAny; handler: (args: any) => Promise<any> }> = {};
  const server = {
    tool: (name: string, _description: string, shape: z.ZodRawShape, handler: any) => {
      tools[name] = { schema: z.object(shape), handler };
    },
  } as unknown as McpServer;
  registerStyleTools(server);
  registerModificationTools(server);
  return tools;
}

const effect = { type: "DROP_SHADOW", variables: { color: "color/shadow" } };
const calls = {
  set_effects: { nodeId: "1:1", effects: [effect] },
  create_effect_style: { name: "Shadow", effects: [effect] },
  update_effect_style: { styleId: "S:1", effects: [effect] },
} as const;

describe("effect tools with variables", () => {
  const tools = makeServer();
  beforeEach(() => send.mockReset());

  it.each(Object.keys(calls) as (keyof typeof calls)[])("%s sends the variables and names them", async (name) => {
    send.mockResolvedValue({ id: "S:1", name: "Shadow", effectCount: 1, bindings: [{ index: 0, field: "color", variableName: "color/shadow" }] });
    const args = tools[name].schema.parse({ ...calls[name], collectionName: "Tokens" });
    const res = await tools[name].handler(args);
    expect(send).toHaveBeenCalledWith(name, args);
    expect(args.effects[0].variables).toEqual(effect.variables);
    expect(res.content[0].text).toContain("Bound: effects.0.color → color/shadow");
  });

  it.each(Object.keys(calls) as (keyof typeof calls)[])("%s does not strip what the reads return", (name) => {
    const read = {
      type: "LAYER_BLUR", blurType: "PROGRESSIVE", radius: 4, startRadius: 0, startOffset: { x: 0, y: 0 }, endOffset: { x: 0, y: 1 },
      boundVariables: { radius: { type: "VARIABLE_ALIAS", id: "V:1", name: "size/blur" } },
    };
    expect(tools[name].schema.parse({ ...calls[name], effects: [read] }).effects[0]).toEqual(read);
  });

  it.each(["set_effects", "update_effect_style"] as const)("%s reports what it unbound and detached", async (name) => {
    send.mockResolvedValue({ name: "N", unbound: [{ index: 0, field: "color", variableName: "color/shadow" }], detachedStyleId: "S:9" });
    const res = await tools[name].handler(calls[name]);
    expect(res.content[0].text).toContain("effects.0.color was color/shadow");
    expect(res.content[0].text).toContain("Detached from effect style S:9");
  });

  it("rejects a field that cannot be bound", () => {
    const parsed = tools.update_effect_style.schema.safeParse({ styleId: "S:1", effects: [{ type: "DROP_SHADOW", variables: { blur: "x" } }] });
    expect(parsed.success).toBe(false);
  });

  it("reports the plugin error", async () => {
    send.mockRejectedValue(new Error("Style not found with ID: S:1"));
    const res = await tools.update_effect_style.handler(calls.update_effect_style);
    expect(res).toMatchObject({ isError: true });
    expect(res.content[0].text).toBe("Error updating effect style: Style not found with ID: S:1");
  });
});
