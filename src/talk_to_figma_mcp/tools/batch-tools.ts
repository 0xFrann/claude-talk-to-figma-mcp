import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sendCommandToFigma } from "../utils/websocket";
import { coerceJson, coerceBoolean } from "../utils/schema-helpers";

export function registerBatchTools(server: McpServer): void {
  server.tool(
    "apply_operations",
    "Run up to 200 write commands in one call, atomically: if one fails, the earlier ones are undone. Each operation is {command, params, ref?}; params are the plugin's (same names as the single tools, but without their string coercion or defaults; colors as params.color {r,g,b,a}); in id fields (nodeId, parentId, variableId, effects[].variables.*...) a later operation can use \"$ref.id\". Creations need parentId. Allowed: create_rectangle/frame/text/ellipse/polygon/star/line/section, create_component_instance, clone_node, the node setters, insert_child, set_instance_variant, set_reactions (only on nodes created in the same batch, written as $ref or $ref.id; the plugin compares the parents around them after undoing and says what did not come back; no OVERLAY in set_reactions; use the single commands for nodes that exist), apply_variable_to_node, set_variable, create_effect_style, update_effect_style, and delete_node only with allowDestructive (deletions run last, after the tree is checked again; deleted nodes cannot be restored, so delete the old piece in a separate batch).",
    {
      operations: coerceJson(z.array(z.object({
        ref: z.string().regex(/^[A-Za-z0-9_-]+$/).optional(),
        command: z.string(),
        params: z.record(z.any()),
      })).min(1).max(200)),
      allowDestructive: coerceBoolean.optional().describe("Allow delete_node operations"),
    },
    async (args) => {
      try {
        const result = await sendCommandToFigma("apply_operations", args);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text", text: `Error applying operations: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
      }
    }
  );
}
