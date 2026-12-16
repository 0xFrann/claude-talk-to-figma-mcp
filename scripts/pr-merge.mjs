#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import os from "node:os";

const USAGE = `pr-merge: squash-merge a PR of this fork once it meets the autonomous merge rules (docs/ops.md).

  node scripts/pr-merge.mjs <pr-number> [--dry-run] [--repo owner/name]

Merges only when:
  - the PR targets main, is not a draft and GitHub says it can merge cleanly;
  - every check on the head commit finished green;
  - the body has "Author-Session: <id>";
  - a comment or review says "Review OK <head sha>" with "Reviewed-By-Session: <id>" from another session;
  - it brings no upstream commits and touches no path that needs Franco, unless it has the label "franco-ok".

Exit codes: 0 merged (or would merge with --dry-run), 2 refused, 1 failed.`;

const NEEDS_FRANCO = [
  /^src\/socket\.ts$/,
  /^src\/talk_to_figma_mcp\/utils\/websocket\.ts$/,
  /^src\/talk_to_figma_mcp\/utils\/plugin-autolaunch\.ts$/,
  /^src\/talk_to_figma_mcp\/relaunch-plugin\.ts$/,
  /^\.github\//,
  /^scripts\/pr-merge\.mjs$/,
  /^scripts\/figma-restart\.mjs$/,
  /^docs\/ops\.md$/,
];
const GREEN = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FRANCO_LABEL = "franco-ok";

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

const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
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

const sessionIn = (text, key) => {
  const m = (text || "").match(new RegExp(`^${key}:\\s*(\\S+)\\s*$`, "mi"));
  return m ? m[1] : null;
};

function reviewFrom(pr) {
  const notes = [
    ...(pr.comments || []).map((c) => c.body),
    ...(pr.reviews || []).map((r) => r.body),
  ];
  const sha = pr.headRefOid.toLowerCase();
  const found = [];
  for (const body of notes) {
    const m = (body || "").match(/^Review OK\s+([0-9a-f]{7,40})\b/im);
    if (!m || !sha.startsWith(m[1].toLowerCase())) continue;
    const reviewer = sessionIn(body, "Reviewed-By-Session");
    if (reviewer) found.push(reviewer);
  }
  return found;
}

function checksOf(pr) {
  const rows = (pr.statusCheckRollup || []).map((c) => ({
    name: c.name || c.context,
    done: c.__typename === "StatusContext" ? c.state !== "PENDING" && c.state !== "EXPECTED" : c.status === "COMPLETED",
    ok: c.__typename === "StatusContext" ? c.state === "SUCCESS" : GREEN.has(c.conclusion),
    url: c.detailsUrl || c.targetUrl || null,
  }));
  return rows;
}

function upstreamCommits(pr) {
  const parent = tryRun("gh", ["api", `repos/${REPO}`, "--jq", ".parent.clone_url // empty"]);
  if (!parent) return [];
  const ref = `refs/pr-merge/${pr.number}`;
  if (tryRun("git", ["fetch", "-q", "origin", `+pull/${pr.number}/head:${ref}`]) === null) return null;
  if (tryRun("git", ["fetch", "-q", parent, "+HEAD:refs/pr-merge/upstream"]) === null) return null;
  tryRun("git", ["fetch", "-q", "origin", "main"]);
  const inPr = new Set((tryRun("git", ["rev-list", ref, "^origin/main"]) || "").split("\n").filter(Boolean));
  const fromUpstream = (tryRun("git", ["rev-list", "refs/pr-merge/upstream", "^origin/main"]) || "").split("\n").filter(Boolean);
  return fromUpstream.filter((c) => inPr.has(c));
}

function main() {
  const fields = [
    "number", "title", "body", "baseRefName", "headRefName", "headRefOid", "isDraft", "state",
    "mergeable", "mergeStateStatus", "labels", "files", "comments", "reviews", "statusCheckRollup", "url",
  ];
  const pr = JSON.parse(run("gh", ["pr", "view", number, "-R", REPO, "--json", fields.join(",")]));
  const problems = [];
  const francoOk = (pr.labels || []).some((l) => l.name === FRANCO_LABEL);

  if (pr.state !== "OPEN") problems.push(`the PR is ${pr.state.toLowerCase()}`);
  if (pr.baseRefName !== "main") problems.push(`it targets ${pr.baseRefName}, not main (merge or retarget its base first)`);
  if (pr.isDraft) problems.push("it is a draft");
  if (pr.mergeable !== "MERGEABLE") problems.push(`GitHub says mergeable=${pr.mergeable}`);
  if (pr.mergeStateStatus === "BEHIND") problems.push("the branch is behind main: rebase it and wait for the checks");
  else if (!["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(pr.mergeStateStatus)) problems.push(`merge state is ${pr.mergeStateStatus}`);

  const checks = checksOf(pr);
  if (!checks.length) problems.push("no checks ran on the head commit");
  const pending = checks.filter((c) => !c.done).map((c) => c.name);
  const red = checks.filter((c) => c.done && !c.ok).map((c) => c.name);
  if (pending.length) problems.push(`checks still running: ${pending.join(", ")}`);
  if (red.length) problems.push(`checks not green: ${red.join(", ")}`);

  const author = sessionIn(pr.body, "Author-Session");
  if (!author) problems.push('the body has no "Author-Session: <id>" line');
  const reviewers = reviewFrom(pr);
  const reviewer = reviewers.find((r) => r !== author);
  if (!reviewers.length) problems.push(`no "Review OK ${pr.headRefOid.slice(0, 12)}" with a Reviewed-By-Session line for the current head`);
  else if (!reviewer) problems.push("the only review of the current head comes from the author's own session");

  const touched = (pr.files || []).map((f) => f.path).filter((p) => NEEDS_FRANCO.some((re) => re.test(p)));
  if (touched.length && !francoOk) problems.push(`it touches paths that need Franco (${touched.join(", ")}); ask him for the "${FRANCO_LABEL}" label`);

  const upstream = upstreamCommits(pr);
  if (upstream === null) problems.push("could not compare the PR with upstream (git fetch failed)");
  else if (upstream.length && !francoOk) problems.push(`it brings ${upstream.length} upstream commit(s); merges from upstream need Franco ("${FRANCO_LABEL}")`);

  if (problems.length) {
    console.error(`Refused to merge #${pr.number} (${pr.url}):\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    return 2;
  }

  const checksUrl = checks.find((c) => c.url)?.url || "";
  const trailers = [
    `Author-Session: ${author}`,
    `Reviewed-By-Session: ${reviewer}`,
    `Merged-By-Session: ${WHO}`,
    francoOk ? `Approved-By: Franco (label ${FRANCO_LABEL})` : null,
    checksUrl ? `Checks: ${checksUrl}` : null,
  ].filter(Boolean).join("\n");
  const subject = `${pr.title} (#${pr.number})`;

  if (DRY) {
    console.log(`Would squash-merge #${pr.number} at ${pr.headRefOid.slice(0, 12)} as:\n\n${subject}\n\n${trailers}`);
    return 0;
  }
  run("gh", [
    "pr", "merge", number, "-R", REPO, "--squash",
    "--match-head-commit", pr.headRefOid,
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
