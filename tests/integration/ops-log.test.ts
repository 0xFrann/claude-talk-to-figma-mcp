import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SCRIPT = path.resolve(__dirname, "../../scripts/ops-log.mjs");

describe("ops-log: gaps-only merges", () => {
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  const write = (files: string[], text: string) => files.forEach((f) => writeFileSync(path.join(repo, f), `${f} ${text}\n`));
  const commit = (message: string, files: string[]) => {
    write(files, message);
    git("add", "-A");
    git("commit", "-qm", message);
  };
  const log = (...args: string[]) =>
    execFileSync("node", [SCRIPT, "--repo", repo, "--ref", "main", "--no-fetch", ...args], { encoding: "utf8" });

  beforeAll(() => {
    repo = mkdtempSync(path.join(tmpdir(), "ops-log-"));
    git("init", "-q", "-b", "main");
    commit("first", ["README.md"]);
    commit("add rows (#1)", ["CAPABILITY-GAPS.md"]);
    commit("docs(gaps): title only (#2)", ["CAPABILITY-GAPS.md", "README.md"]);
    commit("by the script (#3)\n\nMerged-By-Session: orca_session_id:x", ["CAPABILITY-GAPS.md"]);
    git("switch", "-qc", "side");
    commit("row on a branch", ["CAPABILITY-GAPS.md"]);
    git("switch", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "Merge pull request #4 from x/side", "side");
    git("mv", "README.md", "OTHER.md");
    git("commit", "-qm", "rename (#5)");
    git("rm", "-q", "CAPABILITY-GAPS.md");
    git("mv", "OTHER.md", "CAPABILITY-GAPS.md");
    git("commit", "-qm", "rename over the gaps file (#6)");
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("labels a hand merge by the files of its commit, not by its title", () => {
    const merges = JSON.parse(log("--json")) as { pr: number | null; gaps_only: boolean }[];
    const byPr = Object.fromEntries(merges.filter((m) => m.pr).map((m) => [m.pr, m.gaps_only]));
    expect(byPr).toEqual({ 1: true, 2: false, 3: false, 4: true, 5: false, 6: false });
  });

  it("prints gaps-only in place of merged by hand", () => {
    const out = log();
    expect(out).toContain("add rows (#1)  [gaps-only]");
    expect(out).toContain("docs(gaps): title only (#2)  [merged by hand]");
  });
});
