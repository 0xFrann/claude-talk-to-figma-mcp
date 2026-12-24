# Available commands

📖 [**Commands**](COMMANDS.md) | 🚀 [**Installation**](INSTALLATION.md) | 🛠️ [**Contributing**](CONTRIBUTING.md) | 🆘 [**Troubleshooting**](TROUBLESHOOTING.md) | 📜 [**Changelog**](CHANGELOG.md)

Complete reference of the tools Claude can use to interact with Figma.

## Document and page tools

| Command | Purpose | Usage example |
|---------|---------|---------------|
| `get_document_info` | Document analysis; also `fileKey` and `fileName` of the file the plugin is attached to (from a `ping`; says so when `fileKey` is null) | Get project overview, confirm which file you are in |
| `get_selection` | Current selection | What is currently selected |
| `get_node_info` | Element details (incl. `boundVariables` with variable names, `explicitVariableModes`, `styles`) | Inspect a specific component, verify token bindings |
| `get_node_children` | Lightweight paged list of a node's direct children (`id`, `name`, `type`, local `x`/`y`, size, `visible`, `childCount`). `nodeId` any node incl. a page; omit for the current page, `0:0` lists pages; `offset`, `limit` (default 200, max 1000). No export, no recursion | Navigate big pages/sections before reading them |
| `get_outline` | Map of the file in one live scan: pages, sections and what sits directly inside them, in compact rows. Filters `pageId`, `parentId`, `types`, `nameContains`. For finding and planning only | Find a screen, see what is on a page, choose where to put something |
| `get_nodes_info` | Multiple elements info (also depth-limited) | Batch inspection |
| `scan_text_nodes` | Find all text nodes | Text audit and update |
| `get_styles` | Document styles; text styles include `lineHeight`, `letterSpacing`, `paragraphSpacing`, `fontName` and named `boundVariables` | Color and text style audit |
| `connect_file` | Connect to a file from its link or `fileKey` (`file`), new files included. Joins the plugin already running there or opens it (macOS), and checks the plugin's `fileKey`. With the screen locked it answers `NOT CONNECTED` unless the plugin is already running, and opens it on the unlock | Start working in a Figma link you were given |
| `join_channel` | Connect to Figma by channel id; answers with the `fileKey` and name of the file there | Establish communication |
| `export_node_as_image` | Export assets | Generate design assets |
| `get_pages` | List pages | View all document pages |
| `create_page` | Create page | Add a new page to the document |
| `delete_page` | Delete page | Remove a specific page |
| `rename_page` | Rename page | Change a page's name |
| `set_current_page` | Switch page | Go to a specific page |

After `connect_file` or `join_channel`, every command carries the `fileKey` of the file that was joined (`expectedFileKey`). If the plugin on that channel is in another file it answers `WRONG_FILE` and does nothing. Scripts that talk to the relay can send `expectedFileKey` in `params` too.

`get_outline` scans Figma on every call and keeps nothing; `scannedAt` is when the scan started. **Use it to find and plan. Approvals, and checks before or after a write, read the node live** (`get_node_info`).

- Each row is `[id, name, type, parent, x, y, width, height, children]` (named in `columns`), with a last `true` (`hidden`) only on hidden nodes. `x`/`y` are relative to the parent; a page's parent is `0:0`. Nested sections are opened; frames are not (use `get_node_children`).
- **Large answers** stop near 48,000 characters (around 700 rows), or at `limit` rows. Then `complete` is `false`, `missing` says how many rows of that page (`rowsInPage`) and how many pages (`pagesNotRead`) are left, and `nextCursor` continues: pass it as `cursor` with the same filters. Names longer than 500 characters end in `…`.
- **If the file changes while you read it**, also in pages already read, the next part fails with `CURSOR_STALE` instead of losing or repeating a node: start again without cursor. It covers nodes added, removed, moved or reordered, and renames that change what the filters match. A new position, size or other name in rows you already have is not noticed.
- **Pages** are loaded one at a time, only the ones asked for. `types: ["PAGE"]` or `parentId: "0:0"` lists them without loading any (`children` is `null` when a page is not loaded). A call that has taken 10 s does not start another page: it answers with what it has and a cursor, so other agents' commands can run in between.
- When `types` finds nothing, `typesFound` lists the types that are there, to tell a wrong type from an empty page.

