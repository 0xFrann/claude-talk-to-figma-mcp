import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sendCommandToFigma } from "../utils/websocket";
import { coerceJson, coerceBoolean } from "../utils/schema-helpers";

export function registerBatchTools(server: McpServer): void {
  server.tool(
    "run_script",
    "Run a script in the Figma plugin with a bounded api, for loops and conditions in one call. It is interpreted, not evaluated, and supports a JavaScript subset: const/let, destructuring, if, for, for...of, while, arrows, template strings, spread, ?. and ??, array and string basics, Math, JSON, Object.keys/values/entries. No function, class, new, this, try/catch, regex or switch. End with return <JSON value>. api.run(command, params) does the writes allowed in apply_operations (atomic: an error or unawaited failure undoes all), api.get(id, fields), api.find({rootId, ...}) like find_nodes, api.variables(), api.remove(id) only with allowRemove (runs last). Nothing else of the plugin, including figma, is reachable.",
    {
      code: z.string().min(1).max(50000).describe("e.g. const r = await api.find({rootId: '1:2', types: ['TEXT']}); for (const n of r.nodes) await api.run('set_text_case', {nodeId: n.id, textCase: 'UPPER'}); return r.nodes.length;"),
      parentId: z.string().optional().describe("Default parent for creations"),
      allowRemove: coerceBoolean.optional().describe("Allow api.remove"),
      timeoutMs: z.coerce.number().int().min(1000).max(90000).optional(),
    },
    async (args) => {
      try {
        const result = await sendCommandToFigma("run_script", args);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text", text: `Error running script: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
      }
    }
  );

  server.tool(
    "apply_operations",
    "Run up to 200 write commands in one call, atomically: if one fails, the earlier ones are undone. Each operation is {command, params, ref?}; params are the plugin's (same names as the single tools, but without their string coercion or defaults; colors as params.color {r,g,b,a}); in id fields (nodeId, parentId, variableId...) a later operation can use \"$ref.id\". Creations need parentId. Allowed: create_rectangle/frame/text/ellipse/polygon/star/line/section, create_component_instance, clone_node, the node setters, apply_variable_to_node, set_variable, and delete_node only with allowDestructive (deletions run last).",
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
