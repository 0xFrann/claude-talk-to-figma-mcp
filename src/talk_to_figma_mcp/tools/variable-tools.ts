import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sendCommandToFigma } from "../utils/applied";
import { coerceJson, coerceBoolean } from "../utils/schema-helpers";
import { parseFileKey } from "../utils/connect-file";

const VARIABLE_SCOPES = [
  "ALL_SCOPES", "TEXT_CONTENT", "CORNER_RADIUS", "WIDTH_HEIGHT", "GAP",
  "ALL_FILLS", "FRAME_FILL", "SHAPE_FILL", "TEXT_FILL", "STROKE_COLOR",
  "STROKE_FLOAT", "EFFECT_FLOAT", "EFFECT_COLOR", "OPACITY", "COLOR_OPACITY",
  "FONT_FAMILY", "FONT_STYLE", "FONT_WEIGHT", "FONT_SIZE", "LINE_HEIGHT",
  "LETTER_SPACING", "PARAGRAPH_SPACING", "PARAGRAPH_INDENT",
] as const;

export const TEXT_STYLE_BINDABLE_FIELDS = [
  "fontFamily", "fontStyle", "fontWeight", "fontSize",
  "lineHeight", "letterSpacing", "paragraphSpacing", "paragraphIndent",
] as const;

/** Map of text style field → variable ID or exact name (null unbinds). */
export const textStyleBindingsSchema = coerceJson(
  z.record(z.enum(TEXT_STYLE_BINDABLE_FIELDS), z.string().nullable())
);

function errorResult(prefix: string, error: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: `${prefix}: ${error instanceof Error ? error.message : String(error)}`,
      },
    ],
  };
}

function jsonResult(summary: string, data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: `${summary}\n${JSON.stringify(data, null, 2)}`,
      },
    ],
  };
}

const deletionTargets = coerceJson(z.array(z.object({ id: z.string().min(1), name: z.string().min(1) })));

interface DeleteVariablesResult {
  dryRun: boolean;
  target: { collections: unknown[]; variableCount: number; variables?: unknown[]; variablesOmitted?: number };
  canDelete?: boolean;
  refusedBecause?: string | null;
  inUse: boolean;
  unfinished?: boolean;
  checked?: { pages: number; pagesInFile: number };
  users?: Record<string, number>;
  uses?: unknown[];
  leftWithoutVariable?: unknown[];
  usesOmitted?: number;
  notChecked?: unknown[];
  notCheckedCount?: number;
  boundMeanwhile?: unknown[];
  boundMeanwhileTotal?: number;
  boundMeanwhileOmitted?: number;
  changedNotRead?: number;
  lastMomentNotChecked?: string;
  figmaHidden?: string;
  deleteStopsFigma?: { seconds: number; note: string };
  deleted?: { collections: number; variables: number };
}

/** In words, the lists of the answer that do not have everything. */
function cutLists(result: DeleteVariablesResult): string {
  const shown = (list: unknown[] | undefined, total: number, what: string) => ` The list of ${what} is cut: it has ${list?.length ?? 0} of ${total}.`;
  const uses = result.leftWithoutVariable ?? result.uses;
  let text = "";
  if (result.target.variablesOmitted) text += shown(result.target.variables, result.target.variableCount, "variables");
  if (result.usesOmitted) text += shown(uses, (uses?.length ?? 0) + result.usesOmitted, result.deleted ? "leftWithoutVariable" : "uses");
  if ((result.notCheckedCount ?? 0) > (result.notChecked?.length ?? 0)) text += shown(result.notChecked, result.notCheckedCount!, "notChecked");
  if (result.boundMeanwhileOmitted) text += shown(result.boundMeanwhile, result.boundMeanwhileTotal!, "boundMeanwhile");
  return text;
}