`find_nodes` walks a page or the whole file (`rootId: "0:0"`) in pages: `types`, `nameContains`, `fields`, `rawValues` (only values not bound to a variable or style), `includeHidden`, `limit` (max 1000). It returns `{nodes, scanned, nextCursor}`; pass `nextCursor` as `cursor` to continue. A page stops near 48 KB. A removed or moved last node fails with `CURSOR_STALE`; if only its siblings were reordered the pages can skip or repeat nodes.

`get_design_context` gives what is needed to implement a layer: `tree` (CSS from the Inspect panel plus `tokens` as `var(--name, fallback)`), `variables` (var to value, default mode), `unmapped` (bound variables without WEB code syntax), `styles`, `assets` (icons as SVG) and a screenshot. Params: `nodeId`, `depth` (8), `includeSvg`, `includeScreenshot`. Token fallbacks use the mode each layer is shown in. Exported icons list their colors in `iconTokens`. Up to 500 layers or about 48 KB, and 8 KB per SVG: then `truncated` is true, cut parents carry `childCount` (list the rest with `get_node_children`) and skipped SVGs carry `assetOmitted`. A layer whose CSS or export fails is listed in `warnings`.

## Image tools

| Command | Purpose | Usage example |
|---------|---------|---------------|
| `set_image_fill` | Apply image to node from URL or base64 (`imageSource` + `sourceType`), or re-apply an image already in the file by `imageHash` (exactly one of the two; full resolution, no upload) | Set product photos, avatars; put a replaced picture back |
| `set_image` | Set an image fill from base64 `imageData`, or by `imageHash` of an image already in the file (exactly one of the two) | Same, from raw bytes |
| `get_image_from_node` | Extract image metadata | Audit images in design |
| `replace_image_fill` | Swap images | Update assets, placeholders |
| `apply_image_transform` | Adjust image position/scale/rotation | Pan, zoom, rotate image inside node |
| `set_image_filters` | Apply color/light adjustments | Brightness, contrast, saturation, etc. |

**⚠️ Known Limitations:**
- **URL images**: Must be whitelisted in `manifest.json` (`allowedDomains`). Use base64 (`sourceType: "base64"`) for no restrictions.
- **Data URIs not supported**: `data:image/...` format unsupported
- **Rotation**: 90° increments only (0, 90, 180, 270)

## Creation tools

| Command | Purpose | Usage example |
|---------|---------|---------------|
| `create_rectangle` | Basic shapes | Buttons, backgrounds |
| `create_frame` | Layout containers; optional `clipsContent` | Page sections, cards |
| `create_text` | Text elements | Headings, labels |
| `create_ellipse` | Circles/ovals | Profile pictures, icons |
| `create_polygon` | Polygon shapes | Custom geometric elements |
| `create_star` | Stars | Decorative elements |
| `clone_node` | Duplicate elements | Copy existing designs |
| `group_nodes` | Organize elements | Component grouping |
| `ungroup_nodes` | Separate groups | Decompose components |
| `insert_child` | Nest elements | Hierarchical structure |
| `flatten_node` | Vector operations | Boolean operations |

## Writes are read back

Every command that writes reads the document again. The answer shows `applied` with the values Figma kept.

- Changes to existing things fail with `NOT_APPLIED` when Figma ignored or changed a value (a child of an auto layout frame, a hug-sized text, a layer inside an instance). The message is JSON after the prefix: `{command, nodeId, fields: [{field, requested, actual}], hint}`. Other fields of the same call may have been written.
- Creations never fail for that reason, so a node is not created twice: ignored position, size or name come back in `notApplied`. They fail only if the node does not exist or is not in the requested parent.
- Numbers match within 0.01, color channels and opacity within 1/255.
- What each check covers is in `WRITE_CHECKS` and `CREATE_CHECKS` in `code.js`. Some are structural (a boolean operation exists, an image fill is there), not a comparison of every input.

## Batch

`apply_operations` runs up to 200 write commands in one call and undoes the earlier ones if one fails. Do not count on Figma's undo for a batch (see [Undo and batches](readme.md#undo-and-batches)). References like `$box.id` work only in id fields (`nodeId`, `parentId`, `variableId`…), so text such as `$10` is written as is. The same node, or a node and its descendant, cannot be deleted twice. A rollback undoes only what the batch created or changed: variables edited by someone else meanwhile are left alone and listed in `rollbackErrors`, as are children beyond the 500 saved for a resize or layout change. The plugin reports progress and the relay restarts its 120 s timer with it.

