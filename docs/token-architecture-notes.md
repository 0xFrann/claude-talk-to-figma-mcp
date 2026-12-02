# Token architecture notes (Figma variables → `@lf/ui` CSS variables)

Short notes on how Figma structures variables in its own public kits, what the plugin can now do, and a target structure for landing-factory.

## Sources and what could be read

| Source | Read? | What it shows |
| --- | --- | --- |
| [UI3: Figma's UI kit](https://www.figma.com/community/file/1486123838948777078/ui3-figmas-ui-kit) | **No.** The community page returns HTTP 403 to non-browser clients. | Nothing verified. Open it in Figma to check how its collections and modes are named. |
| [Simple Design System (SDS)](https://github.com/figma/sds), Figma's public reference design system | Yes (GitHub repo). The [community file](https://www.figma.com/community/file/1380235722331273046) returned 403. | Generated [`src/theme.css`](https://github.com/figma/sds/blob/main/src/theme.css) has one section per collection/mode, written from the Figma variables by `npm run script:tokens:rest` |
| [Help: Guide to variables](https://help.figma.com/hc/en-us/articles/14506821864087) | Yes | "Any variable can reference another variable of the same type." Typography variable types |
| [Help: Create and manage variables](https://help.figma.com/hc/en-us/articles/15145852043927) | Yes | Aliases, scopes per type, code syntax (one name per platform: Web, Android, iOS), "Hide from publishing" |
| [Help: Modes for variables](https://help.figma.com/hc/en-us/articles/15343816063383) | Yes | Light/dark example; the leftmost mode is the default; import groups map to `/` |
| [Plugin API: Variable](https://developers.figma.com/docs/plugins/api/Variable/), [VariableCollection](https://developers.figma.com/docs/plugins/api/VariableCollection/), [VariableScope](https://developers.figma.com/docs/plugins/api/VariableScope/), [VariableBindableTextField](https://developers.figma.com/docs/plugins/api/VariableBindableTextField/), [VariableBindableNodeField](https://developers.figma.com/docs/plugins/api/VariableBindableNodeField/), [TextStyle.setBoundVariable](https://developers.figma.com/docs/plugins/api/properties/TextStyle-setboundvariable/) | Yes | API used by the plugin (below) |
| [Compare plans](https://help.figma.com/hc/en-us/articles/360040328273) | Yes | Modes per collection: Professional 10, Organization 20, Enterprise unlimited |

## What SDS does, and what we should copy

1. **Two tiers.** SDS has collections `color_primitives` (raw palette, e.g. `--sds-color-brand-800`) and `color`, with modes `sds_light` (default) and `sds_dark`. Each semantic token aliases a primitive: `--sds-color-background-brand-default: var(--sds-color-brand-800)`. **Copy this:** Semantic aliases Primitives and never holds a raw value.
2. **Modes only on the semantic layer.** Primitives have a single mode; the theme is chosen in the semantic collection. Dark mode in the CSS is `@media (prefers-color-scheme: dark)` or a `[data-theme]` selector that overrides only semantic variables. **Copy this.**
3. **Typography as variables plus styles.** SDS has a `typography_primitives` collection (family, weights, sizes) and a `typography` collection. Its text styles are composed from variables: `--sds-font-body-base: normal var(--sds-typography-body-font-weight-regular) var(--sds-typography-body-size-medium) var(--sds-typography-body-font-family)`. Line height is not a variable in SDS. **Copy, and add line height:** our text styles bind family, weight, size and line height.
4. **Names are slash paths that become kebab CSS names.** `color/background/brand/default` becomes `--sds-color-background-brand-default`. SDS writes the `codeSyntax` with a script (`scripts/tokens/tokensCodeSyntaxes.js`). **Copy this:** set `codeSyntax.WEB` on every variable to the exact `@lf/ui` CSS variable, so Dev Mode shows `var(--lf-…)`.
5. **Scopes.** These are what make the variable picker usable. Number variables can be scoped to gap, padding, radius, width/height, typography fields or opacity. Colour variables can be scoped to frame fill, shape fill, text fill, stroke or effect. String variables can be scoped to font family or style. **Copy this:** scope semantic tokens tightly, and give primitives no scopes (`[]`) and `hiddenFromPublishing: true`, so people pick semantic tokens.

## Plugin API facts that shape the structure

- Aliases must have the same type. Figma rejects cycles, and the plugin checks for them before writing.
- `fontWeight` takes **FLOAT** (400, 600). `fontFamily` and `fontStyle` take **STRING** (`"Inter"`, `"Semi Bold"`). Pick one of `fontWeight` or `fontStyle` per style; binding both is redundant.
- `lineHeight` and `letterSpacing` bound to a FLOAT variable are expected to apply as **pixels**; the API docs don't state a unit. Store `font/line-height/*` as px values and check the first binding with `get_styles` (which now returns `lineHeight` with its unit).
- A font must be loaded before a text style changes. `bind_text_style_variables` loads the current font and every family/style the variables can resolve to, following aliases in all modes. Missing combinations come back as warnings.
- Opacity bound to a variable is expected to be **0–100** (45 = 45 %), not 0–1. Verify live before creating `opacity/disabled`.
- Variable names cannot contain `.`, so keep `space/1-5`.

## Recommendation for landing-factory

1. **Primitives** (1 mode `Value`, `hiddenFromPublishing: true`, `scopes: []`): keep `gray/100`, `space/1-5`, … and add `font/family/sans` (STRING), `font/weight/{regular,medium,semibold}` (FLOAT), `font/size/{xs…2xl}`, `font/line-height/{…}` (px), `opacity/disabled` (45), `radius/{…}`.
2. **Semantic** (modes `Claro` default, `Oscuro`): every value is an alias of a Primitive. Today these 31 variables hold duplicated raw values; re-link them. Oscuro aliases the opposite end of the gray scale.
3. Keep semantic names role-based (`color/surface`, `color/text/muted`, `spacing/control-gap`, `radius/control`, `size/control-md`), plus `type/body/size`, `type/body/line-height` and `type/heading/weight` for typography roles.
4. Scope semantic tokens: `color/surface*` → FRAME_FILL, SHAPE_FILL; `color/text*` → TEXT_FILL; `color/border*` → STROKE_COLOR; `spacing/*` → GAP; `radius/*` → CORNER_RADIUS; `size/*` → WIDTH_HEIGHT.
5. `codeSyntax.WEB` = `var(--lf-<name with / → ->)`, e.g. `color/surface` → `var(--lf-color-surface)`. Do this for both collections, so the CSS export and Dev Mode use the same names as `@lf/ui`.
6. Bind the 5 text styles (`Body/Regular` etc.) to the `type/*` semantic variables (or to primitives if there is no semantic typography yet): fontFamily, fontWeight, fontSize, lineHeight. A text change then only means editing variables.
7. Components bind only Semantic variables, never Primitives. `get_node_info` now shows the bound variable names, so this can be checked.