/** The plugin's own answers (DELETE_VARIABLES_CODE in code.js). They say what happened to the variables. */
const DELETE_ANSWERED = /^(WRONG_FILE|NOT_MATCHED|NOT_CHECKED|IN_USE|CALLER_GONE|NOT_DELETED|PARTLY_DELETED|NOT_CONFIRMED|Missing |Invalid )/;
/** The command never reached a plugin. */
const DELETE_NOT_SENT = /^(Not connected to Figma|Must join a channel|No Figma plugin connected|Command queue is full|delete_variables was not run)/;

const DELETE_UNKNOWN =
  "UNKNOWN RESULT: the connection failed after the delete was sent, so it may have happened, or still be running. Do not send the delete again. " +
  "To find out, connect again and repeat the same call as a dry run (without dryRun: false): NOT_MATCHED with \"is not in this file\" means it was deleted; " +
  "a normal report means it was not. The connection said";

/**
 * Register variable tools to the MCP server
 * This module contains tools for managing Figma Variables (design tokens)
 * @param server - The MCP server instance
 */
export function registerVariableTools(server: McpServer): void {
  // Get Variables Tool
  server.tool(
    "get_variables",
    "List all variable collections and their variables in the current Figma file. Returns collections with their modes and variables, including description, scopes, codeSyntax and hiddenFromPublishing. Alias values are returned as {type:\"VARIABLE_ALIAS\", id, name, collectionName}.",
    {
      collectionId: z.string().optional().describe("Only return this collection"),
      collectionName: z.string().optional().describe("Only return the collection with this name"),
    },
    async ({ collectionId, collectionName }) => {
      try {
        const result = await sendCommandToFigma("get_variables", { collectionId, collectionName });
        const typedResult = result as { collections: any[] };
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(typedResult, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error getting variables: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // Set Variable Tool
  server.tool(
    "set_variable",
    "Create or update a variable in a Figma variable collection. Creates the collection if collectionName is provided and it doesn't exist. " +
      "The value can be raw (COLOR/FLOAT/STRING/BOOLEAN) or an alias of another variable (aliasOf, or value {type:\"VARIABLE_ALIAS\", id}). " +
      "Pick the mode with modeId or modeName (default mode if omitted). Also sets description, scopes, hiddenFromPublishing and codeSyntax.",
    {
      variableId: z.string().optional().describe("ID of an existing variable to update (instead of collection + name)"),
      collectionId: z.string().optional().describe("ID of an existing variable collection"),
      collectionName: z.string().optional().describe("Name for a new collection (used if collectionId not provided)"),
      name: z.string().optional().describe("Variable name, e.g. 'color/surface' (required unless variableId is given). With variableId, a different name renames the variable (id and bindings stay)."),
      resolvedType: z.enum(["COLOR", "FLOAT", "STRING", "BOOLEAN"]).optional().describe("Variable type. Required to create a variable with a raw value; inferred from the existing variable or the alias target otherwise."),
      value: z.any().optional().describe("Variable value. COLOR: {r,g,b,a} (0-1). FLOAT: number. STRING: string. BOOLEAN: boolean. Or an alias {type:\"VARIABLE_ALIAS\", id:\"VariableID:…\"}."),
      aliasOf: z.string().optional().describe("Make the value an alias of this variable: its ID (VariableID:…) or exact name, e.g. 'gray/100'. Must have the same type."),
      aliasCollectionName: z.string().optional().describe("Collection to look up aliasOf by name in (needed when the name exists in several collections)"),
      modeId: z.string().optional().describe("Mode ID to set the value for (uses default mode if omitted)"),
      modeName: z.string().optional().describe("Mode name to set the value for, e.g. 'Oscuro' (alternative to modeId)"),
      description: z.string().optional().describe("Variable description"),
      scopes: coerceJson(z.array(z.enum(VARIABLE_SCOPES))).optional().describe("Where the variable can be applied, e.g. ['FRAME_FILL','SHAPE_FILL'] or ['GAP']. ALL_SCOPES cannot be combined with others. Not supported for BOOLEAN."),
      hiddenFromPublishing: coerceBoolean.optional().describe("Hide the variable from library publishing (typical for primitives)"),
      codeSyntax: coerceJson(
        z.object({
          WEB: z.string().nullable().optional(),
          ANDROID: z.string().nullable().optional(),
          iOS: z.string().nullable().optional(),
        })
      ).optional().describe("Code syntax per platform, e.g. {WEB: 'var(--color-surface)'}. null or '' removes it."),
    },
    async (params) => {
      try {
        const result = await sendCommandToFigma("set_variable", params);
        const typedResult = result as {
          variableId: string;
          variableName: string;
          collectionName: string;
          modeName?: string;
          aliasOf?: { id: string; name: string };
          metadataChanged?: string[];
        };
        let text = `Set variable "${typedResult.variableName}" in collection "${typedResult.collectionName}" (ID: ${typedResult.variableId})`;
        if (typedResult.aliasOf) {
          text += ` as alias of "${typedResult.aliasOf.name}" (${typedResult.aliasOf.id})`;
        }
        if (typedResult.modeName) {
          text += ` in mode "${typedResult.modeName}"`;
        }
        if (typedResult.metadataChanged && typedResult.metadataChanged.length > 0) {
          text += `; updated ${typedResult.metadataChanged.join(", ")}`;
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
        return errorResult("Error setting variable", error);
      }
    }
  );

  // Create Variable Collection Tool
  server.tool(
    "create_variable_collection",
    "Create a variable collection with named modes, e.g. name 'Semantic', modes ['Claro','Oscuro']. The first name replaces Figma's default 'Mode 1'. Mode count is limited by the Figma plan (Professional 10, Organization 20).",
    {
      name: z.string().describe("Collection name"),
      modes: coerceJson(z.array(z.string().min(1))).optional().describe("Mode names in order; the first becomes the default mode"),
    },
    async ({ name, modes }) => {
      try {
        const result = (await sendCommandToFigma("create_variable_collection", { name, modes })) as {
          id: string;
          name: string;
        };
        return jsonResult(`Created variable collection "${result.name}" (ID: ${result.id})`, result);
      } catch (error) {
        return errorResult("Error creating variable collection", error);
      }
    }
  );

  // Set Variable Mode Tool
  server.tool(
    "set_variable_mode",
    "Add, rename or remove a mode in a variable collection. add: newName. rename: modeId or modeName + newName (e.g. rename 'Mode 1' to 'Claro'). remove: modeId or modeName (the last mode cannot be removed).",
    {
      collectionId: z.string().optional().describe("ID of the variable collection"),
      collectionName: z.string().optional().describe("Name of the variable collection (alternative to collectionId)"),
      action: z.enum(["add", "rename", "remove"]).describe("What to do with the mode"),
      modeId: z.string().optional().describe("Mode ID to rename or remove"),
      modeName: z.string().optional().describe("Mode name to rename or remove (alternative to modeId)"),
      newName: z.string().optional().describe("Name of the new mode (add) or new name (rename)"),
    },
    async (params) => {
      try {
        const result = (await sendCommandToFigma("set_variable_mode", params)) as {
          collectionName: string;
          action: string;
          modeId: string;
          modes: { modeId: string; name: string }[];
        };
        const verb = { add: "Added", rename: "Renamed", remove: "Removed" }[result.action] || result.action;
        return jsonResult(`${verb} mode ${result.modeId} in collection "${result.collectionName}"`, result);
      } catch (error) {
        return errorResult("Error setting variable mode", error);
      }
    }
  );

  // Delete Variables Tool
  server.tool(
    "delete_variables",
    "Delete local variables, or whole variable collections with everything in them. A DRY RUN unless dryRun is false: it lists what would be deleted (variables, modes) and who uses it, and changes nothing. " +
      "Needs the file and, for each thing, its id AND its exact name (get_variables gives both); if one does not match, nothing is deleted. " +
      "Checks every page (loading them), styles, aliases from other variables, text ranges, table cells, component properties, prototype actions, motion, and explicit modes on layers and pages. " +
      "Deleting is refused if anything uses them (IN_USE; allowInUse overrides it and the answer lists what was left without its variable), if something could not be checked (NOT_CHECKED, no override), and for library collections. " +
      "A big file takes more than one call: when the answer says the check is not finished, call again with the same parameters and it goes on from there. What was checked is kept 15 minutes, also for the call with dryRun: false; what changes meanwhile is read again. " +
      "UNKNOWN RESULT means the connection failed and the delete may have happened: repeat the dry run to find out. " +
      "Other files that use them from a library are not visible from here: the answer says so. Returns the counts of the file before and after, read again from Figma. It holds the file's queue up to timeLimitSeconds per call. The person can go on working in Figma, except in the last check before deleting: the dry run says for about how many seconds.",
    {
      file: z.string().describe("Link or fileKey of the Figma file to delete from. Refused with WRONG_FILE if the connected plugin is in another file"),
      collections: deletionTargets.optional().describe("Whole collections to delete: [{id: 'VariableCollectionId:…', name: 'exact name'}]"),
      variables: deletionTargets.optional().describe("Single variables to delete; their collection stays: [{id: 'VariableID:…', name: 'exact/name'}]"),
      dryRun: coerceBoolean.optional().describe("Default true: only report. Pass false to delete"),
      allowInUse: coerceBoolean.optional().describe("Default false. true deletes even if something in the file uses them"),
      timeLimitSeconds: z.coerce.number().min(1).max(75).optional().describe("Time for this call (default 60). If it runs out, nothing is deleted and the next call goes on"),
    },
    async ({ file, ...params }) => {
      let sent = false;
      try {
        const fileKey = parseFileKey(file);
        sent = true;
        const result = (await sendCommandToFigma("delete_variables", { ...params, fileKey })) as DeleteVariablesResult;
        let summary: string;
        if (result.unfinished) {
          summary = `NOT FINISHED, nothing was deleted: ${result.checked?.pages} of ${result.checked?.pagesInFile} pages read. ` +
            "Call again with the same parameters to go on from here.";
        } else if (result.dryRun) {
          summary = `DRY RUN, nothing was deleted. It would delete ${result.target.collections.length} collection(s) and ${result.target.variableCount} variable(s). ` +
            (result.canDelete
              ? "Repeat with dryRun: false to delete." +
                (result.deleteStopsFigma ? ` ${result.deleteStopsFigma.note}: tell whoever is using the file.` : "")
              : `It would be refused: ${result.refusedBecause}.`);
        } else {
          summary = `Deleted ${result.deleted?.collections} collection(s) and ${result.deleted?.variables} variable(s), confirmed by reading the file again.` +
            (result.inUse ? " They were in use: leftWithoutVariable lists what lost its variable." : "") +
            (result.boundMeanwhile?.length
              ? ` WARNING: ${result.boundMeanwhileTotal} layer(s) were bound to them just before the delete and lost their variable: boundMeanwhile lists them.`
              : "") +
            (result.changedNotRead ? ` ${result.changedNotRead} layer(s) that changed just before the delete could not be read, so they may have lost a variable too.` : "");
        }
        if (result.lastMomentNotChecked) summary += ` ${result.lastMomentNotChecked}.`;
        else if (result.figmaHidden) summary += ` ${result.figmaHidden}.`;
        summary += cutLists(result);
        return { content: [{ type: "text" as const, text: `${summary}\n${JSON.stringify(result)}` }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const unknown = sent && params.dryRun === false && !DELETE_ANSWERED.test(message) && !DELETE_NOT_SENT.test(message);
        return { ...errorResult(unknown ? `Error deleting variables: ${DELETE_UNKNOWN}` : "Error deleting variables", error), isError: true };
      }
    }
  );

  // Bind Text Style Variables Tool
  server.tool(
    "bind_text_style_variables",
    "Bind variables to the typography fields of an existing local text style, so the style follows the tokens. " +
      "Fields: fontFamily (STRING), fontStyle (STRING, e.g. 'Semi Bold'), fontWeight (FLOAT, e.g. 600), fontSize, lineHeight, letterSpacing, paragraphSpacing, paragraphIndent (FLOAT). " +
      "Values are variable IDs or exact names; null removes the binding. Fonts the variables resolve to are loaded first.",
    {
      styleId: z.string().optional().describe("ID of the text style (S:…)"),
      styleName: z.string().optional().describe("Exact name of the text style, e.g. 'Body/Regular' (alternative to styleId)"),
      bindings: textStyleBindingsSchema.describe("Map of field to variable ID or name, e.g. {fontSize: 'font/size/md', lineHeight: 'VariableID:1:23'}"),
      collectionName: z.string().optional().describe("Collection to look variable names up in (needed when a name exists in several collections)"),
    },
    async (params) => {
      try {
        const result = (await sendCommandToFigma("bind_text_style_variables", params)) as {
          styleName: string;
          bound: { field: string; variableName: string | null }[];
          warnings?: string[];
        };
        const summary = result.bound
          .map((b) => (b.variableName ? `${b.field} → ${b.variableName}` : `${b.field} unbound`))
          .join(", ");
        return jsonResult(`Bound text style "${result.styleName}": ${summary}`, result);
      } catch (error) {
        return errorResult("Error binding text style variables", error);
      }
    }
  );

  // Apply Variable to Node Tool
  server.tool(
    "apply_variable_to_node",
    "Bind a variable to a node property in Figma. Call once per field — for multiple fields, call multiple times. " +
      "Paint fields need a COLOR variable; other fields need FLOAT (BOOLEAN for visible, STRING for characters). " +
      "Note: Figma is expected to read a FLOAT variable bound to opacity as a percentage (45 = 45%), unlike the 0-1 node.opacity; check get_node_info after binding.",
    {
      nodeId: z.string().describe("The ID of the node to bind the variable to"),
      variableId: z.string().describe("The ID (or exact name) of the variable to bind"),
      field: z.string().describe(
        "The node property to bind: 'fills/N/color', 'strokes/N/color', opacity, width, height, minWidth, maxWidth, minHeight, maxHeight, " +
          "itemSpacing, counterAxisSpacing, paddingLeft/Right/Top/Bottom, padding (all 4), paddingHorizontal, paddingVertical, cornerRadius, " +
          "topLeftRadius etc., strokeWeight, strokeTopWeight etc., visible, characters, gridRowGap, gridColumnGap; on text nodes also " +
          "fontFamily, fontStyle, fontWeight, fontSize, lineHeight, letterSpacing, paragraphSpacing, paragraphIndent"
      ),
    },
    async ({ nodeId, variableId, field }) => {
      try {
        const result = await sendCommandToFigma("apply_variable_to_node", {
          nodeId,
          variableId,
          field,
        });
        const typedResult = result as { nodeName: string; variableName: string; field: string; boundFields?: string[] };
        const expanded =
          typedResult.boundFields && typedResult.boundFields.length > 1
            ? ` (${typedResult.boundFields.join(", ")})`
            : "";
        return {
          content: [
            {
              type: "text",
              text: `Bound variable "${typedResult.variableName}" to field "${typedResult.field}"${expanded} on node "${typedResult.nodeName}"`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error applying variable to node: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // Switch Variable Mode Tool
  server.tool(
    "switch_variable_mode",
    "Switch the variable mode on a node for a specific collection. This changes which mode's values are used for bound variables.",
    {
      nodeId: z.string().describe("The ID of the node to switch mode on"),
      collectionId: z.string().describe("The ID of the variable collection"),
      modeId: z.string().describe("The ID of the mode to switch to"),
    },
    async ({ nodeId, collectionId, modeId }) => {
      try {
        const result = await sendCommandToFigma("switch_variable_mode", {
          nodeId,
          collectionId,
          modeId,
        });
        const typedResult = result as { nodeName: string; collectionName: string; modeName: string };
        return {
          content: [
            {
              type: "text",
              text: `Switched to mode "${typedResult.modeName}" for collection "${typedResult.collectionName}" on node "${typedResult.nodeName}"`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error switching variable mode: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );
}