```json
{"operations": [
  {"ref": "card", "command": "create_frame", "params": {"parentId": "0:1", "x": 0, "y": 0, "width": 320, "height": 200}},
  {"command": "set_fill_color", "params": {"nodeId": "$card.id", "color": {"r": 1, "g": 1, "b": 1}}}
]}
```

`params` are the plugin params (colors go in `color`). Creations need `parentId`. `delete_node` needs `allowDestructive: true` and runs last. The plugin stops and undoes the batch after 90 s. A failure reports `failedAt`, `error`, `rolledBack` and `rollbackErrors`. `insert_child` (its `childId`), `set_instance_variant` and `set_reactions` (their `nodeId`) also run in a batch, but only on a node the same batch created, written exactly as `$ref` or `$ref.id` where `ref` is a create or clone operation; any other form (`$ref.parentId`, a literal id) is rejected before anything is written, and the plugin checks again that the resolved id is one it created. For a node that already exists use the single command. Undoing them is deleting what the batch created (and only that). Before the first operation the plugin saves the children, their order, and the position and size of every existing parent a creation or `insert_child` writes into, of its ancestors, and of the siblings of both; after undoing it compares them, and anything that did not come back is in `rollbackErrors` with its id and field, and `rolledBack` is `false` (more than 500 nodes around the parents cannot be compared and are reported too). `set_reactions` in a batch does not accept `OVERLAY` navigation (it changes the destination). Before the first deletion the plugin checks the tree again: a deletion that would also delete something the batch created or moved rejects the whole batch and undoes it. Deleted nodes cannot be brought back, so if a deletion fails after another one succeeded, `rolledBack` is `false` and `deletedNotRestorable` lists what was lost; delete the old piece in a separate batch, after checking the replacement. Deleting a node does not touch the reactions of other nodes that point to it, and the result does not say so. `insert_child`, in or out of a batch, now leaves the node at the index you asked for, also inside the same parent; a script that added 1 to compensate for the old behaviour ends one position further. Limits: values changed inside an instance stay as overrides equal to the old value, and closing the plugin in the middle leaves the batch half applied.

## Modification tools

New in these tools: `resize_node` works on sections; `set_node_properties` takes `arcData` (`startingAngle`, `endingAngle` in radians, `innerRadius` 0-1; ellipses) and `isExposedInstance` (instances inside a component); `set_auto_layout` takes `layoutMode: "GRID"` with `gridRowCount`, `gridColumnCount`, `gridRowGap`, `gridColumnGap`; `get_node_info` returns `component.key` for components and component sets.

| Command | Purpose | Usage example |
|---------|---------|---------------|
| `set_fill_color` | Element colors | Apply brand colors |
| `set_stroke_color` | Border colors | Outline styles |
| `set_selection_colors` | Bulk recolor | Recolor icons and child groups |
| `set_annotation` | Add, replace or delete annotations. `mode`: `append` (default, adds `label`, or several at once with `annotations: [...]`), `replace` (`annotations: [...]` replaces all, `[]` clears; with `index` and `label` replaces one), `delete` (`index` removes one, none removes all). Index out of range is an error; the answer has the count and labels read back. Not available inside `apply_operations` | Fix an annotation that was added twice |
| `move_node` | Positioning | Layout adjustments |
| `resize_node` | Size changes | Responsive scaling |
| `rename_node` | Rename node | Organize layers and components |
| `delete_node` | Delete elements | Clean up designs |
| `set_corner_radius` | Rounded corners | Modern UI styles |
| `set_node_properties` | `visible`, `locked`, `opacity`, `clipsContent` (clip children to frame/component bounds and rounded corners) | Clip a selected segment fill to a rounded border |
| `set_auto_layout` | Flexbox-like layout: direction, padding, spacing, wrap, `counterAxisSpacing`, frame sizing (`primaryAxisSizingMode`/`counterAxisSizingMode`, `layoutSizingHorizontal/Vertical` FIXED\|HUG\|FILL), min/max size, `clipsContent` | Component spacing, hug-content frames |
| `set_child_layout` | Child sizing inside an auto layout parent: `layoutSizingHorizontal/Vertical`, `layoutGrow`, `layoutAlign`, `layoutPositioning` (ABSOLUTE), min/max size | Stretch an underline to its label width |
| `set_stroke_style` | `dashPattern`, `strokeWeight`, per-side weights, `strokeAlign`, cap/join; possibly-mixed values (e.g. `strokeWeight` with per-side weights) are returned as `"mixed"` | Dashed wireframe borders, bottom-only borders |
| `set_effects` | Shadows/blurs; the list replaces the node's effects. Each effect takes `variables` (see below) | Focus ring bound to `color/focus` |
| `set_effect_style_id` | Apply effect styles (uses `setEffectStyleIdAsync`, works with dynamic-page documents) | Consistent shadows |

