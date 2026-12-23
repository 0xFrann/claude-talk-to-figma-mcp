import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCRIPT = path.resolve(__dirname, "../../scripts/pr-merge.mjs");
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const uuid = (c: string) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
const AUTHOR = `orca_session_id:${uuid("1")}`;
const REVIEWER = `orca_session_id:${uuid("2")}`;

const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs");
const dir = process.env.FAKE_GH_DIR;
const data = JSON.parse(fs.readFileSync(dir + "/data.json", "utf8"));
const args = process.argv.slice(2);
if (args[0] === "pr" && args[1] === "view") process.stdout.write(JSON.stringify(data.pr));
else if (args[0] === "pr" && args[1] === "merge") fs.writeFileSync(dir + "/merged.json", JSON.stringify(args));
else if (args[0] === "api") {
  const route = args.find((a) => a.startsWith("repos/")).split("?")[0];
  if (route === "repos/fran/fork") process.exit(data.noParent ? 1 : 0);
  const key = ["comments", "reviews", "files", "check-runs"].find((k) => route.endsWith("/" + k)) || "compare";
  process.stdout.write(data[key].map((x) => JSON.stringify(x)).join("\\n"));
} else process.exit(1);
`;

let dir: string;
let clock: number;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-merge-"));
  fs.writeFileSync(path.join(dir, "gh"), FAKE_GH, { mode: 0o755 });
  clock = Date.parse("2026-12-16T12:00:00Z");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const at = () => new Date((clock += 60_000)).toISOString();
const note = (body: string, login = "Fran") => ({ login, at: at(), body, url: `https://x/c/${clock}` });
const ok = (session = REVIEWER, sha = HEAD, login?: string) =>
  note(`Review OK ${sha}\r\nRead the diff.\r\nReviewed-By-Session: ${session}`, login);
const notOk = (session = REVIEWER, sha = HEAD) => note(`Review NOT OK ${sha}\nBreaks x.\nReviewed-By-Session: ${session}`);
let id = 1;
const check = (name: string, conclusion: string | null = "success") => ({
  id: id++, name, conclusion, status: conclusion ? "completed" : "in_progress", started_at: at(), url: "https://x/run", app: "github-actions",
});
const green = () => [check("Build & Test (20.x)"), check("Build & Test (22.x)"), check("names")];

function merge(change: Record<string, any> = {}) {
  const { pr, ...rest } = change;
  const files = rest.files || [{ now: "COMMANDS.md", before: null }];
  const data = {
    pr: {
      number: 7, title: "docs(x): y", body: `Text.\n\nAuthor-Session: ${AUTHOR}`, baseRefName: "main", headRefOid: HEAD,
      isDraft: false, state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", changedFiles: files.length, url: "https://x/7", ...pr,
    },
    comments: [ok()], reviews: [], "check-runs": green(), compare: [{ behind: 0 }], ...rest, files,
  };
  fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify(data));
  const r = spawnSync(process.execPath, [SCRIPT, "7", "--repo", "fran/fork"], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, FAKE_GH_DIR: dir, ORCA_AGENT_SESSION_ID: uuid("1") },
  });
  const file = path.join(dir, "merged.json");
  return { code: r.status, err: r.stderr, merged: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) as string[] : null };
}

function refuses(change: Record<string, any>, why: RegExp) {
  const r = merge(change);
  expect(r.err).toMatch(why);
  expect(r.code).toBe(2);
  expect(r.merged).toBeNull();
}

