# Adding or changing a tool

A worked example: `rename_style` (rename a local style by id, keeping its uses), added on 2026-12-15. Every tool follows the same path: plugin handler, command name, MCP tool, tests, docs. Read [AGENTS.md](../AGENTS.md) first for the rules.

## 1. The gap row

`CAPABILITY-GAPS.md` is the backlog. A row says what an agent needed, where it showed up, and which Plugin API does it:

```
| style-rename | Rename a text style keeping its uses (Body/Bold is semibold) | 2026-12-15 Figma foundations | `BaseStyle.name` setter | open | |
```

Status moves `open → feasible → implemented → verified` (or `not possible`). `verified` needs a live check, with the date and what was seen.

## 2. Plugin handler (`src/claude_mcp_plugin/code.js`)

Add the command to the `switch` in `handleCommand`:

```js
    case "rename_style":
      return await renameStyle(params);
```

and the handler, next to its relatives:

```js
// Rename a local style (paint, text, effect or grid) by id. The id and every use stay.
async function renameStyle(params) {
  const { styleId, name } = params || {};
  if (!styleId) throw new Error("Missing styleId parameter");
  if (!name) throw new Error("Missing name parameter");
  const style = await figma.getStyleByIdAsync(styleId);
  if (!style) throw new Error(`Style not found with ID: ${styleId}`);
  const oldName = style.name;
  style.name = name;
  return { id: style.id, oldName, name: style.name, type: style.type };
}
```

What to keep:

- Validate every required param with `Missing <name> parameter`; say "not found" with the id.
- Async APIs only (`getStyleByIdAsync`, `getNodeByIdAsync`): the plugin runs with `documentAccess: dynamic-page`.
- Target by id or `parentId`, never `figma.currentPage`.
- Return plain JSON: ids, names, what changed. Never `figma.mixed` (return `"mixed"`), never whole subtrees (reads honour `depth`, `READ_NODE_BUDGET` and a `limit`).
- Plain JS in the style of the file: no `?.`, no `??`.
- Long loops over many nodes: send progress with `sendProgressUpdate(...)` so the MCP side doesn't time out.

## 3. Command name (`src/talk_to_figma_mcp/types/index.ts`)

```ts
  | "rename_style"
```

## 4. MCP tool (`src/talk_to_figma_mcp/tools/style-tools.ts`)

```ts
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
```

- The description is all an agent sees: say what it does, what it returns, and any limit.
- Params that may arrive as strings: `coerceJson(schema)` for objects and arrays, `coerceBoolean` for booleans (`utils/schema-helpers.ts`).
- A new area file must be registered in `tools/index.ts`.
- If the command creates nodes, add it to `CREATION_COMMANDS` in `src/socket.ts` and give the tool a required `parentId`.

## 5. Tests

Plugin side, with the fake `figma` (`tests/integration/plugin-style-rename.test.ts`):

```ts
import { createPluginSandbox } from "../helpers/plugin-sandbox";

it("rename_style renames by id and reports the old name", async () => {
  const sb = createPluginSandbox();
  const style = await sb.run("create_text_style", { name: "Body/Bold", fontFamily: "Inter", fontSize: 14 });
  const res = await sb.run("rename_style", { styleId: style.id, name: "Body/Semibold" });
  expect(res).toMatchObject({ oldName: "Body/Bold", name: "Body/Semibold" });
});
```

`createPluginSandbox()` fakes variables, collections and text styles; `createHarness()` (`tests/helpers/plugin-harness.ts`) fakes nodes and pages. Extend the fake when your API is missing, or set it on the object in the test.

MCP side, with `sendCommandToFigma` mocked (`tests/integration/variable-tools.test.ts` has the `makeServer()` helper): check the schema accepts and rejects, the payload sent, and the result text.

```sh
bun run build && npx jest
```

### Before the merge: what the fake can't show

- **A tool whose time grows with the file** (it walks pages or layers) is measured before the merge on a file of real size, with the file's tab in front and hidden behind another for more than 5 minutes: Chromium slows a hidden tab down. Put the size and both times in the PR.
- **An error path is tested with the error as Figma throws it.** Figma can reject with a plain string and not an `Error`, so a test that throws `new Error(...)` passes while `error.message` is `undefined` in Figma.

## 6. Docs

- `COMMANDS.md`: a row in the right table.
- `CAPABILITY-GAPS.md`: the row moves to `implemented`, with the tool and test names.

## 7. PR, merge, restart, verify

- PR against `main` of origin, body in Spanish, ending with `Author-Session: orca_session_id:<uuid>`. Another session reviews it; you merge with `node scripts/pr-merge.mjs <n>` ([ops.md](ops.md)).
- After merge: `node scripts/figma-restart.mjs deploy --repo <live checkout> --wait 900`. A command change touches the plugin **and** the MCP server: deploy reopens the plugin, and open sessions get the new tool by themselves. See [restarting.md](restarting.md).
- Check it live (a read, or a write where the task allows), if the PR changes something that runs, comment on it what you checked and the result (or that you did not), and set the gap row to `verified` with the date and what you saw.