## Text tools

| Command | Purpose | Usage example |
|---------|---------|---------------|
| `set_text_content` | Update text | Copy changes |
| `set_multiple_text_contents` | Batch update | Multi-element editing |
| `set_text_align` | H/V alignment | Align text or fix RTL languages |
| `set_font_name` | Typography | Apply brand font |
| `set_font_size` | Text size | Create hierarchy |
| `set_font_weight` | Text weight | Bold/light variations |
| `set_text_style_id` | Apply text style | Use corporate typography |
| `set_letter_spacing` | Character spacing | Typography fine-tuning |
| `set_line_height` | Vertical spacing | Text readability |
| `set_paragraph_spacing` | Paragraph spacing | Content structure |
| `set_text_case` | Case transformation | UPPERCASE/lowercase/Title |
| `set_text_decoration` | Text styles | Underline/strikethrough |
| `get_styled_text_segments` | Text analysis | Rich text inspection |
| `load_font_async` | Font loading | Custom font access |
| `set_text_properties` | Sizing, truncation and per-range colors | Fixed width that grows down, ellipsis after N lines, color one word |

`set_text_properties` takes `textAutoResize` (`WIDTH_AND_HEIGHT`/`HEIGHT`/`NONE`/`TRUNCATE`, on an existing text), `textTruncation` (`DISABLED`/`ENDING`), `maxLines` (null removes it) and `ranges` (`{start, end, color | variableId}`, end excluded, no overlaps).

## Component tools

| Command | Purpose | Usage example |
|---------|---------|---------------|
| `get_local_components` | Project components | Design system audit |
| `get_remote_components` | Team libraries | Access shared components |
| `create_component_instance` | Use components | Consistent UI elements |
| `set_instance_variant` | Change variant, boolean, text and instance-swap property values of an instance (base names resolved) | Switch button states, toggle an icon. A variant plus TEXT/BOOLEAN values works in one call, also on nested `I<instance>;<child>` ids (variant first, then the rest; use base names) |
| `get_component_properties` | List `componentPropertyDefinitions` of a component set/component | Audit variant/boolean/text props |
| `add_component_property` | Add BOOLEAN / TEXT / INSTANCE_SWAP / VARIANT property | Expose a label or icon toggle |
| `edit_component_property` | Rename, change default / preferred values | Rename a prop |
| `delete_component_property` | Remove a property | Clean up |
| `bind_component_property` | Bind a layer's `characters` / `visible` / `mainComponent` to a property (omit name to unbind) | Text layer -> TEXT prop |

## FigJam tools

| Command | Purpose | Usage example |
|---------|---------|---------------|
| `get_figjam_elements` | Read board contents | Inspect stickies, connectors, shapes, sections, stamps |
| `create_sticky` | Create sticky note | Add ideas, comments, or labels to a board |
| `set_sticky_text` | Update sticky text | Edit existing sticky content |
| `create_shape_with_text` | Create labeled shape | Flowchart nodes, process boxes, decision diamonds |
| `create_connector` | Draw connector arrow | Link stickies or shapes with flow arrows |
| `create_section` | Create section region | Group and organise content areas on the board |

## Variable (design token) and style tools

