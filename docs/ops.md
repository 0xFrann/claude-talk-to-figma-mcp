# Operating the fork: merge, deploy, record

How a change gets from a PR to the agents without Franco merging by hand, and where every merge, deploy and restart is recorded. Restart mechanics and recovery are in [restarting.md](restarting.md).

## The live checkout

Agents run what is built in one checkout on Franco's Mac: **`~/dev/tools/claude-talk-to-figma-mcp`**, on `main`. Every Claude session starts its MCP server from there (user-scope MCP config), the relay runs its `dist/socket.js`, and Figma loads the plugin from its `src/claude_mcp_plugin/manifest.json`.

- It only moves through `figma-restart.mjs deploy`, to a commit that is on `origin/main`. Nobody edits, builds a branch or switches branches there.
- `export FIGMA_LIVE_CHECKOUT=~/dev/tools/claude-talk-to-figma-mcp` lets the scripts find it from a worktree; otherwise pass `--repo`.

## Flow

1. **Branch** from the current `main`: `<type>/<slug>` (`feat`, `fix`, `docs`, `refactor`, `chore`, `ci`, `test`, `spike`). Commits and the PR title `<type>(<area>): <what changes>`, in English.
2. **PR** against `main` of origin: `gh pr create -R 0xFrann/claude-talk-to-figma-mcp --base main`. The body is in Spanish: what it does, how it was tested, what has to happen after merging. It ends with a line `Author-Session: <your session id>` (in Orca, `orca_session_id:$ORCA_AGENT_SESSION_ID`).
3. **Checks**: `Build & Test (20.x)`, `Build & Test (22.x)` (build, type check, plugin check, jest) and `names` must be green on the head commit.
4. **Review** by another agent session. The reviewer reads the diff, runs what it needs, and comments:

   ```
   Review OK <head sha>
   <what was checked, problems found or none>
   Reviewed-By-Session: <reviewer session id>
   ```

   A new push makes the review stale: it has to be repeated for the new head.
5. **Merge**: the author runs `node scripts/pr-merge.mjs <n>`. It refuses (exit 2) unless the rules below hold, then squash-merges with `--match-head-commit` and writes the trailers.
6. **Deploy**: `node scripts/figma-restart.mjs deploy --repo ~/dev/tools/claude-talk-to-figma-mcp --wait 900`. If it says "deferred" (exit 2), nothing changed: run it again later. The next merge's deploy also carries this one.

## What an agent may merge without Franco

`pr-merge.mjs` enforces these rules:

- base `main`, not a draft, mergeable, not behind `main`;
- all checks on the head commit finished and green;
- `Author-Session:` in the body, and a `Review OK <head sha>` with `Reviewed-By-Session:` from a different session;
- no commits from upstream (arinspunk), and none of these paths: `src/socket.ts`, `src/talk_to_figma_mcp/utils/websocket.ts`, `src/talk_to_figma_mcp/utils/plugin-autolaunch.ts`, `src/talk_to_figma_mcp/relaunch-plugin.ts`, `.github/**`, `scripts/pr-merge.mjs`, `scripts/figma-restart.mjs`, `docs/ops.md`.

Anything outside those rules needs Franco: he adds the label `franco-ok` (or merges himself). Using `--force` on a restart also needs him. A PR that changes `code.js` says in its body whether it was checked live in Figma. If it was not, its deploy waits until Franco is around.

GitHub cannot tell agents apart (they all use Franco's account), so the review rule is kept by the script and by this page, not by GitHub. The ruleset on `main` (required checks, squash only, no force push) is what GitHub does enforce.

## When a restart happens

`figma-restart.mjs` restarts the relay or the plugin only when **no command is in flight and none ran in the last 120 s** (`--idle`). Agents that are joined but quiet don't block it: after a relay restart, MCP servers rejoin their channel by themselves and the plugin reconnects. `--wait <s>` is how long to keep waiting for that quiet moment (default: `--idle`). If it never comes, the script changes nothing and exits 2.

`deploy` restarts only what changed between the live commit and `origin/main`:

| Changed | Deploy does |
|---|---|
| `src/socket.ts` | build, restart the relay, check the plugin answers `ping` |
| `src/claude_mcp_plugin/**` | build, reopen the plugin in its Figma file, check `ping` with a new `startedAt` |
| `src/talk_to_figma_mcp/**` | build. Sessions pick it up on `/mcp` → Reconnect or a new session |
| anything else | fast-forward and build |
| `package.json`, `bun.lock` | also `bun install` |

If the build fails, or the plugin doesn't answer within 45 s after a restart, it **rolls back**: it resets the live checkout to the previous commit, rebuilds, restarts the same pieces, and records a `rollback-*` tag. The PR stays merged. Fix forward with a new PR, or revert it with a PR.

## The record

Everything is in git: there is no log file to conflict over.

- **Merges**: the squash commit on `main` carries trailers:

  ```
  docs(gaps): add a row (#42)

  Author-Session: orca_session_id:…
  Reviewed-By-Session: orca_session_id:…
  Merged-By-Session: orca_session_id:…
  Approved-By: Franco (label franco-ok)     # only when the label was used
  Checks: https://github.com/…/actions/runs/…
  ```

  A commit without `Merged-By-Session` was merged by hand.
- **Deploys, restarts, rollbacks**: annotated tags pushed to origin, `live-YYYYMMDD-N`, `restart-YYYYMMDD-N` and `rollback-YYYYMMDD-N`. Each tag message is YAML:

  ```
  deploy 56d90bccb2d7

  at: 2026-12-16T15:53:19.296Z
  who: orca_session_id:…
  what: relay+plugin+mcp | none
  from: 86529314b065
  to: 56d90bccb2d7
  prs: [99]
  waited_s: 3
  agents_at_restart: 1
  forced: false
  ping: ok | fail | skipped
  rollback: false
  ```

  A rollback tag also has `reason` and `rollback_ping`. A `restart-*` tag (relay/plugin/all without a deploy) has `what`, `sha`, `waited_s`, `agents_at_restart`, `forced` and `ping`. `--no-record` skips the tag, for tests against a second relay.
- **Reading it**: `node scripts/ops-log.mjs --since 2026-12-16` prints merges and tags in order, plus totals (merges, how many were autonomous, deploys, restarts, rollbacks, forced restarts, ping failures). `--json` gives the same as data.

## Versions

`package.json` keeps upstream's version, so syncing with upstream doesn't conflict. The fork's versions are the `live-*` tags: what ran, when, and with which PRs. `CHANGELOG.md` keeps upstream's history.

## Review of the autonomous flow

Franco approved the flow on 2026-12-16 with a review at 3 days, 1 week, 2 weeks and 1 month after it starts. A single Orca automation reschedules itself after each run, writes `docs/reviews/<date>.md` from `ops-log.mjs` through a `docs(reviews)` PR, and removes itself after the last one.
