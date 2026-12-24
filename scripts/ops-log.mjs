#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import path from "node:path";

const USAGE = `ops-log: what was merged, deployed, restarted and rolled back, read from git (docs/ops.md).

  node scripts/ops-log.mjs [--since YYYY-MM-DD] [--ref origin/main] [--repo <dir>] [--json] [--no-fetch]`;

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
const REPO = path.resolve(opt("repo", process.cwd()));
const REF = opt("ref", "origin/main");
const SINCE_ARG = opt("since", null);
const SINCE = SINCE_ARG ? new Date(SINCE_ARG).toISOString() : null;
const iso = (t) => new Date(t).toISOString();
const US = "\x1f";
const RS = "\x1e";

const git = (...args) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

if (!flag("no-fetch")) {
  try {
    git("fetch", "-q", "origin", "--tags");
  } catch {
    console.error("git fetch failed; showing what is local.");
  }
}

// By the files of the commit against its first parent, never by its title. --no-renames lists both
// names, so a file renamed to the gaps file doesn't count.
function changesOnlyGaps(sha) {
  const files = git("show", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--name-only", "--format=", sha).split("\n").filter(Boolean);
  return files.length === 1 && files[0] === "CAPABILITY-GAPS.md";
}

const trailer = (key) => `%(trailers:key=${key},valueonly,separator=%x2C)`;
const mergeFormat = ["%H", "%cI", "%s", trailer("Author-Session"), trailer("Reviewed-By-Session"), trailer("Merged-By-Session"), trailer("Franco-OK"), trailer("Checks")].join(US) + RS;
const merges = git("log", "--first-parent", ...(SINCE ? [`--since=${SINCE}`] : []), `--format=${mergeFormat}`, REF)
  .split(RS).map((r) => r.trim()).filter(Boolean).map((r) => {
    const [sha, at, subject, author, reviewer, mergedBy, francoOk, checks] = r.split(US);
    const pr = subject.match(/\(#(\d+)\)\s*$/) || subject.match(/^Merge pull request #(\d+) /);
    return {
      kind: "merge",
      at: iso(at),
      sha: sha.slice(0, 12),
      pr: pr ? Number(pr[1]) : null,
      subject,
      author: author || null,
      reviewer: reviewer || null,
      merged_by: mergedBy || null,
      franco_ok: francoOk || null,
      checks: checks || null,
      autonomous: Boolean(mergedBy),
      gaps_only: !mergedBy && changesOnlyGaps(sha),
    };
  });

const parseYaml = (text) => Object.fromEntries(
  text.split("\n").map((l) => l.match(/^([a-z_]+):\s?(.*)$/)).filter(Boolean).map(([, k, v]) => [k, v])
);

const tagFormat = ["%(refname:short)", "%(taggerdate:iso-strict)", "%(objectname:short=12)", "%(*objectname:short=12)", "%(contents)"].join(US) + RS;
const tags = git("for-each-ref", "--sort=taggerdate", `--format=${tagFormat}`, "refs/tags/live-*", "refs/tags/restart-*", "refs/tags/rollback-*")
  .split(RS).map((r) => r.replace(/^\n/, "")).filter((r) => r.trim()).map((r) => {
    const [name, taggerAt, , target, contents] = r.split(US);
    const body = parseYaml(contents || "");
    return { kind: name.split("-")[0], tag: name, sha: target, ...body, at: iso(body.at || taggerAt) };
  })
  .filter((t) => !SINCE || t.at >= SINCE);

const events = [...merges, ...tags].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

if (flag("json")) {
  console.log(JSON.stringify(events, null, 2));
  process.exit(0);
}

const line = (e) => {
  const day = e.at.slice(0, 16).replace("T", " ");
  if (e.kind === "merge") {
    const who = e.autonomous
      ? `author ${e.author || "?"}, review ${e.reviewer || "?"}, merged by ${e.merged_by}${e.franco_ok ? `, franco-ok ${e.franco_ok}` : ""}`
      : e.gaps_only ? "gaps-only" : "merged by hand";
    return `${day}  merge     ${e.sha}  ${e.subject}  [${who}]`;
  }
  const details = ["what", "from", "to", "prs", "waited_s", "agents_at_restart", "forced", "mcp_start", "ping", "restarted", "reason", "rollback_ping", "who"]
    .filter((k) => e[k] !== undefined && e[k] !== "").map((k) => `${k}=${e[k]}`).join(" ");
  return `${day}  ${e.kind.padEnd(8)}  ${e.sha}  ${e.tag}  ${details}`;
};

const counts = {
  merges: merges.length,
  autonomous: merges.filter((m) => m.autonomous).length,
  deploys: tags.filter((t) => t.kind === "live").length,
  restarts: tags.filter((t) => t.kind === "restart").length,
  rollbacks: tags.filter((t) => t.kind === "rollback").length,
  forced: tags.filter((t) => t.forced === "true").length,
  pingFailures: tags.filter((t) => t.ping === "fail").length,
};
console.log(events.map(line).join("\n") || "No events.");
console.log(`\n${Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(", ")}`);