| Command | Purpose | Usage example |
|---------|---------|---------------|
| `get_variables` | List collections, modes and variables, with `description`, `scopes`, `codeSyntax`, `hiddenFromPublishing`. Alias values come back as `{type:"VARIABLE_ALIAS", id, name, collectionName}`. Optional `collectionId` / `collectionName` filter | Audit Semantic → Primitives links |
| `set_variable` | Create or update a variable. Raw value or alias (`aliasOf: "gray/100"` or `value: {type:"VARIABLE_ALIAS", id}`), per mode (`modeId` / `modeName`), plus `description`, `scopes`, `hiddenFromPublishing`, `codeSyntax: {WEB, ANDROID, iOS}`. Update by `variableId` without repeating the value; with `variableId`, a different `name` renames it in place (id and bindings stay) | `color/surface` = alias of `gray/100` in Claro, `gray/900` in Oscuro |
| `create_variable_collection` | New collection with named modes (`modes: ["Claro","Oscuro"]`; the first replaces "Mode 1") | Create a themed Semantic collection |
| `set_variable_mode` | `add` / `rename` / `remove` a mode by `modeId` or `modeName` | Rename "Mode 1" → "Claro", add "Oscuro" |
| `delete_variables` | Delete variables, or whole collections, by `file` + `id` + exact `name`. A dry run unless `dryRun: false`; refuses if anything in the file uses them, or if not everything could be checked | Remove a collection nobody uses |
| `apply_variable_to_node` | Bind a variable to a node field (`fills/N/color`, `strokes/N/color`, `opacity`, `width`, `itemSpacing`, `padding*`, `padding` shorthand, `cornerRadius`, `strokeWeight`, …; typography fields on text nodes). Checks the variable type | Bind `radius/control` to a button's corner radius |
| `switch_variable_mode` | Set the explicit mode of a collection on a node | Preview a frame in Oscuro |
| `create_text_style` | Create a text style; optional `paragraphSpacing` and `variables` (bind fields right away) | `Body/Regular` bound to `font/size/md` |
| `bind_text_style_variables` | Bind (or unbind with `null`) `fontFamily`, `fontStyle`, `fontWeight`, `fontSize`, `lineHeight`, `letterSpacing`, `paragraphSpacing`, `paragraphIndent` of an existing text style to variables (ID or name). Loads the fonts the variables resolve to | Make text styles follow typography tokens |
| `create_paint_style` | Create a solid colour style | Legacy colour styles |
| `create_effect_style` | Create an effect style; effects take `variables` | Shadows |
| `update_effect_style` | Replace the effects of a local effect style by `styleId`; the id stays, so its nodes follow | Bind `Shadow/M` to colour tokens |
| `rename_style` | Rename a local style (text, paint, effect, grid) by `styleId`; the id and every use stay | `Body/Bold` → `Body/Semibold` |
| `get_style_consumers` | Nodes that use a style (`id`, `name`, `type`, `page`, `fields`), without walking pages; `limit` (default 200) | Where is `Caption/Small` used? |

