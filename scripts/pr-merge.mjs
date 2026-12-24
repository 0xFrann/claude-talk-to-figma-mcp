#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import os from "node:os";

const USAGE = `pr-merge: squash-merge a PR of this fork once it meets the autonomous merge rules (docs/ops.md).

  node scripts/pr-merge.mjs <pr-number> [--dry-run] [--repo owner/name]

Merges only when:
  - the PR targets main, is not a draft, GitHub says it can merge cleanly and it has every commit of main;
  - the last run of "Build & Test (20.x)", "Build & Test (22.x)" and "names" on the head commit succeeded,
    and no other check is red or running;
  - the body has "Author-Session: orca_session_id:<uuid>";
  - the repo owner's account commented "Review OK <head sha>" with "Reviewed-By-Session: orca_session_id:<uuid>"
    from another session, and no session's last review of that head is "Review NOT OK <head sha>";
  - if it touches a protected path (relay, protocol, autolaunch, session keeper, CI, package.json, these
    scripts, docs/ops.md), the accepted "Review OK <head sha>" also has a line "Protected-Paths: checked";
  - it brings no upstream commits, unless the owner's account wrote a comment that says exactly
    "franco-ok <full head sha>" and nothing else (such a comment also stands in for "Protected-Paths: checked").

Exit codes: 0 merged (or would merge with --dry-run), 2 refused, 1 failed.`;

const PROTECTED = [
  /^src\/socket\.ts$/,
  /^src\/claude_mcp_plugin\/ui\.html$/,
  /^src\/talk_to_figma_mcp\/utils\/websocket\.ts$/,
  /^src\/talk_to_figma_mcp\/utils\/socket-autostart\.ts$/,
  /^src\/talk_to_figma_mcp\/utils\/plugin-autolaunch\.ts$/,
  /^src\/talk_to_figma_mcp\/utils\/keeper-link\.ts$/,
  /^src\/talk_to_figma_mcp\/session-keeper\.ts$/,
  /^src\/talk_to_figma_mcp\/relaunch-plugin\.ts$/,
  /^\.github\//,
  /^package\.json$/,
  /^scripts\/check-plugin\.mjs$/,
  /^scripts\/pr-merge\.mjs$/,
  /^scripts\/figma-restart\.mjs$/,
  /^docs\/ops\.md$/,
];
const REQUIRED_CHECKS = ["Build & Test (20.x)", "Build & Test (22.x)", "names"];
const GREEN = new Set(["success", "neutral", "skipped"]);
const SESSION = /^orca_session_id:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
if (flag("help")) {
  console.log(USAGE);
  process.exit(0);
}
const number = argv.find((a, i) => /^\d+$/.test(a) && argv[i - 1] !== "--repo");
if (!number) {
  console.error(USAGE);
  process.exit(1);
}
const DRY = flag("dry-run");
const WHO = process.env.ORCA_AGENT_SESSION_ID
  ? `orca_session_id:${process.env.ORCA_AGENT_SESSION_ID}`
  : process.env.CLAUDE_CODE_SESSION_ID
    ? `claude_session_id:${process.env.CLAUDE_CODE_SESSION_ID}`
    : `${os.userInfo().username}@${os.hostname()}`;

const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryRun = (cmd, args) => {
  try {
    return run(cmd, args);
  } catch {
    return null;
  }
};

function originRepo() {
  const url = tryRun("git", ["remote", "get-url", "origin"]) || "";
  const m = url.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/);
  return m ? m[1] : null;
}

const REPO = opt("repo", originRepo());
if (!REPO) {
  console.error("Could not tell the GitHub repo from the origin remote; pass --repo owner/name.");
  process.exit(1);
}

const OWNER = REPO.split("/")[0].toLowerCase();

const api = (route, jq) => {
  const out = run("gh", ["api", "--paginate", `repos/${REPO}/${route}`, "--jq", jq]);
  return out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
};

const sessionIn = (text, key) => {
  const m = (text || "").match(new RegExp(`^${key}:[ \\t]*(\\S+)[ \\t\\r]*$`, "mi"));
  const id = m ? m[1].toLowerCase() : null;
  return id && SESSION.test(id) ? id : null;
};

const fixedRollbacks = (text) =>
  [...(text || "").matchAll(/^Fixes-Rollback:[ \t]*(rollback-\d{8}-\d+(?:[ \t,]+rollback-\d{8}-\d+)*)[ \t\r]*$/gim)]
    .flatMap((m) => m[1].split(/[ \t,]+/));

