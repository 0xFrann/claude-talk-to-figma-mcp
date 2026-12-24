import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sendCommandToFigma } from "../utils/applied";
import { joinChannel, leaveChannel } from "../utils/websocket";
import { ensurePluginInFile, findChannel, openWhenUnlocked, parseFileKey } from "../utils/connect-file";
import { FileInfo, ScreenLockedError } from "../utils/plugin-autolaunch";
import { filterFigmaNode } from "../utils/figma-helpers";
import { coerceJson, coerceBoolean } from "../utils/schema-helpers";

// WHY: the default command timeout is 300000 ms; a stuck plugin must not hold get_document_info for 5 minutes (same 12 s as joinChannel's ping).
const PING_TIMEOUT_MS = 12000;

const describeFile = (file: FileInfo) => `file "${file.fileName}", fileKey ${file.fileKey || "not given by Figma"}`;

/**
 * Register document-related tools to the MCP server
 * @param server - The MCP server instance
 */
export function registerDocumentTools(server: McpServer): void {
  // Document Info Tool
  server.tool(
    "get_document_info",
    "Get detailed information about the current Figma document. The result includes fileKey and fileName of the file the plugin is attached to (fileKey is null when Figma gives none, e.g. a draft that was never saved): check them before copying a key into docs or scripts.",
    {},
    async () => {
      try {
        const result = await sendCommandToFigma("get_document_info");
        // WHY: the plugin's ping already returns the file identity; a failed ping must not hide the document info.
        let fileKey: string | null = null;
        let fileName: string | null = null;
        let pingError: string | null = null;
        try {
          const ping = (await sendCommandToFigma("ping", {}, PING_TIMEOUT_MS)) as { fileKey?: string | null; fileName?: string | null };
          fileKey = ping?.fileKey ?? null;
          fileName = ping?.fileName ?? null;
        } catch (error) {
          pingError = error instanceof Error ? error.message : String(error);
        }
        const content: { type: "text"; text: string }[] = [
          { type: "text", text: JSON.stringify({ ...(result as object), fileKey, fileName }) },
        ];
        if (pingError) {
          content.push({ type: "text", text: `fileKey and fileName unavailable: the ping to the plugin failed (${pingError})` });
        } else if (fileKey === null) {
          content.push({ type: "text", text: `fileKey is null: Figma gave no key for this file${fileName ? ` ("${fileName}")` : ""}. Do not copy a key from elsewhere; confirm the file by name.` });
        }
        return { content };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error getting document info: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // Selection Tool
  server.tool(
    "get_selection",
    "Get information about the current selection in Figma",
    {},
    async () => {
      try {
        const result = await sendCommandToFigma("get_selection");
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result)
            }
          ]
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error getting selection: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // Node Info Tool
  server.tool(
    "get_node_info",
    "Get detailed information about a specific node in Figma",
    {
      nodeId: z.string().describe("The ID of the node to get information about"),
      depth: z.number().int().min(0).optional().describe("How many child levels to include in full detail. Deeper levels return only id/name/type stubs."),
    },
    async ({ nodeId, depth }) => {
      try {
        const result = await sendCommandToFigma("get_node_info", { nodeId, depth: depth ?? 1 });
        const filtered = filterFigmaNode(result, depth ?? 1);
        const coordinateNote = filtered.absoluteBoundingBox && filtered.localPosition
          ? "absoluteBoundingBox contains global coordinates (relative to canvas). localPosition contains local coordinates (relative to parent, use these for move_node)."
          : undefined;

        const payload = coordinateNote ? { ...filtered, _note: coordinateNote } : filtered;

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(payload)
            }
          ]
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error getting node info: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "get_design_context",
    "Design-to-code context of a frame, component or layer: a tree with the CSS of each layer, tokens as var(--name, fallback) taken from the variables' WEB code syntax, text and effect style names, component names with variant props, icons as SVG and a screenshot. Variables without code syntax are listed in unmapped. Adapt it to the project's own components and styling.",
    {
      nodeId: z.string().describe("The frame, component or layer to implement"),
      depth: z.coerce.number().int().min(0).max(20).optional().describe("Levels of children (default 8)"),
      includeSvg: coerceBoolean.optional().describe("Export icons as SVG (default true)"),
      includeScreenshot: coerceBoolean.optional().describe("Attach a PNG of the node (default true)"),
    },
    async ({ nodeId, depth, includeSvg, includeScreenshot }) => {
      try {
        const result = await sendCommandToFigma("get_design_context", { nodeId, depth, includeSvg }, 120000);
        const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [
          { type: "text", text: JSON.stringify(result) },
        ];
        if (includeScreenshot !== false) {
          try {
            const image = (await sendCommandToFigma("export_node_as_image", { nodeId, format: "PNG", scale: 1 }, 120000)) as { imageData: string; mimeType?: string };
            content.push({ type: "image", data: image.imageData, mimeType: image.mimeType || "image/png" });
          } catch (error) {
            content.push({ type: "text", text: `No screenshot: ${error instanceof Error ? error.message : String(error)}` });
          }
        }
        return { content };
      } catch (error) {
        return { content: [{ type: "text", text: `Error getting design context: ${error instanceof Error ? error.message : String(error)}` }] };
      }
    }
  );

  server.tool(
    "find_nodes",
    "Walk a whole subtree (page, frame, or 0:0 for the file) in pages, filtering by type and name, without loading it all at once. Returns {nodes, scanned, nextCursor}; call again with cursor until nextCursor is null. rawValues: true returns only nodes with values not bound to a variable or style, listing them in raw.",
    {
      rootId: z.string().describe("Node to walk; a page ID, or 0:0 for the whole file"),
      types: coerceJson(z.array(z.string())).optional().describe("Node types to keep, e.g. [\"TEXT\",\"INSTANCE\"]"),
      nameContains: z.string().optional().describe("Keep nodes whose name contains this, ignoring case"),
      fields: coerceJson(z.array(z.string())).optional().describe("Extra properties per node, e.g. [\"parentId\",\"fills\",\"boundVariables\",\"characters\"]"),
      rawValues: coerceBoolean.optional().describe("Only nodes with raw fills, strokes, spacing, radius or unstyled text"),
      includeHidden: coerceBoolean.optional().describe("Also walk hidden layers inside instances (slower)"),
      limit: z.coerce.number().int().min(1).max(1000).optional().describe("Matches per page (default 200)"),
      cursor: z.string().optional().describe("nextCursor of the previous page"),
    },
    async (args) => {
      try {
        const result = await sendCommandToFigma("find_nodes", args);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text", text: `Error finding nodes: ${error instanceof Error ? error.message : String(error)}` }] };
      }
    }
  );

  // Node Children Tool (lightweight, paged)
  server.tool(
    "get_node_children",
    "List the direct children of a node (id, name, type, local x/y, size, visible, childCount) without exporting the subtree. Paged; use it to navigate big pages/sections before get_node_info. Omit nodeId for the current page; \"0:0\" lists the pages.",
    {
      nodeId: z.string().optional().describe("Node ID (any node incl. a PAGE). Omit or empty for the current page; \"0:0\" lists the document's pages."),
      offset: z.number().int().min(0).optional().describe("Index of the first child to return (default 0)"),
      limit: z.number().int().min(1).max(1000).optional().describe("Max children to return (default 200, max 1000)"),
    },
    async ({ nodeId, offset, limit }) => {
      try {
        const result = await sendCommandToFigma("get_node_children", {
          nodeId: nodeId ?? "",
          offset: offset ?? 0,
          limit: limit ?? 200,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error getting node children: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "get_outline",
    "Map of the file in one call, scanned live from Figma: pages, sections (nested ones too) and what sits directly inside them, not what is inside frames. Use it to find things and to plan. Do not use it to approve or to check something before or after a write: for that, read the node itself live (get_node_info). Returns {scannedAt, scanMs, complete, columns, rows, nextCursor}; each row is [id, name, type, parent, x, y, width, height, children] plus true at the end when the node is hidden, with x/y relative to the parent and children = number of direct children (null: page not loaded, unknown). When the answer does not fit, complete is false, missing says what was left out, and the rest comes by calling again with cursor. If nodes were added, removed or moved in what was already read, it fails with CURSOR_STALE: start again without cursor. Without pageId or parentId it loads every page, which is slow the first time in a big file: start with types [\"PAGE\"], which loads none.",
    {
      pageId: z.string().optional().describe("Only this page"),
      parentId: z.string().optional().describe("Only what sits directly inside this page or section (0:0 lists the pages)"),
      types: coerceJson(z.array(z.string())).optional().describe("Only these node types, e.g. [\"SECTION\"] or [\"PAGE\"]"),
      nameContains: z.string().optional().describe("Only names that contain this, ignoring case"),
      limit: z.coerce.number().int().min(1).optional().describe("Max rows in this answer (default: as many as fit in about 48,000 characters)"),
      cursor: z.string().optional().describe("nextCursor of the previous answer, with the same filters"),
    },
    async (args) => {
      try {
        const result = await sendCommandToFigma("get_outline", args);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return { content: [{ type: "text", text: `Error getting outline: ${error instanceof Error ? error.message : String(error)}` }] };
      }
    }
  );

  // Nodes Info Tool
  server.tool(
    "get_nodes_info",
    "Get detailed information about multiple nodes in Figma",
    {
      nodeIds: coerceJson(z.array(z.string())).describe("Array of node IDs to get information about"),
      depth: z.number().int().min(0).optional().describe("How many child levels to include in full detail. Deeper levels return only id/name/type stubs.")
    },
    async ({ nodeIds, depth }) => {
      try {
        const results = await sendCommandToFigma('get_nodes_info', { nodeIds, depth: depth ?? 1 }) as any[];
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(results.map((result) => filterFigmaNode(result.document || result.info, depth ?? 1)))
            }
          ]
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error getting nodes info: ${error instanceof Error ? error.message : String(error)}`
            }
          ]
        };
      }
    }
  );

  // Get Styles Tool
  server.tool(
    "get_styles",
    "Get all styles from the current Figma document. Effect styles include their effects, with the variable bound to each value in effects[].boundVariables. Effects are included for up to 100 effect styles; then `truncated` is true and `effectStyleIds` reads the others. Ids in it that are not local effect styles come back in `effectStyleIdsNotFound`.",
    {
      effectStyleIds: coerceJson(z.array(z.string())).optional().describe("Include effects only for these effect styles"),
    },
    async ({ effectStyleIds }) => {
      try {
        const result = await sendCommandToFigma("get_styles", { effectStyleIds });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result)
            }
          ]
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error getting styles: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // Get Local Components Tool
  server.tool(
    "get_local_components",
    "Get all local components from the Figma document",
    {},
    async () => {
      try {
        const result = await sendCommandToFigma("get_local_components");
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result)
            }
          ]
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error getting local components: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // Get Remote Components Tool
  server.tool(
    "get_remote_components",
    "Get available components from team libraries in Figma",
    {},
    async () => {
      try {
        const result = await sendCommandToFigma("get_remote_components");
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2)
            }
          ]
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error getting remote components: ${error instanceof Error ? error.message : String(error)}`
            }
          ]
        };
      }
    }
  );

  // Text Node Scanning Tool
  server.tool(
    "scan_text_nodes",
    "Scan all text nodes in the selected Figma node",
    {
      nodeId: z.string().describe("ID of the node to scan"),
      maxResults: z.number().int().min(1).optional().describe("Maximum number of text nodes to return (default 2000). When reached, the result has truncated: true; scan a smaller node to get the rest."),
      highlight: z.boolean().optional().describe("Default false. When true, each text node is briefly highlighted orange, which TEMPORARILY CHANGES ITS FILLS (restored afterwards), adds undo history and makes the scan much slower. Leave off unless you need the visual feedback."),
    },
    async ({ nodeId, maxResults, highlight }) => {
      try {
        // Initial response to indicate we're starting the process
        const initialStatus = {
          type: "text" as const,
          text: "Starting text node scanning. This may take a moment for large designs...",
        };

        // Use the plugin's scan_text_nodes function with chunking flag
        const result = await sendCommandToFigma("scan_text_nodes", {
          nodeId,
          useChunking: true,  // Enable chunking on the plugin side
          chunkSize: 10,      // Process 10 nodes at a time
          ...(maxResults !== undefined ? { maxResults } : {}),
          highlight: highlight === true,
        });

        // If the result indicates chunking was used, format the response accordingly
        if (result && typeof result === 'object' && 'chunks' in result) {
          const typedResult = result as {
            success: boolean,
            totalNodes: number,
            processedNodes: number,
            chunks: number,
            textNodes: Array<any>
          };

          const summaryText = `
          Scan completed:
          - Found ${typedResult.totalNodes} text nodes
          - Processed in ${typedResult.chunks} chunks${(result as any).truncated ? `\n          - TRUNCATED at maxResults=${(result as any).maxResults}: scan a smaller node for the rest` : ""}
          `;

          return {
            content: [
              initialStatus,
              {
                type: "text" as const,
                text: summaryText
              },
              {
                type: "text" as const,
                text: JSON.stringify(typedResult.textNodes, null, 2)
              }
            ],
          };
        }

        // If chunking wasn't used or wasn't reported in the result format, return the result as is
        return {
          content: [
            initialStatus,
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error scanning text nodes: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // Join Channel Tool
  server.tool(
    "join_channel",
    "Join a specific channel to communicate with Figma",
    {
      channel: z.string().describe("The name of the channel to join"),
    },
    async ({ channel }) => {
      try {
        if (!channel) {
          // If no channel provided, ask the user for input
          return {
            content: [
              {
                type: "text",
                text: "Please provide a channel name to join:",
              },
            ],
            followUp: {
              tool: "join_channel",
              description: "Join the specified channel",
            },
          };
        }

        // Use joinChannel instead of sendCommandToFigma to ensure currentChannel is updated
        const file = await joinChannel(channel);

        return {
          content: [
            {
              type: "text",
              text: `Successfully joined channel: ${channel} (${describeFile(file)})`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error joining channel: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "connect_file",
    "Connect to a Figma file from its link or fileKey, also one never used before; no channel needed. Finds the plugin already running in that file, or opens the file and starts the plugin (macOS), checks that the plugin's fileKey is the one asked for and joins its channel. Returns channel, fileKey and fileName. From then on every command is refused with WRONG_FILE if the plugin is in another file. With the Mac's screen locked it connects only to a file whose plugin is already running; otherwise it answers NOT CONNECTED: call it again when the screen is unlocked (this session also tries to open the plugin by itself then).",
    {
      file: z.string().describe("Link to the Figma file (https://www.figma.com/design/<fileKey>/...) or its fileKey"),
    },
    async ({ file }) => {
      leaveChannel();
      try {
        const fileKey = parseFileKey(file);
        try {
          const channel = (await findChannel(fileKey)) || (await ensurePluginInFile(fileKey));
          const joined = await joinChannel(channel, fileKey);
          return {
            content: [{ type: "text", text: JSON.stringify({ connected: true, channel, fileKey, fileName: joined.fileName }) }],
          };
        } catch (error) {
          if (!(error instanceof ScreenLockedError)) throw error;
          openWhenUnlocked(fileKey);
          return {
            isError: true,
            content: [{
              type: "text",
              text: `NOT CONNECTED to ${fileKey}: ${error.message}. Call connect_file again when the screen is unlocked; until this server is closed or updated, it also opens the plugin in that file by itself then.`,
            }],
          };
        }
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: `Error connecting to the file: ${error instanceof Error ? error.message : String(error)}` }],
        };
      }
    }
  );

  // Export Node as Image Tool
  server.tool(
    "export_node_as_image",
    "Export a node as an image from Figma",
    {
      nodeId: z.string().describe("The ID of the node to export"),
      format: z
        .enum(["PNG", "JPG", "SVG", "PDF"])
        .optional()
        .describe("Export format"),
      scale: z.coerce.number().positive().optional().describe("Export scale"),
    },
    async ({ nodeId, format, scale }) => {
      try {
        const result = await sendCommandToFigma("export_node_as_image", {
          nodeId,
          format: format || "PNG",
          scale: scale || 1,
        }, 120000); // 120 second timeout for image export
        const typedResult = result as { imageData: string; mimeType: string };

        return {
          content: [
            {
              type: "image",
              data: typedResult.imageData,
              mimeType: typedResult.mimeType || "image/png",
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error exporting node as image: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // Create Page Tool
  server.tool(
    "create_page",
    "Create a new page in the current Figma document",
    {
      name: z.string().describe("Name for the new page"),
    },
    async ({ name }) => {
      try {
        const result = await sendCommandToFigma("create_page", { name });
        const typedResult = result as { id: string; name: string };
        return {
          content: [
            {
              type: "text",
              text: `Created page "${typedResult.name}" with ID: ${typedResult.id}`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error creating page: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // Delete Page Tool
  server.tool(
    "delete_page",
    "Delete a page from the current Figma document",
    {
      pageId: z.string().describe("ID of the page to delete"),
    },
    async ({ pageId }) => {
      try {
        const result = await sendCommandToFigma("delete_page", { pageId });
        const typedResult = result as { success: boolean; name: string };
        return {
          content: [
            {
              type: "text",
              text: `Deleted page "${typedResult.name}" successfully`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error deleting page: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // Rename Page Tool
  server.tool(
    "rename_page",
    "Rename an existing page in the Figma document",
    {
      pageId: z.string().describe("ID of the page to rename"),
      name: z.string().describe("New name for the page"),
    },
    async ({ pageId, name }) => {
      try {
        const result = await sendCommandToFigma("rename_page", { pageId, name });
        const typedResult = result as { id: string; name: string; oldName: string };
        return {
          content: [
            {
              type: "text",
              text: `Renamed page from "${typedResult.oldName}" to "${typedResult.name}"`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error renaming page: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // Get Pages Tool
  server.tool(
    "get_pages",
    "Get all pages in the current Figma document",
    {},
    async () => {
      try {
        const result = await sendCommandToFigma("get_pages");
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error getting pages: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // Set Current Page Tool
  server.tool(
    "set_current_page",
    "DEPRECATED — this stateful command is blocked by the relay server. Instead, pass the target page's node ID as parentId on creation commands (e.g., create_rectangle, create_frame). Use get_pages to discover page IDs.",
    {
      pageId: z.string().describe("ID of the page to switch to"),
    },
    async ({ pageId }) => {
      try {
        const result = await sendCommandToFigma("set_current_page", { pageId });
        const typedResult = result as { id: string; name: string };
        return {
          content: [
            {
              type: "text",
              text: `Switched to page "${typedResult.name}"`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error switching page: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  // Duplicate Page Tool
  server.tool(
    "duplicate_page",
    "Duplicate an existing page in the Figma document, creating a complete copy of all its contents",
    {
      pageId: z.string().describe("ID of the page to duplicate"),
      name: z.string().optional().describe("Optional name for the duplicated page (defaults to 'Original Name (Copy)')"),
    },
    async ({ pageId, name }) => {
      try {
        const result = await sendCommandToFigma("duplicate_page", { pageId, name });
        const typedResult = result as { id: string; name: string; originalName: string };
        return {
          content: [
            {
              type: "text",
              text: `Duplicated page "${typedResult.originalName}" → "${typedResult.name}" with ID: ${typedResult.id}`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Error duplicating page: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );
}