Notes:
- `delete_variables`: `{file, collections: [{id, name}], variables: [{id, name}], dryRun, allowInUse, timeLimitSeconds}`.
  1. `get_variables` gives the id and the exact name.
  2. Call it without `dryRun` and read `canDelete`, `refusedBecause`, `uses` and `notVisible`.
  3. If it answers `unfinished: true` (`NOT FINISHED`), send the same call again: it goes on from where it was. `checked` says how many pages it has read.
  4. Send the same call with `dryRun: false`. It uses what the dry run read, so it is much shorter. If it answers that the check is not finished, send it again too.
  - **Two files can have a collection with the same name and the same id** (a duplicated file). `file` (link or `fileKey`) says which one you mean: with the plugin in another file it answers `WRONG_FILE`. If an id is not there, or has another name, it answers `NOT_MATCHED`. Either way nothing is deleted.
  - Without `dryRun: false` it only reports: `target` (collections with their modes, variables with how many use each), `users` (totals), `uses` (who, and in which field), `canDelete` and `refusedBecause`.
  - It checks the layers of every page (loads them; hidden ones and the ones inside instances too), local styles, aliases from other variables, component properties, prototype actions, motion, text ranges, table cells, the text of stickies, shapes and connectors, and, for a whole collection, the explicit modes of layers and pages. Any use answers `IN_USE`. `allowInUse: true` deletes anyway and `leftWithoutVariable` says what lost its variable. In Figma those layers keep the variable's last value, and `boundVariables` still names the deleted id.
  - A page that does not load, a layer or property Figma does not let it read, a type of layer or value the tool does not know, or no time left in this call (`timeLimitSeconds`, 60 by default, 75 at most) answers `NOT_CHECKED`, also with `allowInUse`. Library collections and extended collections are always refused.
  - **It can't see other files or branches** that use the variables from a published library; `notVisible` says so, with the publish status.
  - `before` and `after` count what the file has, read again after deleting. If it stops half way it answers `PARTLY_DELETED` with what was deleted and what is still there. There is no undo from here.
  - **`UNKNOWN RESULT`: the connection failed after the delete was sent, so it may have happened, or still be running.** Don't send the delete again: connect and repeat the dry run. `NOT_MATCHED` with "is not in this file" means it was deleted; a normal report means it was not. If the plugin loses its connection before its last check starts, it deletes nothing; after that it can't know. It never knows if only the agent's session is gone.
  - **What it keeps between calls**: the layers it read and Figma has not said to have changed since (`documentchange`, for edits here or by other people). What Figma does not tell of is read again in every last check: explicit modes, motion, new layers, styles, variables, pages, and the types of layer or properties never seen to give an event. All is thrown away after 15 minutes without a call, when the plugin closes or loses its connection, when the targets change, and after deleting.
  - A list that does not fit is cut, and the answer says so with the total (`uses`, `target.variables`, `notChecked`, `boundMeanwhile`).
  - Each call holds the queue of the file up to its time limit, and other commands can go between calls. Figma goes on responding during the long part. Only the last check of a real delete runs without pausing, and Figma stops meanwhile in the window where the plugin runs: 4 to 5 s in files of about 100,000 layers, 30 to 40 s in one of more than 300,000. The dry run says it in words and with the estimated seconds (`deleteStopsFigma`): tell whoever is using the file.
  - **How long**: a file of more than 300,000 layers takes 3 or 4 calls with `timeLimitSeconds: 75`, 3 to 5 minutes in total.
  - **With the file's tab hidden behind another**, Figma tells of changes up to a minute late. A dry run does not wait for them, and `figmaHidden` says so. A real delete does: it leaves an invisible mark in the file and starts its last check only when Figma has told of it, which proves that it told of everything before. If that does not fit in the call, nothing is deleted: send it again. With the file in front it takes a moment. With the computer's screen locked Figma may not tell at all (nothing in 3 minutes when measured): the delete keeps being refused until the screen is unlocked. `Figma's storage does not answer` (or `answers too late`) is the same kind of refusal: call again, with the tab in front if it goes on.
  - Figma tells of a change about 0.1 s late. If somebody binds one of the variables in that moment before the last check, the variable is deleted and `boundMeanwhile` names the layer: only layers bound to what was deleted, in a field that was not in use before. `boundMeanwhileTotal` is how many there are; the list has 20 at most. `changedNotRead` counts the ones that changed and could not be read, and `lastMomentNotChecked` says that Figma had not told yet of that last moment. A change made by another person that has not arrived yet can't be seen either.
- A FLOAT variable bound to `opacity` is read by Figma as a percentage (45 = 45 %), not 0–1 like `node.opacity`. Confirm live before creating `opacity/*` tokens.
- `fontWeight` takes FLOAT variables (400, 600); `fontFamily` and `fontStyle` take STRING variables (`"Inter"`, `"Semi Bold"`).
- Modes per collection depend on the Figma plan (Professional 10, Organization 20). `addMode` fails with `Limited to N modes only` above the limit.
- Variable names cannot contain `.` (Figma rule); use `space/1-5`.
- Effect `variables` is `{color, radius, spread, offsetX, offsetY}`, each a variable ID or name (`collectionName` picks between same names): `color` takes COLOR, the rest FLOAT; `LAYER_BLUR` and `BACKGROUND_BLUR` only `radius`. Loose and bound values can be mixed; a bound field ignores its loose value, and `null` leaves it unbound. A write replaces the effect list: send back `boundVariables` as the reads return it to keep bindings (a different loose value on a field the target already binds replaces the variable). The answer lists what got unbound and, on a node, the effect style it was detached from. A progressive blur needs `blurType` (`PROGRESSIVE` with `startRadius`, `startOffset`, `endOffset`, or `NORMAL` to replace it). `get_styles` includes effects for up to 100 effect styles (`truncated`, `effectStyleIds`; unknown ids come back in `effectStyleIdsNotFound`). `get_node_info` (`effects[].boundVariables`) and `get_styles` (effect styles include `effects`) show what is bound. Figma accepts `spread` only on rectangles, ellipses, and frames, components or instances with a visible fill and `clipsContent`. Noise, texture and glass effects are not supported.