function ownerNotes(number) {
  const comments = api(`issues/${number}/comments?per_page=100`, ".[] | {login: .user.login, at: .updated_at, body, url: .html_url}");
  const reviews = api(`pulls/${number}/reviews?per_page=100`, ".[] | {login: .user.login, at: .submitted_at, body, url: .html_url}");
  return [...comments, ...reviews]
    .filter((n) => (n.login || "").toLowerCase() === OWNER)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function verdictsOn(notes, head) {
  const last = new Map();
  for (const { body, url } of notes) {
    const isHead = (sha) => head.startsWith(sha.toLowerCase());
    const no = (body || "").match(/^(?:Review[ \t]+)?NOT OK\b[ \t]*([0-9a-f]{7,40})?/im);
    const yes = (body || "").match(/^Review OK[ \t]+([0-9a-f]{7,40})\b/im);
    const session = sessionIn(body, "Reviewed-By-Session");
    const protectedChecked = /^Protected-Paths:[ \t]*checked[ \t\r]*$/im.test(body || "");
    if (no) {
      if (!no[1] || isHead(no[1])) last.set(session || url, { ok: false, session, url });
    } else if (yes && isHead(yes[1]) && session) {
      last.set(session, { ok: true, session, url, protectedChecked });
    }
  }
  return [...last.values()];
}

function francoOkOn(notes, head) {
  const note = notes.find(({ body }) => (body || "").trim() === `franco-ok ${head}`);
  return note ? note.url : null;
}

function lastChecks(head) {
  const runs = api(
    `commits/${head}/check-runs?per_page=100`,
    ".check_runs[] | {id, name, status, conclusion, started_at, url: .html_url, app: .app.slug}"
  );
  const last = new Map();
  for (const r of runs) {
    const key = `${r.app}/${r.name}`;
    const seen = last.get(key);
    const newer = !seen || (Date.parse(r.started_at) - Date.parse(seen.started_at) || r.id - seen.id) > 0;
    if (newer) last.set(key, r);
  }
  return [...last.values()];
}

function upstreamCommits(pr) {
  const parent = tryRun("gh", ["api", `repos/${REPO}`, "--jq", ".parent.clone_url // empty"]);
  if (parent === null) return null;
  if (!parent) return [];
  const ref = `refs/pr-merge/${pr.number}`;
  if (tryRun("git", ["fetch", "-q", "origin", `+pull/${pr.number}/head:${ref}`]) === null) return null;
  if (tryRun("git", ["fetch", "-q", parent, "+HEAD:refs/pr-merge/upstream"]) === null) return null;
  if (tryRun("git", ["fetch", "-q", "origin", "main"]) === null) return null;
  const inPr = new Set((tryRun("git", ["rev-list", ref, "^origin/main"]) || "").split("\n").filter(Boolean));
  const fromUpstream = (tryRun("git", ["rev-list", "refs/pr-merge/upstream", "^origin/main"]) || "").split("\n").filter(Boolean);
  return fromUpstream.filter((c) => inPr.has(c));
}

function main() {
  const fields = [
    "number", "title", "body", "baseRefName", "headRefOid", "isDraft", "state",
    "mergeable", "mergeStateStatus", "changedFiles", "url",
  ];
  const pr = JSON.parse(run("gh", ["pr", "view", number, "-R", REPO, "--json", fields.join(",")]));
  const head = pr.headRefOid.toLowerCase();
  const short = head.slice(0, 12);
  const problems = [];
  const notes = ownerNotes(pr.number);
  const francoOk = francoOkOn(notes, head);

  if (pr.state !== "OPEN") problems.push(`the PR is ${pr.state.toLowerCase()}`);
  if (pr.baseRefName !== "main") problems.push(`it targets ${pr.baseRefName}, not main (merge or retarget its base first)`);
  if (pr.isDraft) problems.push("it is a draft");
  if (pr.mergeable !== "MERGEABLE") problems.push(`GitHub says mergeable=${pr.mergeable}`);
  if (!["CLEAN", "HAS_HOOKS", "UNSTABLE", "BEHIND"].includes(pr.mergeStateStatus)) problems.push(`merge state is ${pr.mergeStateStatus}`);
  const [{ behind }] = api(`compare/main...${head}`, "{behind: .behind_by}");
  if (behind !== 0) problems.push(`the branch is ${behind} commit(s) behind main: merge main into it and wait for the checks`);

  const checks = lastChecks(head);
  for (const name of REQUIRED_CHECKS) {
    const c = checks.find((r) => r.name === name && r.app === "github-actions");
    if (!c) problems.push(`the required check "${name}" did not run on ${short}`);
    else if (c.status === "completed" && c.conclusion !== "success") problems.push(`the required check "${name}" ended as ${c.conclusion}`);
  }
  const pending = checks.filter((c) => c.status !== "completed").map((c) => c.name);
  const red = checks.filter((c) => c.status === "completed" && !GREEN.has(c.conclusion) && !REQUIRED_CHECKS.includes(c.name)).map((c) => c.name);
  if (pending.length) problems.push(`checks still running: ${pending.join(", ")}`);
  if (red.length) problems.push(`checks not green: ${red.join(", ")}`);

  const author = sessionIn(pr.body, "Author-Session");
  if (!author) problems.push('the body has no "Author-Session: orca_session_id:<uuid>" line');
  const verdicts = verdictsOn(notes, head);
  const oks = verdicts.filter((v) => v.ok);
  const others = oks.filter((v) => v.session !== author);
  for (const v of verdicts.filter((x) => !x.ok)) {
    problems.push(v.session
      ? `${v.session} says NOT OK (${v.url}); that session has to review again`
      : `a review without a session says NOT OK (${v.url}); another review doesn't lift it: edit it to add its session, or delete it`);
  }
  if (!oks.length) problems.push(`no "Review OK ${short}" from ${OWNER}'s account with a "Reviewed-By-Session: orca_session_id:<uuid>" line for the current head`);
  else if (!others.length) problems.push("the only review of the current head comes from the author's own session");

  const files = api(`pulls/${pr.number}/files?per_page=100`, ".[] | {now: .filename, before: .previous_filename}");
  if (files.length !== pr.changedFiles) problems.push(`GitHub lists ${files.length} of its ${pr.changedFiles} files, so the protected paths can't be checked`);
  const touched = [...new Set(files.flatMap((f) => [f.now, f.before]).filter((p) => p && PROTECTED.some((re) => re.test(p))))];
  const accepted = (touched.length && !francoOk && others.find((v) => v.protectedChecked)) || others[0];
  const reviewer = accepted ? accepted.session : null;
  if (touched.length && others.length && !francoOk && !others.some((v) => v.protectedChecked)) {
    problems.push(`it touches protected paths (${touched.join(", ")}): the reviewer reads them and adds a line "Protected-Paths: checked" to its "Review OK ${short}" (edit the comment or post a new one)`);
  }

  const upstream = upstreamCommits(pr);
  if (upstream === null) problems.push("could not compare the PR with upstream (git fetch failed)");
  else if (upstream.length && !francoOk) problems.push(`it brings ${upstream.length} upstream commit(s); merges from upstream need Franco's approval and a comment with only "franco-ok ${head}" (who writes it: docs/ops.md)`);

  if (problems.length) {
    console.error(`Refused to merge #${pr.number} (${pr.url}):\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    return 2;
  }

  const checksUrl = checks.find((c) => c.name === REQUIRED_CHECKS[0])?.url;
  const fixes = [...new Set(fixedRollbacks(pr.body))];
  const trailers = [
    `Author-Session: ${author}`,
    `Reviewed-By-Session: ${reviewer}`,
    `Merged-By-Session: ${WHO}`,
    touched.length ? `Protected-Paths: ${touched.join(", ")}` : null,
    francoOk ? `Franco-OK: ${francoOk}` : null,
    ...fixes.map((tag) => `Fixes-Rollback: ${tag}`),
    checksUrl ? `Checks: ${checksUrl}` : null,
  ].filter(Boolean).join("\n");
  const subject = `${pr.title} (#${pr.number})`;

  if (DRY) {
    console.log(`Would squash-merge #${pr.number} at ${short} as:\n\n${subject}\n\n${trailers}`);
    return 0;
  }
  run("gh", [
    "pr", "merge", number, "-R", REPO, "--squash",
    "--match-head-commit", head,
    "--subject", subject,
    "--body", trailers,
  ]);
  console.log(`Merged #${pr.number}: ${subject}\nNext, to make it reach the agents: node scripts/figma-restart.mjs deploy (docs/ops.md).`);
  return 0;
}

try {
  process.exit(main());
} catch (e) {
  console.error(`pr-merge failed: ${(e.stderr || e.message || String(e)).toString().trim()}`);
  process.exit(1);
}
