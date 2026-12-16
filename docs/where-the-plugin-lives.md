# Where the plugin lives relative to Landing Factory

Written 2026-12-16. Franco decides; nothing has moved.

## Resumen para Franco

1. Hoy el plugin es un repo aparte (tu fork) y Landing Factory lo usa desde `~/dev/tools/claude-talk-to-figma-mcp`. La pregunta es si conviene traerlo "todo a un lugar".
2. Comparé cuatro opciones: submódulo, subtree, paquete dentro de landing-factory (con tu fork como upstream) y seguir separado pero bien enlazado.
3. **Recomiendo seguir separado y enlazado.** Lo que corre (el relay, el MCP de cada sesión, el plugin que Figma carga desde una ruta fija) tiene que salir de **una sola copia estable**, no de cada worktree. Ninguna opción "dentro" de landing-factory cambia eso; solo agrega pasos o acopla el plugin al refactor que está moviendo carpetas.
4. El submódulo es la peor de las cuatro para cómo trabajan tus agentes: 24 worktrees de landing-factory, cada uno necesitaría su propia copia del submódulo, y cada cambio serían dos PRs (uno en el plugin, otro para mover el puntero).
5. Si igual quieres un solo repo, la mejor forma es un subtree en `tools/figma-mcp` **después** del refactor, con la copia que corre siendo un clon aparte. Lo dejo escrito abajo.
6. Lo que da la sensación de "un lugar" sin mover código: que la skill `figma-connect` de Landing Factory apunte al `AGENTS.md` y a la skill `change-figma-plugin` de este repo. Es un cambio chico en landing-factory que no hice (la tarea no lo permitía).

## What has to stay true wherever the code lives

- **One running copy.** The relay is one process on port 3055 for everyone. Every Claude session starts the MCP server from the absolute path in the user-scope MCP config (`~/.claude.json`: `node ~/dev/tools/claude-talk-to-figma-mcp/dist/talk_to_figma_mcp/server.js`). Figma loads the development plugin from the folder its `manifest.json` was imported from, and keeps that path. Moving the code means changing the MCP config and re-importing the manifest in Figma, once.
- **That copy can't be a worktree.** Worktrees come and go (Orca removes them when a task ends); the runtime must outlive them. Today the runtime is the plugin repo's main checkout, which nobody works in directly.
- **Upstream stays mergeable.** The fork still takes fixes from arinspunk/claude-talk-to-figma-mcp.
- **Agents change it from Landing Factory tasks.** A Landing Factory worker that hits a gap needs to find the code, the rules (`AGENTS.md`), make a PR and get the change running without breaking the other agents ([restarting.md](restarting.md)).

## The options

| | A. Git submodule in landing-factory | B. Git subtree in landing-factory | C. Package in the pnpm workspace, fork as upstream | D. Separate repo, linked (today, improved) |
|---|---|---|---|---|
| Where the code is | own repo; landing-factory pins a commit at e.g. `tools/figma-mcp` | copied into landing-factory at a prefix, history merged in | a landing-factory module (`tools/figma-mcp`), synced from the fork by hand | own repo at `~/dev/tools/claude-talk-to-figma-mcp` |
| Agents editing from a landing-factory worktree | must `git submodule update --init` in each worktree (new worktrees don't populate submodules), work on a detached HEAD, commit and push inside the submodule, then bump the pointer | edit like any landing-factory file | edit like any landing-factory module, under its module rules | open a worktree of the plugin repo (Orca handles several repos) and follow this repo's AGENTS.md |
| PR flow | **two PRs per change** (plugin repo, then the pointer in landing-factory); parallel worktrees conflict on the pointer | one landing-factory PR; syncing to the fork is a separate `git subtree push` someone must remember | one landing-factory PR; the fork drifts unless someone ports changes | one plugin PR |
| CI | landing-factory's checkout needs `submodules: true`; tests run in the plugin repo | landing-factory would have to run Bun + jest for this folder (it has no general CI yet) | as B, plus `pnpm install` in every worktree pulls the plugin's deps (the workspace globs `tools/*`) | the plugin repo's own workflow (runs on every PR since docs/agent-context) |
| How Claude Code finds the MCP server | still one absolute path; pointing it inside landing-factory ties it to landing-factory's main checkout | same as A | same as A | unchanged |
| Orca worktrees (24 today in landing-factory) | each worktree gets its own submodule copy, `bun install` and build if it touches it; cleanup leaves stray module dirs | the folder is in every worktree, no extra step | the folder is in every worktree and in every `pnpm install` | not involved |
| Modular-monolith refactor (`openspec/changes/stabilize-for-mvp/refactor-plan.md`) | the pin path moves with `tools/`; runtime path breaks if it lives there | as A; the folder would also need a README and module-check compliance | must follow the naming and module rules (README first line, public API, `check:modules`), during 52 steps that move folders | untouched |
| Upstream merges | in the plugin repo, as today | `git subtree pull` into landing-factory, history gets mixed | manual ports | `git fetch upstream` + PR, as today |
| "Everything in one place" | partly: the folder is there, the work isn't | yes | yes | no, but one link away |

## Recommendation: D, separate and linked

The runtime has to be one stable checkout outside any worktree whichever option is chosen, so bringing the code into landing-factory doesn't remove the second place; it only changes who owns the commits. A and C add steps to every change (two PRs, or pnpm and module rules for a Bun tool with its own upstream), and all three tie the plugin to landing-factory's refactor while that refactor is moving folders. D keeps one PR per change and CI that already runs, and doesn't touch the MCP path or the Figma manifest.

What makes D feel like one place:

1. **This repo carries its own context**: `AGENTS.md`, the `change-figma-plugin` skill, [adding-a-tool.md](adding-a-tool.md), [restarting.md](restarting.md), `CAPABILITY-GAPS.md` (docs/agent-context and feat/safe-restart).
2. **Landing Factory points to it** (a later, small landing-factory PR; not done here): the `figma-connect` skill says "to change a tool, read `~/dev/tools/claude-talk-to-figma-mcp/AGENTS.md` and its `change-figma-plugin` skill; work in a worktree of that repo, never in the live checkout"; `docs/design/figma/README.md` links the same.
3. **Gap rows**: today `figma-connect` sends workers to write `CAPABILITY-GAPS.md` in the live checkout. Either keep that (AGENTS.md accepts it as the one local change there) or make it a docs PR in this repo.

## If Franco still wants one repo

Then **B (subtree) at `tools/figma-mcp`, after the refactor's move steps land**, with:

- the runtime as a separate clone of landing-factory's main (or a sparse checkout of `tools/figma-mcp`) at a fixed path, and the MCP config and the Figma manifest re-pointed there once;
- `git subtree push --prefix tools/figma-mcp` to keep the fork current, and `git subtree pull` for upstream;
- the folder's own `AGENTS.md` (this one moves with it), as landing-factory does per module;
- a landing-factory workflow that runs `bun run build && bun run test` for that folder.

Not a submodule: in a repo worked through many worktrees by agents, a submodule doubles the PRs and adds a per-worktree init step that agents will forget.