## When the file's tab is hidden behind another

Everything that is loaded is read and written at the same speed as in front. Three things change, and no tool can avoid them:

- **An edit made from another window whose tab is hidden can take up to a minute to arrive**, by a person or by an agent. No check here can see it before it arrives: not the last check of `delete_variables`, nor a read before a write.
- **After some minutes the tab can lose its connection to Figma's servers.** What is loaded goes on working. What is not (a page that was never opened, an id that does not exist, a component or variable of a library) fails with "Unable to establish connection to Figma after 10 seconds", and that error can take more than a minute and a half. Repeating the call does not help: somebody has to put the tab in front.
- `figmaHidden` in the answer of `delete_variables` says that the tab was hidden.

## Understanding coordinate systems

Figma uses two coordinate systems:

- **Global coordinates** (`absoluteBoundingBox`): Position relative to canvas origin (0,0)
- **Local coordinates** (`localPosition`): Position relative to parent node

**When to use which:**
- `get_node_info` also returns `layout` (auto layout, padding, spacing, sizing, grow/align, min/max), `strokeInfo` (weights incl. per-side, align, `dashPattern`), `effects` and `component` (property definitions / references) when the node has them
- `depth` (default 1) of `get_node_info` / `get_nodes_info` now limits the work in the plugin: children beyond `depth` are `{id,name,type}` stubs and are never exported. Above 1500 descendants (and always for pages) the plugin skips `exportAsync` and builds a lighter doc (`serializedBy: "lite"`, `descendantCountExceeds`, `childCount`).
- Prototype links come as `interactions` (`[{ trigger, actions }]`) in both reads, on nodes and on the `{id,name,type}` stubs beyond `depth`. In the big read (`serializedBy: "lite"`) the values are what the Figma Plugin API gives in `node.reactions` (a legacy single `action` becomes `actions: [action]`) and the doc says `interactionsSource: "reactions"`; the `exportAsync` read gives the REST export's own values. They may differ in small fields, and the time units of `transition.duration` and `timeout` were not compared live (`set_reactions` here takes seconds; the REST export may use milliseconds): check the unit before comparing numbers between the two reads. If reading `reactions` of a node fails, that node has `interactionsError` with the reason (no `interactions` does not mean no links in that case). VECTOR nodes without links are left out and counted in `skipped` (`{ VECTOR: n }`): the ones the plugin leaves out are added up on the root of the read, and the ones the MCP server drops are counted on the node that held them; a VECTOR with links (or whose links could not be read) is kept. An MCP session started before the session keeper has to reconnect (`/mcp`) to get this; newer ones move over on their own after the deploy
- Replies above 8 MB (`get_node_info`, `get_nodes_info`, `scan_text_nodes`) fail with a clear `Response too large` error instead of dropping the plugin connection; use a lower depth or `get_node_children`
- Reads serialize at most 2000 nodes per call (shared across `get_nodes_info`); beyond that children are stubs and the result has `truncated: true` and `truncatedReason`
- `scan_text_nodes` no longer highlights nodes by default; `highlight: true` temporarily changes fills (and is slow)
- `scan_text_nodes` takes `maxResults` (default 2000) and returns `truncated: true` when it stops early
- `get_node_info` returns both `absoluteBoundingBox` (global) and `localPosition` (local)
- `move_node` expects local coordinates (same as create operations)
- To move a node to its current position, use `localPosition.x` and `localPosition.y`

**Example:**
```
Frame at (100, 50)
  └─ Rectangle
     - absoluteBoundingBox: {x: 150, y: 80}  ← Global position
     - localPosition: {x: 50, y: 30}         ← Use for move_node
```

## Effective prompt examples

```
✅ Good: "Create a dashboard with side navigation, a header with user 
profile, and a main area with metric cards"

✅ Good: "Redesign this button component with hover states and 
better contrast ratios"

✅ Good: "Analyze the accessibility of this screen and fix the 
contrast issues"

❌ Avoid: "Make it pretty" (too vague)

❌ Avoid: "Improve the design" (no specific criteria)
```

## Usage tips

1. **Be specific:** The more detailed the instruction, the better the result
2. **Use references:** "Like the button in the previous section" helps maintain consistency
3. **Break down complex tasks:** It's better to make several small changes than one very large one
4. **Check selection:** Make sure the correct element is selected before requesting modifications
