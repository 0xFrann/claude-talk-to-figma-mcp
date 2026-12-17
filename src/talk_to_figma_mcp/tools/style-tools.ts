import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sendCommandToFigma } from "../utils/applied";
import { textStyleBindingsSchema } from "./variable-tools";
import { coerceJson } from "../utils/schema-helpers";
import { effectVariablesSchema, collectionNameSchema, describeEffectWrite, boundVariablesSchema, blurShape } from "../utils/effect-bindings";

const styleEffectsSchema = coerceJson(
  z.array(
    z.object({
      type: z.enum(["DROP_SHADOW", "INNER_SHADOW", "LAYER_BLUR", "BACKGROUND_BLUR"]).describe("Effect type"),
      radius: z.number().optional().describe("Blur radius"),
      offset: z
        .object({
          x: z.number().describe("X offset"),
          y: z.number().describe("Y offset"),
        })
        .optional()
        .describe("Shadow offset"),
      color: z
        .object({
          r: z.number().min(0).max(1).describe("Red (0-1)"),
          g: z.number().min(0).max(1).describe("Green (0-1)"),
          b: z.number().min(0).max(1).describe("Blue (0-1)"),
          a: z.number().min(0).max(1).optional().describe("Alpha (0-1)"),
        })
        .optional()
        .describe("Effect color"),
      visible: z.boolean().optional().describe("Whether effect is visible"),
      spread: z.number().optional().describe("Spread radius for shadows"),
      blendMode: z.string().optional().describe("Blend mode (e.g., 'NORMAL', 'MULTIPLY')"),
      showShadowBehindNode: z.boolean().optional().describe("Drop shadows: show behind transparent areas"),
      variables: effectVariablesSchema,
      boundVariables: boundVariablesSchema,
      ...blurShape,
    })
  )
).describe("Array of effects to apply and store in the style");

/**
 * Register style creation tools to the MCP server
 * This module contains tools for creating reusable styles in Figma
 * @param server - The MCP server instance
 */
