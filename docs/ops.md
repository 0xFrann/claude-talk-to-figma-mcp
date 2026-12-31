# Operating the fork: merge, deploy, record

How a change gets from a PR to the agents without waiting for Franco, and where every merge, deploy and restart is recorded. Restart mechanics and recovery are in [restarting.md](restarting.md).

## The live checkout

Agents run what is built in one checkout on Franco's Mac: **`~/dev/tools/claude-talk-to-figma-mcp`**, on `main`. Every Claude session starts its MCP server from there (user-scope MCP config), the relay runs its `dist/socket.js`, and Figma loads the plugin from its `src/claude_mcp_plugin/manifest.json`.

- After the first step below, it only moves through `figma-restart.mjs deploy`, to a commit that is on `origin/main`. Nobody edits, builds a branch or switches branches there.
- `export FIGMA_LIVE_CHECKOUT=~/dev/tools/claude-talk-to-figma-mcp` lets the scripts find it from a worktree; otherwise pass `--repo`.

- launchd keeps its relay running once `figma-restart.mjs install-service` was run there ([restarting.md](restarting.md#who-keeps-the-relay-running)). `figma-restart.mjs status` says if it does.

### The first step onto `main`, by hand

`deploy` compares `origin/main` with the **last completed deploy**, which it keeps in the checkout's `.git/figma-deploy.json`. A checkout that has none is refused, because nobody knows what is running from it. So the first time is by hand. An agent does it; `all` waits for the relay to be quiet like any restart (it restarts the relay and reopens the plugin):

```sh
cd ~/dev/tools/claude-talk-to-figma-mcp
git status                # must be clean; move untracked files that main also has out of the way
git fetch origin && git switch main && git merge --ff-only origin/main
bun install --frozen-lockfile
bun run build
node scripts/figma-restart.mjs all --wait 900
```

`all` builds again, checks that the MCP server starts, restarts the relay, reopens the plugin and waits for its `ping`. If that works it tags `restart-*` and writes that commit down as the last completed deploy. If it exits 1, fix the cause and run `all` again: until it succeeds, `deploy` refuses. The relay running at that moment may be older than `status.channels`, and then the script learns the plugin's channel from `~/.claude-talk-to-figma/files.json`; `--channel <id>` names it explicitly. Open sessions move to the new MCP server by themselves ([one-version.md](one-version.md)).

Use `all` the same way if someone ever moves the checkout by hand and `deploy` refuses. One case is Franco's: if `git status` shows changes or files that no PR explains, they are his work in progress. Leave them and ask him; don't stash, move or delete them.

### Putting the self-updating sessions into service, once

Sessions opened before 2026-12-21's change keep their build until they are restarted. After merging it:

1. Run `deploy` with the script of a checkout that already has the change (`node <worktree on main>/scripts/figma-restart.mjs deploy --repo ~/dev/tools/claude-talk-to-figma-mcp --wait 900`). If it was run with the live checkout's own older script, run `deploy` once more: it says "Nothing to deploy" and publishes the version.
2. `node scripts/figma-restart.mjs sessions` lists the sessions that need one restart by hand. Restart them (or `/mcp` → Reconnect in the terminal) and join the channel again. The Claude configuration does not change.

### Putting the relay under launchd, once

After merging the change that adds `install-service`. The live checkout's own script is still the old one, which starts the relay with the variables of the session that runs it, and the relay then dies when that session closes ([why](restarting.md#who-keeps-the-relay-running)). So run the new script, from a separate worktree on the merged `main`:

```sh
LIVE=~/dev/tools/claude-talk-to-figma-mcp
git -C $LIVE fetch origin && git -C $LIVE worktree add --detach /tmp/figma-main origin/main
cd /tmp/figma-main
export TMPDIR="$(getconf DARWIN_USER_TEMP_DIR)"                              # not the one of a session
node scripts/figma-restart.mjs deploy --repo $LIVE --wait 900               # in the background
node scripts/figma-restart.mjs install-service --repo $LIVE --dry-run       # read the plist: bun, dist/socket.js and TMPDIR
node scripts/figma-restart.mjs install-service --repo $LIVE --wait 900      # waits for quiet and restarts the relay once more
node scripts/figma-restart.mjs status --repo $LIVE                          # "keeps this relay running"
git -C $LIVE worktree remove /tmp/figma-main
```

If `deploy` exits other than 0, stop there and don't install. If `install-service` exits 1, read what it says: when launchd refused the job it has already put a detached relay back.

**Before reverting that change**, run `uninstall-service --repo $LIVE --wait 900`, and only then merge and deploy the revert. An older script doesn't know the service: launchd would bring the relay back while the script is replacing it, and nobody could remove it with the script.

## Flow

1. **Branch** from the current `main`: `<type>/<slug>` (`feat`, `fix`, `docs`, `refactor`, `chore`, `ci`, `test`, `spike`). Commits and the PR title `<type>(<area>): <what changes>`, in English.
2. **PR** against `main` of origin: `gh pr create -R 0xFrann/claude-talk-to-figma-mcp --base main`. The body is in Spanish: what it does, how it was tested, what has to happen after merging. It ends with a line `Author-Session: orca_session_id:<uuid>` (the uuid is `$ORCA_AGENT_SESSION_ID`; the full form is required).
3. **Checks**: `Build & Test (20.x)`, `Build & Test (22.x)` (build, type check, plugin check, jest) and `names` must be green on the head commit.
4. **Review** by another agent session. The reviewer reads the diff, runs what it needs, and comments:

   ```
   Review OK <head sha>
   <what was checked, problems found or none>
   Reviewed-By-Session: orca_session_id:<uuid>
   ```

   If something is wrong, the first line is `Review NOT OK <head sha>`. The last review of each session is the one that counts, and one NOT OK blocks the merge until that session says OK. A NOT OK without its session can't be lifted by another review: edit the comment to add the session, or delete it. A new push makes every review stale: it has to be repeated for the new head.
5. **Merge**: the author runs `node scripts/pr-merge.mjs <n>`. It refuses (exit 2) unless the rules below hold, then squash-merges with `--match-head-commit` and writes the trailers. If the author's task says to stop when the PR is ready, the session that gave the task, or the reviewer it asks, merges with the same script and checks; author and reviewer are still different sessions.
6. **Deploy**: `node scripts/figma-restart.mjs deploy --repo ~/dev/tools/claude-talk-to-figma-mcp --wait 900`. Run it **in the background**: waiting for quiet can take longer than an agent's foreground command is allowed to run. If it exits 2, nothing was restarted and the checkout is where it was: read why, and run it again later. The next merge's deploy also carries this one. **The session that merged deploys**, unless its task or the PR says otherwise (a PR that changes only Markdown docs, `.claude/` or tests, a gaps-only one included, needs no deploy of its own: the next deploy carries it; tool descriptions, error messages and the plugin window's copy do run, so they need one, and so does a PR that mixes both), and then [comments on the PR what it checked](#what-an-agent-may-merge).

## What an agent may merge

`pr-merge.mjs` refuses unless all of this holds:

- base `main`, not a draft, mergeable, and with every commit of `main` (it compares the branches itself, because GitHub only reports "behind" when a ruleset asks for it);
- the last run of `Build & Test (20.x)`, `Build & Test (22.x)` and `names` on the head commit succeeded, and no other check is red or running. A required check that was skipped or never ran doesn't count;
- `Author-Session:` in the body, a `Review OK <head sha>` from a different session, and no session whose last word on that head is NOT OK. Sessions must be written in full (`orca_session_id:<uuid>`), and only comments and reviews from the repo owner's account count;
- if it touches a **protected path** (under its new or old name: `src/socket.ts`, `src/claude_mcp_plugin/ui.html`, `src/talk_to_figma_mcp/utils/websocket.ts`, `src/talk_to_figma_mcp/utils/socket-autostart.ts`, `src/talk_to_figma_mcp/utils/plugin-autolaunch.ts`, `src/talk_to_figma_mcp/session-keeper.ts`, `src/talk_to_figma_mcp/utils/keeper-link.ts`, `src/talk_to_figma_mcp/relaunch-plugin.ts`, `.github/**`, `package.json`, `scripts/check-plugin.mjs`, `scripts/pr-merge.mjs`, `scripts/figma-restart.mjs`, `docs/ops.md`), the `Review OK <head sha>` of another session also has a line `Protected-Paths: checked`. The reviewer writes it only after reading those files whole, not only the diff's context, and running what they affect (for the relay or the protocol: the relay tests and a second relay on another port, as in [restarting.md](restarting.md); for the scripts: their tests). The merge commit lists the paths in a `Protected-Paths:` trailer;
- no commits from upstream (arinspunk).

The author decides the merge; nobody waits for Franco for a protected path. Those paths reach every agent at once, so they get the stricter review above, and a deploy that breaks them goes back by itself (see Rollback).

**What stays with Franco, and why:**

- **Merges from upstream.** That code was written outside the fork, by someone no session reviewed with, and taking it or not is a choice about which project the fork follows, not a question a review can answer. It needs his approval of that PR, and on the PR a comment that says exactly `franco-ok <full head sha>` (or he merges himself). Who may write that comment is [below](#who-writes-franco-ok). With anything else in the comment it doesn't count: not in a code block, not in a quote, not with a word before or after. So an agent can ask for it in a sentence without granting it. It is tied to that commit, so a push after it needs a new one. A `franco-ok` label does nothing. A `franco-ok` on the head also stands in for `Protected-Paths: checked`.
- **`--force` on a restart.** It cuts the commands other agents have in flight, and a rollback can't give those back; the agents belong to other repos and tasks, so whether their work may be cut is decided by the person they work for. The normal path, waiting for quiet with `--wait`, never needs him.
- **His account, credentials and machine**: GitHub settings and rulesets, tokens, Figma's login, and opening the Figma app with his session or unlocking his screen when a deploy needs the Figma menu. No agent has those.

#### Who writes `franco-ok`

Franco, or Tecnología (the tech bot that maintains this fork) on Franco's behalf, with the shared account. Below, "the coordinator" means Tecnología only: a session that dispatches workers is not that coordinator.

Where this comes from:

- **Fact.** On 2026-12-18 Tecnología asked in Orca for approval of PR 20, to be given as a comment on GitHub. Franco approved the PR from Orca and declined to carry out steps in GitHub.
- **Tecnología's deduction.** The script needs that comment, so the coordinator writes it, and only after an explicit approval in Orca of that PR. Franco was told this on the Orca item the same day; that is not an agreement from Franco. If Franco says otherwise, that replaces this rule.

The rule:

- **Only after Franco approved that PR in Orca.** A general permission, or silence, is not enough: without an explicit approval of that PR, never. A push after the approval needs a new one.
- **Only Tecnología.** No other agent writes it, not even when Franco says yes to it in a chat.
- **Next to it goes a second comment** that says who writes it, when and where Franco approved, and, in clear words, what was approved. It is separate because the `franco-ok` comment counts only when it holds nothing else.

**Gaps-only merges.** Diseño may merge by hand, without `pr-merge.mjs`, a PR that changes only `CAPABILITY-GAPS.md`, with green checks (the three above), and tells Tecnología (Diseño is the design bot and Tecnología the tech bot; both maintain this fork). Title the merge `<title> (#N)`. A PR that touches any other file goes through the script.

**`code.js` and live checks.** A PR that changes `code.js` says in its body whether it was checked live in Figma. If it was not, the deploy still goes: the plugin answers `ping` after the reload or the deploy rolls back. Once it is live, the author (or another agent) checks it with a read, or with writes only where its task allows. Nobody waits for Franco for that.

**After every deploy, a comment on the PR** says what was checked live and the result, or that it was not checked. That goes for each PR the deploy carried that changes what runs (plugin, MCP server, relay or scripts); whoever deployed sees that it is written.

### What the script can't prevent

Every agent uses Franco's GitHub account, so GitHub and the script see one person. The script can't tell apart:

- a `franco-ok` written by Franco from one written by an agent, or an approval in Orca from none. **No agent writes `franco-ok` except Tecnología, as [above](#who-writes-franco-ok).** The merge commit records the link to the comment (`Franco-OK: <url>`), not a claim that Franco wrote or approved it;
- a review by another session from one the author wrote with an invented session id, and a `Protected-Paths: checked` written without reading the files;
- a merge through `pr-merge.mjs` from one with `gh pr merge` or the web. Those lack the `Merged-By-Session` trailer, and `ops-log.mjs` lists them as merged by hand, or as `gaps-only` when the commit changes only `CAPABILITY-GAPS.md`. That label says which files changed, not who merged or whether the checks were green.

Those three are rules for agents, and the record is there so that breaking them shows. What GitHub can enforce on its own is the ruleset on `main` (required checks, squash only, no force push), **once Franco turns it on**; until then, nothing on GitHub's side stops a merge with red checks.

## When a restart happens

`figma-restart.mjs` restarts the relay or the plugin only after seeing the relay quiet for 120 s (`--idle`): **no command in flight and none run in that time**. It looks again after the build, right before restarting, and if a command ran meanwhile it waits for another quiet stretch. Agents that are joined but quiet don't block it: after a relay restart, MCP servers rejoin their channel by themselves and the plugin reconnects. `--wait <s>` is how long to keep waiting for that quiet moment (default: `--idle`), before the build and again after it. A relay that is running but doesn't answer `/status` counts as busy. What remains is the instant between the last look and the restart.

`deploy` restarts only what changed between the last completed deploy and `origin/main`:

| Changed | Deploy does |
|---|---|
| `src/socket.ts` | build, restart the relay, check the plugin answers `ping` |
| `src/claude_mcp_plugin/**` | build, reopen the plugin in its Figma file (if only `code.js` changed, wait up to 15 s for every plugin that answered before the move to reload by itself and report a `startedAt` later than the file change; then no menu or screen is needed), check `ping` with a new `startedAt` |
| `src/talk_to_figma_mcp/**` | build, then publish it: open sessions change to it by themselves, each when it has no call in flight |
| anything else | fast-forward and build |
| `package.json`, `bun.lock` | also `bun install --frozen-lockfile` |

After every build it starts the MCP server and asks it for its tools, so a build that leaves new sessions without tools is not recorded as `live-*`. When everything worked, the last step publishes the MCP server to the open sessions, waits up to 20 s and prints which version each one runs; `figma-restart.mjs sessions` prints the same at any time. Run it again a few minutes after a deploy: it also says which sessions went back because the new version failed later, or ended, and why. A deploy that fails publishes nothing. It requires a `ping` only from the plugins that answered one right before the restart: with Figma closed there is nothing to check, and the tag says `ping: skipped`.

**Rollback.** If the build fails, the MCP server doesn't start, or a plugin that answered doesn't answer within 45 s, it puts the live checkout back on the last completed deploy, rebuilds, and restarts again **only what it had restarted**. What it does and when is in the decision table in [restarting.md](restarting.md): in short, it goes back in the same run, and only postpones (moves nothing, exits 1, the next `deploy` finishes the rollback first) when an agent's command is in flight on a plugin that answers and does not finish within 60 s (`--rollback-wait`). Its own `ping`s never count as work, and a change that is only the MCP server or the dependencies goes back at once. Then it records a `rollback-*` tag and exits 1.

**The commit stays on `main`**, so `deploy` refuses from then on, also for later merges, until a later commit says `Fixes-Rollback: rollback-YYYYMMDD-N`. Put that line in the body of the PR that fixes or reverts it: `pr-merge.mjs` copies it to the merge commit. If Franco merges by hand, it has to be in a commit message, on a line of its own, anywhere in the message.

If the cause was not the commit (Figma was being closed, the disk was full), `--retry rollback-YYYYMMDD-N` deploys it again. A retry that fails too leaves another `rollback-*` tag, and each one has to be closed: one PR can carry several `Fixes-Rollback` lines, and `--retry` can be repeated. When `deploy` refuses, it prints the lines and the options that are missing.

**An interrupted deploy** (the process was killed) stays written down as pending. The next `deploy` starts it over from the last completed one, and restarts again what the interrupted one had restarted, even if `main` reverted that change since. If it was in the middle of a rollback, it finishes the rollback.

**Screen.** When a deploy needs the Figma menu (a plugin file other than `code.js` changed, the deploy continues an interrupted one, or the last rollback left plugins unchecked) and a plugin is connected (or one is still unchecked), a locked or unreadable screen makes `deploy` refuse with exit 2 before moving anything; it looks again right before moving. With only `code.js` changed it goes on, and if a plugin does not reload by itself it rolls back and says so. The plugins that answer are written down before the move, and a rollback restores only the ones that changed.

**Plugins left unchecked.** `deploy`, `plugin` and `all` reopen them and remove from the list only the ones that answered. If a plugin's file was closed on purpose, the person running the script removes it with `--drop-unverified <channel>`; it is written in the output and in the tag.

**Exit codes.** 2: refused. Usually nothing was restarted; if the relay stopped being quiet after the build, plugins may have reloaded with the new code and been put back, and the output says so. 1: something failed, and the output says what. Usually it is a rollback with its `rollback-*` tag; without a tag, either it failed before touching anything (no network for `git fetch`) or the rollback itself didn't finish, and running `deploy` again finishes it.

## The record

Everything is in git: there is no log file to conflict over.

- **Merges**: the squash commit on `main` carries trailers:

  ```
  docs(gaps): add a row (#42)

  Author-Session: orca_session_id:…
  Reviewed-By-Session: orca_session_id:…
  Merged-By-Session: orca_session_id:…
  Protected-Paths: src/socket.ts, package.json
  Franco-OK: https://github.com/…#issuecomment-…
  Fixes-Rollback: rollback-20261216-1
  Checks: https://github.com/…/actions/runs/…
  ```

  `Protected-Paths`, `Franco-OK` and `Fixes-Rollback` are only there when they apply. A commit without `Merged-By-Session` was merged by hand; `ops-log.mjs` labels it `gaps-only` when its files are only `CAPABILITY-GAPS.md`. Title a hand-made merge `<title> (#N)`: the record takes the PR number from there, or from GitHub's `Merge pull request #N`.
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
  mcp_start: ok
  ping: ok | fail | skipped
  rollback: false
  ```

  A rollback tag also has `restarted`, `reason` and `rollback_ping`. A `restart-*` tag (relay/plugin/all without a deploy) has `what`, `sha`, `waited_s`, `agents_at_restart`, `forced` and `ping`. `--no-record` skips the tag, for tests against a second relay: without a `rollback-*` tag, nothing stops the next deploy from trying the same commit again.
- **Reading it**: `node scripts/ops-log.mjs --since 2026-12-16` prints merges and tags in order, plus totals (merges, how many were autonomous, deploys, restarts, rollbacks, forced restarts, ping failures). `--json` gives the same as data.

## Versions

`package.json` keeps upstream's version, so syncing with upstream doesn't conflict. The fork's versions are the `live-*` tags: what ran, when, and with which PRs. `CHANGELOG.md` keeps upstream's history.

## Review of the autonomous flow

Franco approved the flow on 2026-12-16 with a review at 3 days, 1 week, 2 weeks and 1 month after it starts. A single Orca automation reschedules itself after each run, writes `docs/reviews/<date>.md` from `ops-log.mjs` through a `docs(reviews)` PR, and removes itself after the last one.