describe("pr-merge", () => {
  it("squash-merges the reviewed head and records who wrote, reviewed and merged", () => {
    const r = merge({ pr: { body: `Text.\n\nFixes-Rollback: rollback-20261216-1\nAuthor-Session: ${AUTHOR}` } });
    expect(r.code).toBe(0);
    const body = r.merged![r.merged!.indexOf("--body") + 1];
    expect(r.merged).toEqual(expect.arrayContaining(["--squash", "--match-head-commit", HEAD, "docs(x): y (#7)"]));
    expect(body).toContain(`Author-Session: ${AUTHOR}\nReviewed-By-Session: ${REVIEWER}\nMerged-By-Session: ${AUTHOR}`);
    expect(body).toContain("Fixes-Rollback: rollback-20261216-1");
  });

  it.each([
    ["only names ran", () => [check("names")], /"Build & Test \(20\.x\)" did not run/],
    ["the tests were skipped", () => [check("Build & Test (20.x)", "skipped"), check("Build & Test (22.x)"), check("names")], /ended as skipped/],
    ["a required check is red", () => [check("Build & Test (20.x)", "failure"), check("Build & Test (22.x)"), check("names")], /ended as failure/],
    ["a required check is running", () => [check("Build & Test (20.x)", null), check("Build & Test (22.x)"), check("names")], /still running/],
    ["the last run of a check failed", () => [...green(), check("names", "failure")], /"names" ended as failure/],
    ["another app uses the name", () => [...green().slice(1), { ...check("Build & Test (20.x)"), app: "other" }], /did not run/],
  ])("refuses when %s", (_name, checks, why) => refuses({ "check-runs": checks() }, why));

  it("accepts a check that was cancelled and then passed", () => {
    const cancelled = check("names", "cancelled");
    expect(merge({ "check-runs": [...green(), cancelled, check("names")] }).code).toBe(0);
  });

  it("only counts reviews from the owner's account", () => {
    refuses({ comments: [ok(REVIEWER, HEAD, "stranger")] }, /no "Review OK/);
  });

  it("refuses a review of another commit or from the author", () => {
    refuses({ comments: [ok(REVIEWER, OLD)] }, /no "Review OK/);
    refuses({ comments: [ok(AUTHOR)] }, /author's own session/);
  });

  it("refuses sessions without the full id, so the author can't pass for another one", () => {
    refuses({ comments: [ok(uuid("1"))] }, /no "Review OK/);
    refuses({ pr: { body: `Author-Session: ${uuid("1")}` } }, /no "Author-Session/);
  });

  it("uses each session's last verdict", () => {
    refuses({ comments: [ok(), notOk()] }, /says NOT OK/);
    refuses({ comments: [ok()], reviews: [notOk(`orca_session_id:${uuid("3")}`)] }, /says NOT OK/);
    refuses({ comments: [ok(), note("NOT OK: this breaks x")] }, /without a session says NOT OK.*edit it to add its session, or delete it/);
    expect(merge({ comments: [notOk(REVIEWER, OLD), notOk(), ok()] }).code).toBe(0);
  });

  const okProtected = (session = REVIEWER, sha = HEAD) =>
    note(`Review OK ${sha}\nRead the diff and the protected files.\nProtected-Paths: checked\nReviewed-By-Session: ${session}`);

  it.each([
    "src/socket.ts", "src/claude_mcp_plugin/ui.html", "src/talk_to_figma_mcp/utils/websocket.ts",
    "src/talk_to_figma_mcp/utils/socket-autostart.ts", "src/talk_to_figma_mcp/session-keeper.ts", "src/talk_to_figma_mcp/utils/keeper-link.ts", "package.json", "scripts/check-plugin.mjs", ".github/workflows/test.yml",
  ])("merges a change to %s with another session's review that says Protected-Paths: checked, without Franco", (file) => {
    const files = [{ now: file, before: null }];
    refuses({ files }, /touches protected paths.*"Protected-Paths: checked"/);
    const r = merge({ files, comments: [okProtected()] });
    expect(r.code).toBe(0);
    const body = r.merged![r.merged!.indexOf("--body") + 1];
    expect(body).toContain(`Reviewed-By-Session: ${REVIEWER}\nMerged-By-Session: ${AUTHOR}`);
    expect(body).toContain(`Protected-Paths: ${file}`);
    expect(body).not.toContain("Franco-OK");
  });

  it("only takes Protected-Paths: checked from another session's OK on the head", () => {
    const files = [{ now: "src/socket.ts", before: null }];
    refuses({ files, comments: [okProtected(AUTHOR)] }, /author's own session/);
    refuses({ files, comments: [okProtected(AUTHOR), ok()] }, /"Protected-Paths: checked"/);
    refuses({ files, comments: [okProtected(REVIEWER, OLD), ok()] }, /"Protected-Paths: checked"/);
    refuses({ files, comments: [ok(), note(`Protected-Paths: checked\nReviewed-By-Session: ${REVIEWER}`)] }, /"Protected-Paths: checked"/);
    refuses({ files, comments: [okProtected(), notOk()] }, /says NOT OK/);
    refuses({ files, comments: [okProtected(), notOk(`orca_session_id:${uuid("3")}`)] }, /says NOT OK/);
  });

  it("records the reviewer that checked the protected paths when several sessions said OK", () => {
    const third = `orca_session_id:${uuid("3")}`;
    const r = merge({ files: [{ now: "scripts/pr-merge.mjs", before: null }], comments: [ok(), okProtected(third)] });
    expect(r.code).toBe(0);
    expect(r.merged!.join("\n")).toContain(`Reviewed-By-Session: ${third}`);
  });

  it("does not ask for Protected-Paths when no protected path changed", () => {
    const r = merge({ files: [{ now: "src/claude_mcp_plugin/code.js", before: null }] });
    expect(r.code).toBe(0);
    expect(r.merged!.join("\n")).not.toContain("Protected-Paths");
  });

  it("sees a protected file that was renamed, and refuses an incomplete file list", () => {
    refuses({ files: [{ now: "src/relay.ts", before: "src/socket.ts" }] }, /src\/socket\.ts/);
    refuses({ pr: { changedFiles: 3920 } }, /lists 1 of its 3920 files/);
  });

  it("refuses a branch behind main even when GitHub says CLEAN", () => {
    refuses({ compare: [{ behind: 13 }] }, /13 commit\(s\) behind main/);
  });

  it("still takes Franco's franco-ok on the head in place of Protected-Paths: checked, tied to one commit and the owner's account", () => {
    const files = [{ now: "src/socket.ts", before: null }];
    refuses({ files, comments: [ok(), note(`franco-ok ${OLD}`)] }, /"Protected-Paths: checked"/);
    refuses({ files, comments: [ok(), note(`franco-ok ${HEAD}`, "stranger")] }, /"Protected-Paths: checked"/);
    refuses({ files, pr: { labels: [{ name: "franco-ok" }] } }, /"Protected-Paths: checked"/);
    const r = merge({ files, comments: [ok(), note(`franco-ok ${HEAD}`)] });
    expect(r.code).toBe(0);
    expect(r.merged!.join("\n")).toMatch(/Franco-OK: https:\/\/x\/c\//);
  });

  it.each([
    ["in a code block", `If you agree, comment:\n\n\`\`\`\nfranco-ok ${HEAD}\n\`\`\``],
    ["alone in a code block", `\`\`\`\nfranco-ok ${HEAD}\n\`\`\``],
    ["in inline code", `\`franco-ok ${HEAD}\``],
    ["in a quote", `> franco-ok ${HEAD}`],
    ["after other text", `This needs:\nfranco-ok ${HEAD}`],
    ["before text on the same line", `franco-ok ${HEAD} not yet, it needs a test`],
    ["before text on the next line", `franco-ok ${HEAD}\nNot yet.`],
    ["with a short sha", `franco-ok ${HEAD.slice(0, 12)}`],
  ])("does not take a franco-ok %s as Franco's permission", (_name, body) => {
    refuses({ files: [{ now: "src/socket.ts", before: null }], comments: [ok(), note(body)] }, /"Protected-Paths: checked"/);
  });

  it("ignores spaces and line breaks around franco-ok", () => {
    expect(merge({ files: [{ now: "src/socket.ts", before: null }], comments: [ok(), note(`\r\n franco-ok ${HEAD} \r\n`)] }).code).toBe(0);
  });

  it("copies every Fixes-Rollback line, wherever it is in the body", () => {
    const body = `Fixes-Rollback: rollback-20261216-1\r\nFixes-Rollback: rollback-20261216-2\r\n\r\nText.\r\n` +
      `Fixes-Rollback: rollback-20261216-3, rollback-20261216-1\nFixes-Rollback: rollback-20261216-4 not yet\n\nAuthor-Session: ${AUTHOR}`;
    const r = merge({ pr: { body } });
    expect(r.code).toBe(0);
    expect(r.merged!.join("\n").match(/^Fixes-Rollback: .*$/gm)).toEqual([1, 2, 3].map((n) => `Fixes-Rollback: rollback-20261216-${n}`));
  });

  it("refuses when it can't tell the upstream repo", () => {
    refuses({ noParent: true }, /could not compare the PR with upstream/);
  });
});