export function registerStyleTools(server: McpServer): void {
  server.tool(
    "get_style_consumers",
    "List the nodes that use a local style (id, name, type, page, fields), without walking a page.",
    {
      styleId: z.string().describe("Style id, e.g. 'S:abc…,'"),
      limit: z.number().int().positive().optional().describe("Max consumers to return (default 200)"),
    },
    async ({ styleId, limit }) => {
      try {
        const r = await sendCommandToFigma("get_style_consumers", { styleId, limit });
        return { content: [{ type: "text", text: JSON.stringify(r) }] };
      } catch (error) {
        return { content: [{ type: "text", text: `Error reading style consumers: ${error instanceof Error ? error.message : String(error)}` }] };
      }
    }
  );

  server.tool(
    "rename_style",
    "Rename a local style (text, paint, effect or grid) by its id. The id and every node using the style stay.",
    {
      styleId: z.string().describe("Style id, e.g. 'S:abc…,'"),
      name: z.string().min(1).describe("New name, e.g. 'Body/Semibold'"),
    },
    async ({ styleId, name }) => {
      try {
        const r = (await sendCommandToFigma("rename_style", { styleId, name })) as { id: string; oldName: string; name: string };
        return { content: [{ type: "text", text: `Renamed style "${r.oldName}" → "${r.name}" (${r.id})` }] };
      } catch (error) {
        return { content: [{ type: "text", text: `Error renaming style: ${error instanceof Error ? error.message : String(error)}` }] };
      }
    }
  );

  server.tool(
    "create_text_style",
    "Create a reusable text style (typography) in Figma's local styles. This is useful for design system consistency.",
    {
      name: z.string().describe("Name for the style (e.g., 'Heading/H1' or 'Body/Large')"),
      fontFamily: z.string().describe("Font family name (e.g., 'Inter', 'Roboto')"),
      fontStyle: z.string().optional().describe("Font style (e.g., 'Regular', 'Bold', 'Italic'). Defaults to 'Regular'."),
      fontSize: z.number().positive().describe("Font size in pixels"),
      letterSpacing: z.number().optional().describe("Letter spacing value (defaults to 0)"),
      letterSpacingUnit: z.enum(["PIXELS", "PERCENT"]).optional().describe("Letter spacing unit (PIXELS or PERCENT, defaults to PIXELS)"),
      lineHeight: z.number().optional().describe("Line height value"),
      lineHeightUnit: z.enum(["PIXELS", "PERCENT", "AUTO"]).optional().describe("Line height unit (PIXELS, PERCENT, or AUTO, defaults to AUTO if no value provided)"),
      textCase: z.enum(["ORIGINAL", "UPPER", "LOWER", "TITLE"]).optional().describe("Text case transformation"),
      textDecoration: z.enum(["NONE", "UNDERLINE", "STRIKETHROUGH"]).optional().describe("Text decoration type"),
      paragraphSpacing: z.number().min(0).optional().describe("Paragraph spacing in pixels"),
      variables: textStyleBindingsSchema.optional().describe(
        "Bind fields to variables (ID or exact name) after creating the style, e.g. {fontFamily: 'font/family/sans', fontSize: 'font/size/md', lineHeight: 'font/line-height/md'}. Fields: fontFamily, fontStyle, fontWeight, fontSize, lineHeight, letterSpacing, paragraphSpacing, paragraphIndent."
      ),
    },
    async ({
      name,
      fontFamily,
      fontStyle = "Regular",
      fontSize,
      letterSpacing = 0,
      letterSpacingUnit = "PIXELS",
      lineHeight,
      lineHeightUnit = "AUTO",
      textCase = "ORIGINAL",
      textDecoration = "NONE",
      paragraphSpacing,
      variables,
    }) => {
      try {
        const result = await sendCommandToFigma("create_text_style", {
          name,
          fontFamily,
          fontStyle,
          fontSize,
          letterSpacing,
          letterSpacingUnit,
          lineHeight,
          lineHeightUnit: lineHeight === undefined ? "AUTO" : lineHeightUnit,
          textCase,
          textDecoration,
          paragraphSpacing,
          variables,
        });

        const typedResult = result as {
          id: string;
          name: string;
          key: string;
          bound?: { field: string; variableName: string | null }[];
          warnings?: string[];
        };
        let text = `✅ Created text style "${typedResult.name}"\nID: ${typedResult.id}\nKey: ${typedResult.key}`;
        if (typedResult.bound && typedResult.bound.length > 0) {
          text += `\nBound: ${typedResult.bound.map((b) => `${b.field} → ${b.variableName}`).join(", ")}`;
        }
        if (typedResult.warnings && typedResult.warnings.length > 0) {
          text += `\nWarnings: ${typedResult.warnings.join("; ")}`;
        }
        return {
          content: [
            {
              type: "text",
              text,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `❌ Error creating text style: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "create_paint_style",
    "Create a reusable color/paint style (SOLID) in Figma's local styles.",
    {
      name: z.string().describe("Name for the style (e.g., 'Brand/Primary' or 'UI/Background')"),
      r: z.number().min(0).max(1).describe("Red component (0-1)"),
      g: z.number().min(0).max(1).describe("Green component (0-1)"),
      b: z.number().min(0).max(1).describe("Blue component (0-1)"),
      a: z.number().min(0).max(1).optional().describe("Alpha/opacity (0-1, default 1)"),
    },
    async ({ name, r, g, b, a = 1 }) => {
      try {
        const result = await sendCommandToFigma("create_paint_style", {
          name,
          r,
          g,
          b,
          a,
        });

        const typedResult = result as { id: string; name: string; key: string };
        return {
          content: [
            {
              type: "text",
              text: `✅ Created paint style "${typedResult.name}"\nID: ${typedResult.id}\nKey: ${typedResult.key}`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `❌ Error creating paint style: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "create_effect_style",
    "Create a reusable effect style (shadows, blurs) in Figma's local styles. Values can be bound to variables. Returns the style id and key.",
    {
      name: z.string().describe("Name for the style (e.g., 'Shadow/Medium' or 'Glass/Blur')"),
      effects: styleEffectsSchema,
      collectionName: collectionNameSchema,
    },
    async ({ name, effects, collectionName }) => {
      try {
        const result = await sendCommandToFigma("create_effect_style", {
          name,
          effects,
          collectionName,
        });

        const typedResult = result as { id: string; name: string; key: string; effectCount: number };
        return {
          content: [
            {
              type: "text",
              text: `✅ Created effect style "${typedResult.name}" with ${typedResult.effectCount} effect(s)\nID: ${typedResult.id}\nKey: ${typedResult.key}${describeEffectWrite(result)}`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `❌ Error creating effect style: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "update_effect_style",
    "Replace the effects of an existing local effect style by its id. The id stays, so nodes using the style follow. The list replaces every effect: take the current ones from get_styles, edit, and send them back with their boundVariables; the answer lists what got unbound. Nothing is changed if one value fails.",
    {
      styleId: z.string().describe("Style id, e.g. 'S:abc…,'"),
      effects: styleEffectsSchema,
      collectionName: collectionNameSchema,
    },
    async ({ styleId, effects, collectionName }) => {
      try {
        const result = await sendCommandToFigma("update_effect_style", { styleId, effects, collectionName });
        const r = result as { id: string; name: string; effectCount: number };
        return { content: [{ type: "text", text: `Updated effect style "${r.name}" (${r.id}) with ${r.effectCount} effect(s)${describeEffectWrite(result)}` }] };
      } catch (error) {
        return { content: [{ type: "text", text: `Error updating effect style: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
      }
    }
  );
}
