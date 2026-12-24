import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DeployFixture, sleep, until } from "../helpers/deploy-fixture";
import { bundle, fakeServer, McpSession } from "../helpers/mcp-session";

jest.setTimeout(90_000);

let f: DeployFixture;
beforeEach(async () => {
  f = new DeployFixture();
  await f.setup();
});
afterEach(() => f.teardown());

const broken = (message: string) => f.commit(message, { "src/broken": "x" });

describe("figma-restart deploy", () => {
  it("restarts a changed relay, checks the plugin and tags live-*", async () => {
    f.markDeployed();
    const pid = await f.startRelay();
    await f.plugin();
    const to = f.relayChange();
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.out).toContain("answers ping");
    expect(r.code).toBe(0);
    expect(f.relayPid()).not.toBe(pid);
    expect(f.deployState()).toMatchObject({ deployed: to, pending: null });
    expect(f.tagText(f.tags("live")[0])).toMatch(/prs: \[1\][\s\S]*mcp_start: ok[\s\S]*ping: ok/);
  });

  it("reopens the plugin when only the plugin changed", async () => {
    f.markDeployed();
    const pid = await f.startRelay();
    await f.plugin();
    f.commit("fix(plugin): change (#2)", { "src/claude_mcp_plugin/code.js": "2;\n" });
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(0);
    expect(f.relaunched()).toEqual(["testchan"]);
    expect(f.relayPid()).toBe(pid);
  });

  it("does not cut a command that arrives during the build", async () => {
    f.markDeployed();
    const pid = await f.startRelay();
    const plugin = await f.plugin();
    const agent = await f.agent();
    f.relayChange();
    f.hold();
    const run = f.run("deploy", "--idle", "1", "--wait", "30");
    await until("the build", () => f.builds() === 1);
    const id = agent.send("get_selection");
    await until("the command to reach the plugin", () => plugin.held.length === 1);
    f.release();
    await sleep(3000);
    expect(f.relayPid()).toBe(pid);
    plugin.held[0]();
    await until("the answer", () => agent.results[id]);
    expect(agent.closeCode).toBeNull();
    const r = await run.done;
    expect(r.code).toBe(0);
    expect(f.relayPid()).not.toBe(pid);
  });

  it("puts the old build back when the relay never goes quiet after the build", async () => {
    f.markDeployed();
    const from = f.head();
    const pid = await f.startRelay();
    const plugin = await f.plugin();
    const agent = await f.agent();
    f.relayChange();
    f.hold();
    const run = f.run("deploy", "--idle", "1", "--wait", "2");
    await until("the build", () => f.builds() === 1);
    agent.send("get_selection");
    await until("the command to reach the plugin", () => plugin.held.length === 1);
    f.release();
    const r = await run.done;
    expect(r.code).toBe(2);
    expect(r.out).toContain("commands are in flight");
    expect(f.head()).toBe(from);
    expect(f.relayPid()).toBe(pid);
    expect(agent.closeCode).toBeNull();
    expect(f.deployState()).toMatchObject({ deployed: from, pending: null });
    expect([...f.tags("live"), ...f.tags("rollback")]).toEqual([]);
  });

  it("keeps a good deploy when no plugin was open, even if files.json remembers one", async () => {
    f.markDeployed();
    f.rememberChannel();
    await f.startRelay();
    const to = f.relayChange();
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(0);
    expect(f.head()).toBe(to);
    expect(f.tags("rollback")).toEqual([]);
    expect(f.tagText(f.tags("live")[0])).toContain("ping: skipped");
  });

  it("rolls back when a plugin that answered before does not come back", async () => {
    f.markDeployed();
    const from = f.head();
    const pid = await f.startRelay();
    const plugin = await f.plugin();
    plugin.comesBack = false;
    f.relayChange();
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(1);
    expect(f.head()).toBe(from);
    expect(f.relayPid()).not.toBe(pid);
    expect(f.tagText(f.tags("rollback")[0])).toMatch(/ping: fail[\s\S]*restarted: \[relay\]/);
  });

  it("does not touch the relay when the build fails", async () => {
    f.markDeployed();
    const from = f.head();
    const pid = await f.startRelay();
    const agent = await f.agent();
    f.relayChange();
    broken("feat(mcp): broken (#3)");
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(1);
    expect(f.head()).toBe(from);
    expect(f.relayPid()).toBe(pid);
    expect(agent.closeCode).toBeNull();
    expect(f.tagText(f.tags("rollback")[0])).toContain("restarted: []");
  });

  it("does not try a rolled back commit again until a later commit fixes it", async () => {
    f.markDeployed();
    broken("feat(mcp): broken (#3)");
    expect((await f.run("deploy").done).code).toBe(1);
    const [tag] = f.tags("rollback");
    const builds = f.builds();

    f.commit("docs(x): unrelated (#4)", { "README.md": "x" });
    const refused = await f.run("deploy").done;
    expect(refused.code).toBe(2);
    expect(refused.out).toContain(tag);
    expect(f.builds()).toBe(builds);

    const to = f.commit(`fix(mcp): repair (#5)\n\nFixes-Rollback: ${tag}`, { "src/broken": null });
    expect((await f.run("deploy").done).code).toBe(0);
    expect(f.deployState().deployed).toBe(to);
  });

  it("retries a rolled back commit only with --retry", async () => {
    f.markDeployed();
    broken("feat(mcp): broken (#3)");
    await f.run("deploy").done;
    const [tag] = f.tags("rollback");
    const r = await f.run("deploy", "--retry", tag).done;
    expect(r.code).toBe(1);
    expect(f.tags("rollback")).toHaveLength(2);
  });

  it("lets one fix close every rollback after the retries fail too", async () => {
    f.markDeployed();
    broken("feat(mcp): broken (#3)");
    const retry = () => f.tags("rollback").flatMap((tag) => ["--retry", tag]);
    expect((await f.run("deploy").done).code).toBe(1);
    expect((await f.run("deploy", ...retry()).done).code).toBe(1);
    expect((await f.run("deploy", ...retry()).done).code).toBe(1);
    const tags = f.tags("rollback");
    expect(tags).toHaveLength(3);

    const builds = f.builds();
    const refused = await f.run("deploy", "--retry", tags[0]).done;
    expect(refused.code).toBe(2);
    expect(refused.out).toContain(`Fixes-Rollback: ${tags[1]}\nFixes-Rollback: ${tags[2]}`);
    expect(refused.out).toContain(`--retry ${tags[1]} --retry ${tags[2]}`);
    expect(f.builds()).toBe(builds);

    const lines = tags.map((tag) => `Fixes-Rollback: ${tag}`).join("\n");
    const to = f.commit(`fix(mcp): repair (#5)\n\n${lines}\n\nText after the lines.`, { "src/broken": null });
    expect((await f.run("deploy").done).code).toBe(0);
    expect(f.deployState().deployed).toBe(to);
  });

  it("restarts what an interrupted deploy had restarted, even if main reverted it since", async () => {
    f.markDeployed();
    const from = f.head();
    const before = f.git(f.live, "show", "HEAD:src/socket.ts");
    const pid = await f.startRelay();
    const plugin = await f.plugin();
    plugin.comesBack = false;
    f.relayChange();
    const cut = f.run("deploy", "--idle", "1");
    const changed = await until("the new relay", () => {
      const now = f.relayPid();
      return now !== pid && now;
    });
    await f.kill(cut);
    expect(f.relayPid()).toBe(changed);
    expect(f.deployState().pending).toMatchObject({ step: "deploy", restarted: { relay: true } });

    const to = f.commit("fix(relay): revert (#2)", { "src/socket.ts": `${before}\n` });
    f.git(f.live, "fetch", "-q", "origin");
    expect(f.git(f.live, "diff", "--name-only", from, to)).toBe("");
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(0);
    expect(f.relayPid()).not.toBe(changed);
    expect(f.tagText(f.tags("live")[0])).toContain("what: relay");
  });

  it("finishes a deploy that was interrupted during the build", async () => {
    f.markDeployed();
    const pid = await f.startRelay();
    const to = f.relayChange();
    f.hold();
    const cut = f.run("deploy", "--idle", "1");
    await until("the build", () => f.builds() === 1);
    await f.kill(cut);
    f.release();
    expect(f.head()).toBe(to);

    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.out).toContain("was interrupted");
    expect(r.code).toBe(0);
    expect(f.builds()).toBe(2);
    expect(f.relayPid()).not.toBe(pid);
    expect(f.tags("live")).toHaveLength(1);
    expect((await f.run("deploy").done).out).toContain("Nothing to deploy");
  });

  it("finishes a rollback that was interrupted", async () => {
    f.markDeployed();
    const from = f.head();
    broken("feat(mcp): broken (#3)");
    f.holdAfterFailure();
    const cut = f.run("deploy");
    await until("the rollback's build", () => f.builds() === 2);
    expect(f.deployState().pending.step).toBe("rollback");
    await f.kill(cut);
    f.release();
    const r = await f.run("deploy").done;
    expect(r.out).toContain("finishing it");
    expect(r.code).toBe(1);
    expect(f.head()).toBe(from);
    expect(f.tags("rollback")).toHaveLength(1);
    expect(f.deployState()).toMatchObject({ deployed: from, pending: null });
  });

  it("deploys what a hand-made git pull moved without building", async () => {
    f.markDeployed();
    const to = f.commit("fix(mcp): change (#6)", { "src/talk_to_figma_mcp/extra.js": "1;\n" });
    f.git(f.live, "pull", "-q", "--ff-only");
    expect(f.head()).toBe(to);
    const r = await f.run("deploy").done;
    expect(r.code).toBe(0);
    expect(f.builds()).toBe(1);
    expect(f.tags("live")).toHaveLength(1);
  });

  it("rolls back an MCP server that does not start", async () => {
    f.markDeployed();
    const from = f.head();
    f.commit("feat(mcp): throws (#7)", { "src/talk_to_figma_mcp/server.js": 'throw new Error("missing import");\n' });
    const r = await f.run("deploy").done;
    expect(r.code).toBe(1);
    expect(f.head()).toBe(from);
    expect(f.tags("live")).toEqual([]);
    expect(f.tagText(f.tags("rollback")[0])).toMatch(/does not start.*missing import/);
  });

  it("treats a relay that does not answer /status as busy", async () => {
    f.markDeployed();
    const from = f.head();
    const sockets: net.Socket[] = [];
    const hung = net.createServer((s) => { sockets.push(s); s.on("error", () => {}); });
    await new Promise<void>((r) => hung.listen(f.port, "127.0.0.1", r));
    try {
      f.relayChange();
      const r = await f.run("deploy", "--idle", "1", "--wait", "4").done;
      expect(r.code).toBe(2);
      expect(r.out).toContain("does not answer /status");
      expect(f.head()).toBe(from);
      expect(f.builds()).toBe(0);
    } finally {
      sockets.forEach((s) => s.destroy());
      await new Promise((r) => hung.close(r));
    }
  });

  it("refuses without a completed deploy, and `all` makes the first one", async () => {
    await f.startRelay();
    await f.plugin();
    const refused = await f.run("deploy", "--idle", "1").done;
    expect(refused.code).toBe(2);
    expect(refused.out).toContain("figma-restart.mjs all");
    const all = await f.run("all", "--idle", "1").done;
    expect(all.code).toBe(0);
    expect(f.tags("restart")).toHaveLength(1);
    expect(f.deployState().deployed).toBe(f.head());
    expect((await f.run("deploy", "--idle", "1").done).out).toContain("Nothing to deploy");
  });
});

describe("figma-restart relay", () => {
  it("does not cut a command that arrives during the build", async () => {
    const pid = await f.startRelay();
    const plugin = await f.plugin();
    const agent = await f.agent();
    f.hold();
    const run = f.run("relay", "--idle", "1", "--wait", "2");
    await until("the build", () => f.builds() === 1);
    agent.send("get_selection");
    await until("the command to reach the plugin", () => plugin.held.length === 1);
    f.release();
    const r = await run.done;
    expect(r.code).toBe(2);
    expect(f.relayPid()).toBe(pid);
    expect(agent.closeCode).toBeNull();
  });
});

describe("figma-restart: a relay that outlives the session that started it", () => {
  it("start: starts a relay without the session's variables, and leaves a running one alone", async () => {
    const r = await f.run("start").done;
    expect(r.code).toBe(0);
    expect(f.relayInherited("FIGMA_SOCKET_PORT")).toBe(true);
    expect(f.relayInherited("ORCA_PROVIDER_TREE")).toBe(false);
    const pid = f.relayPid();
    const again = await f.run("start").done;
    expect(again.out).toContain("nothing to start");
    expect(f.relayPid()).toBe(pid);
  });

  it("install-service: launchd takes the relay over, brings it back when it is killed, and deploy goes through it", async () => {
    f.markDeployed();
    const pid = await f.startRelay();
    await f.plugin();
    const r = await f.run("install-service", "--idle", "1").done;
    expect(r.out).toContain("answers ping");
    expect(r.code).toBe(0);
    expect(fs.readFileSync(f.servicePlist(), "utf8")).toMatch(/<key>KeepAlive<\/key><true\/>/);
    expect(fs.readFileSync(f.servicePlist(), "utf8")).not.toContain("ORCA_");
    const first = f.relayPid();
    expect(first).not.toBe(pid);

    process.kill(first!, "SIGKILL");
    const second = await until("the relay to come back", () => { const p = f.relayPid(); return p !== first && p; });

    const to = f.relayChange();
    const d = await f.run("deploy", "--idle", "1").done;
    expect(d.out).toContain("launchd dev.claude-talk-to-figma.relay");
    expect(d.code).toBe(0);
    expect(f.deployState()).toMatchObject({ deployed: to });
    expect(f.relayPid()).not.toBe(second);
    expect((await f.run("status").done).out).toContain("keeps this relay running");

    const u = await f.run("uninstall-service", "--idle", "1").done;
    expect(u.code).toBe(0);
    expect(fs.existsSync(f.servicePlist())).toBe(false);
    expect((await f.run("status").done).out).toContain("not installed");
    expect(f.relayInherited("ORCA_PROVIDER_TREE")).toBe(false);
  });

  it.each(["launchctl hangs", "its bun is gone"])("start: does not hang with the lock when launchd cannot run the job (%s), and says how to repair it", async (why) => {
    expect((await f.run("install-service", "--idle", "1").done).code).toBe(0);
    f.pauseService();
    process.kill(f.relayPid()!, "SIGKILL");
    await until("the relay to stop", () => !f.relayPid());
    if (why === "launchctl hangs") {
      f.launchctlHangs();
      f.env.FIGMA_RESTART_LAUNCHCTL_TIMEOUT_MS = "1000";
    } else {
      const plist = fs.readFileSync(f.servicePlist(), "utf8");
      fs.writeFileSync(f.servicePlist(), plist.replace(/(<string>relay<\/string>\s*<string>).*(<\/string>)/, "$1/gone/bun$2"));
    }
    const r = await f.run("start").done;
    expect(r.code).toBe(0);
    expect(r.out).toContain(why === "launchctl hangs" ? "launchctl kickstart did not finish in 1 s" : "/gone/bun, is gone");
    expect(r.out).toContain("install-service --repo");
    expect(f.relayPid()).not.toBeNull();
    expect(fs.existsSync(path.join(f.env.HOME!, ".claude-talk-to-figma/restart.lock"))).toBe(false);
  });

  it("the file launchd writes stays under its limit while the relay cannot start", async () => {
    expect((await f.run("install-service", "--idle", "1").done).code).toBe(0);
    const file = path.join(f.dir, "claude-talk-to-figma-socket.log");
    fs.appendFileSync(file, "failed try\n".repeat(100_000));
    const pid = f.relayPid();
    process.kill(pid!, "SIGKILL");
    await until("the relay to come back", () => { const p = f.relayPid(); return p !== pid && p; });
    expect(fs.readFileSync(`${file}.1`, "utf8")).toContain("failed try");
    process.kill(f.relayPid()!, "SIGKILL");
    await until("a new file", () => fs.existsSync(file) && fs.statSync(file).size > 0);
    expect(fs.statSync(file).size).toBeLessThan(10_000);
  });

  it("install-service: puts a detached relay back when launchd refuses the job", async () => {
    await f.startRelay();
    f.launchctlFails();
    const r = await f.run("install-service", "--idle", "1").done;
    expect(r.code).toBe(1);
    expect(r.out).toContain("Bootstrap failed");
    expect(fs.existsSync(f.servicePlist())).toBe(false);
    expect(f.relayPid()).not.toBeNull();
  });

  it.each([true, false])("the MCP server's autostart starts it without the session's variables (service installed: %s)", async (service) => {
    if (service) {
      expect((await f.run("install-service", "--idle", "1").done).code).toBe(0);
      const old = f.relayPid();
      f.pauseService();
      process.kill(old!, "SIGKILL");
      await until("the relay to stop", () => !f.relayPid());
    }
    await f.autostart();
    expect(f.relayPid()).not.toBeNull();
    expect(f.relayInherited("ORCA_PROVIDER_TREE")).toBe(false);
    expect(f.launchctlCalls().some((call) => call.startsWith("kickstart"))).toBe(service);
    if (service) expect((await f.run("status").done).out).toContain("keeps this relay running");
  });

  it("does not move a relay that launchd keeps for another checkout", async () => {
    fs.mkdirSync(path.dirname(f.servicePlist()), { recursive: true });
    fs.writeFileSync(f.servicePlist(), "<string>/elsewhere/dist/socket.js</string>");
    const r = await f.run("start").done;
    expect(r.code).toBe(2);
    expect(r.out).toContain("another checkout");
  });
});

describe("figma-restart plugin", () => {
  const reopenedPlugin = async (stale: boolean) => {
    f.markDeployed();
    await f.startRelay();
    const plugin = await f.plugin();
    plugin.frozenStartedAt = "";
    const run = f.run("plugin", "--idle", "1", "--no-build");
    await until("the reopen", () => f.relaunched().length === 1).catch((e) => { throw new Error(`${e.message}\n${run.output()}`); });
    plugin.frozenStartedAt = stale ? new Date(Date.now() - 60_000).toISOString() : undefined;
    return run.done;
  };

  it("does not accept an answer from the copy that was open before the reopen", async () => {
    const r = await reopenedPlugin(true);
    expect(r.code).toBe(1);
    expect(r.out).toContain("only the copy from before the reopen answered");
  });

  it("says the old copy answered, and does not count a plugin that never left the old code as a failed rollback", async () => {
    f.markDeployed();
    const from = f.head();
    await f.startRelay();
    const plugin = await f.plugin();
    plugin.frozenStartedAt = new Date(Date.now() - 60_000).toISOString();
    f.commit("fix(plugin): change (#2)", { "src/claude_mcp_plugin/code.js": "2;\n" });
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(1);
    expect(r.out).toContain("only the copy from before the reopen answered");
    expect(f.head()).toBe(from);
    expect(f.tagText(f.tags("rollback")[0])).toMatch(/restarted: \[\][\s\S]*rollback_ping: skipped/);
  });

  it("accepts a plugin that started after the reopen when there was no startedAt before", async () => {
    const r = await reopenedPlugin(false);
    expect(r.code).toBe(0);
    expect(r.out).toContain("answers ping");
  });
});

describe("figma-restart plugin reload by itself", () => {
  const start = async (autoReload: boolean | number[], locked = false) => {
    f.markDeployed();
    const pid = await f.startRelay();
    const plugin = await f.plugin();
    plugin.autoReload = autoReload;
    f.env.FIGMA_RESTART_SCREEN_LOCKED = locked ? "1" : "0";
    return { plugin, pid };
  };
  const codeChange = (message = "fix(plugin): change (#2)") => f.commit(message, { "src/claude_mcp_plugin/code.js": "2;\n" });
  const uiChange = () => f.commit("fix(plugin): ui (#3)", { "src/claude_mcp_plugin/code.js": "3;\n", "src/claude_mcp_plugin/ui.html": "<html></html>\n" });

  it("does not use the menu when the plugin reloaded after the files changed", async () => {
    await start(true);
    const to = codeChange();
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(0);
    expect(r.out).toContain("reloaded by itself");
    expect(f.relaunched()).toEqual([]);
    expect(f.deployState().deployed).toBe(to);
  });

  it("goes on with a locked screen when only code.js changed and the plugin reloads", async () => {
    await start(true, true);
    codeChange();
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(0);
    expect(f.relaunched()).toEqual([]);
  });

  it("uses the menu when the plugin did not reload by itself", async () => {
    await start(false);
    codeChange();
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(0);
    expect(f.relaunched()).toEqual(["testchan"]);
  });

  it("rolls back and says why when the screen is locked and the plugin does not reload", async () => {
    await start(false, true);
    const from = f.head();
    codeChange();
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(1);
    expect(r.out).toContain("the screen is locked");
    expect(f.head()).toBe(from);
    expect(f.relaunched()).toEqual([]);
    expect(f.tagText(f.tags("rollback")[0])).toMatch(/screen is locked[\s\S]*rollback_ping: skipped/);
  });

  it("keeps using the menu when ui.html changes, even if the plugin reloads", async () => {
    await start(true);
    uiChange();
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(0);
    expect(f.relaunched()).toEqual(["testchan"]);
    expect(r.out).not.toContain("reloaded by itself");
  });

  it("refuses before moving anything when the menu is needed and the screen is locked", async () => {
    await start(true, true);
    const from = f.head();
    uiChange();
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(2);
    expect(r.out).toContain("screen is locked");
    expect(f.head()).toBe(from);
    expect(f.relaunched()).toEqual([]);
    expect(f.tags("rollback")).toEqual([]);
  });

  it("keeps the menu for plugin and all, and refuses them with a locked screen", async () => {
    const { plugin } = await start(true);
    expect(plugin).toBeDefined();
    const ok = await f.run("plugin", "--idle", "1", "--no-build").done;
    expect(ok.code).toBe(0);
    expect(f.relaunched()).toEqual(["testchan"]);
    f.env.FIGMA_RESTART_SCREEN_LOCKED = "1";
    const refused = await f.run("plugin", "--idle", "1", "--no-build").done;
    expect(refused.code).toBe(2);
    expect(f.relaunched()).toEqual(["testchan"]);
  });
});

describe("figma-restart review of the reload by itself", () => {
  const ui = () => f.commit("fix(plugin): ui (#3)", { "src/claude_mcp_plugin/code.js": "3;\n", "src/claude_mcp_plugin/ui.html": "<html></html>\n" });
  const code = () => f.commit("fix(plugin): change (#2)", { "src/claude_mcp_plugin/code.js": "2;\n" });
  const screen = (value: string) => { f.env.FIGMA_RESTART_SCREEN_LOCKED = value; };

  it("the fake plugin reloads once when git writes code.js in two steps", async () => {
    await f.startRelay();
    const plugin = await f.plugin();
    plugin.autoReload = true;
    plugin.dieAt = [1];
    const file = path.join(f.live, "src/claude_mcp_plugin/code.js");
    for (const step of ["", "2;\n"]) {
      fs.writeFileSync(file, step);
      await sleep(200);
    }
    expect(plugin.codeChanges).toBe(1);
    expect(plugin.comesBack).toBe(false);
  });

  it("does not pass a deploy whose new plugin code dies when it reloads", async () => {
    f.markDeployed();
    const from = f.head();
    await f.startRelay();
    const plugin = await f.plugin();
    plugin.autoReload = true;
    plugin.dieAt = [1];
    screen("1");
    code();
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(1);
    expect(f.head()).toBe(from);
    expect(f.relaunched()).toEqual([]);
    expect(f.tags("live")).toEqual([]);
    expect(f.tagText(f.tags("rollback")[0])).toMatch(/restarted: \[plugin testchan\][\s\S]*rollback_ping: ok/);
  });

  it("requires every plugin that answered before, and rolls back when one is missing", async () => {
    f.markDeployed();
    await f.startRelay();
    const one = await f.plugin("chan-one");
    const two = await f.plugin("chan-two");
    one.autoReload = true;
    two.autoReload = true;
    two.dieAt = [1];
    code();
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(1);
    expect(r.out).toContain("chan-two");
    expect(f.tags("live")).toEqual([]);
    expect(f.tagText(f.tags("rollback")[0])).toMatch(/plugin chan-one/);
  });

  it("reloads two plugins at once without cutting each other's ping", async () => {
    f.markDeployed();
    await f.startRelay();
    const one = await f.plugin("chan-one");
    const two = await f.plugin("chan-two");
    one.autoReload = true;
    two.autoReload = true;
    code();
    const r = await f.run("deploy", "--idle", "1", "--reload-wait", "2").done;
    expect(r.code).toBe(0);
    expect(f.relaunched()).toEqual([]);
  });

  it("records the plugin that reloaded when the build breaks", async () => {
    f.markDeployed();
    const from = f.head();
    await f.startRelay();
    const plugin = await f.plugin();
    plugin.autoReload = true;
    f.commit("fix(plugin): broken (#2)", { "src/claude_mcp_plugin/code.js": "2;\n", "src/broken": "x" });
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(1);
    expect(f.head()).toBe(from);
    expect(f.tagText(f.tags("rollback")[0])).toMatch(/restarted: \[plugin testchan\][\s\S]*rollback_ping: ok/);
  });

  it("says the plugin was reloaded and put back when the relay is not quiet after the build", async () => {
    f.markDeployed();
    const from = f.head();
    await f.startRelay();
    const plugin = await f.plugin();
    plugin.autoReload = true;
    const agent = await f.agent();
    code();
    f.hold();
    const run = f.run("deploy", "--idle", "1", "--wait", "2");
    await until("the build", () => f.builds() === 1);
    agent.send("get_selection");
    await until("the command to reach the plugin", () => plugin.held.length === 1);
    f.release();
    const done = run.done;
    await sleep(5000);
    plugin.held[0]();
    const r = await done;
    expect(r.code).toBe(2);
    expect(r.out).not.toContain("Nothing was restarted");
    expect(r.out).toContain("reloaded");
    expect(f.head()).toBe(from);
  });

  it("does not call a plugin that never left the old code a failed rollback", async () => {
    f.markDeployed();
    await f.startRelay();
    await f.plugin();
    screen("1");
    code();
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(1);
    const tag = f.tagText(f.tags("rollback")[0]);
    expect(tag).toContain("rollback_ping: skipped");
    expect(tag).not.toContain("rollback_ping: fail");
  });

  it("refuses with an unknown screen when the menu is needed, saying why", async () => {
    f.markDeployed();
    const from = f.head();
    await f.startRelay();
    await f.plugin();
    screen("unknown");
    ui();
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(2);
    expect(r.out).toContain("could not read");
    expect(f.head()).toBe(from);
    const refused = await f.run("plugin", "--idle", "1", "--no-build").done;
    expect(refused.code).toBe(2);
    expect(refused.out).toContain("could not read");
  });

  it("looks at the screen again right before moving the code", async () => {
    f.markDeployed();
    const from = f.head();
    await f.startRelay();
    const plugin = await f.plugin();
    const agent = await f.agent();
    const file = path.join(f.dir, "screen");
    fs.writeFileSync(file, "0");
    screen(`file:${file}`);
    ui();
    const id = agent.send("get_selection");
    await until("the command to reach the plugin", () => plugin.held.length === 1);
    const run = f.run("deploy", "--idle", "1", "--wait", "30");
    await sleep(1500);
    fs.writeFileSync(file, "1");
    plugin.held[0]();
    await until("the answer", () => agent.results[id]);
    const r = await run.done;
    expect(r.code).toBe(2);
    expect(r.out).toContain("screen is locked");
    expect(f.head()).toBe(from);
    expect(f.builds()).toBe(0);
  });

  it("does not roll back a healthy deploy when the files were moved by hand", async () => {
    f.markDeployed();
    await f.startRelay();
    const plugin = await f.plugin();
    plugin.autoReload = true;
    const to = code();
    f.git(f.live, "pull", "-q", "--ff-only");
    await until("the plugin to reload", () => Date.parse((plugin as any).startedAt) > Date.now() - 5000 && (plugin as any).codeChanges === 1);
    screen("1");
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(0);
    expect(f.relaunched()).toEqual([]);
    expect(f.deployState().deployed).toBe(to);
  });

  it("remembers plugins it could not check after a failed rollback and forces the menu next time", async () => {
    f.markDeployed();
    const plugin = await (async () => { await f.startRelay(); return f.plugin(); })();
    plugin.autoReload = true;
    plugin.dieAt = [1, 2];
    code();
    const r = await f.run("deploy", "--idle", "1").done;
    expect(r.code).toBe(1);
    expect(f.tagText(f.tags("rollback")[0])).toContain("rollback_ping: fail");
    expect(f.deployState().unverified).toEqual(["testchan"]);
    plugin.revive();
    await until("the plugin", () => plugin.joined);
    screen("1");
    f.commit("fix(plugin): again (#4)", { "src/claude_mcp_plugin/code.js": "4;\n" });
    const again = await f.run("deploy", "--idle", "1", "--retry", f.tags("rollback")[0]).done;
    expect(again.code).toBe(2);
    expect(again.out).toContain("screen is locked");
  });

  it("does not move the files back while a command is still running", async () => {
    f.markDeployed();
    const from = f.head();
    await f.startRelay();
    const plugin = await f.plugin();
    plugin.autoReload = true;
    const agent = await f.agent();
    f.commit("fix(plugin): change (#2)", { "src/claude_mcp_plugin/code.js": "2;\n", "src/broken": "x" });
    f.hold();
    const run = f.run("deploy", "--idle", "1", "--rollback-wait", "3");
    await until("the build", () => f.builds() === 1);
    const id = agent.send("get_selection");
    await until("the command to reach the plugin", () => plugin.held.length === 1);
    f.release();
    await until("the rollback to start", () => run.output().includes("Rolling back"), 40_000);
    await sleep(2000);
    expect(plugin.codeChanges).toBe(1);
    expect(f.head()).not.toBe(from);
    plugin.held[0]();
    await until("the answer", () => agent.results[id]);
    const r = await run.done;
    expect(r.code).toBe(1);
    expect(f.head()).toBe(from);
    expect(plugin.codeChanges).toBe(2);
    expect(agent.closeCode).toBeNull();
  });

  it("leaves the new build in place, says so and finishes the rollback next time when commands never stop", async () => {
    f.markDeployed();
    const from = f.head();
    await f.startRelay();
    const plugin = await f.plugin();
    plugin.autoReload = true;
    const agent = await f.agent();
    const to = f.commit("fix(plugin): change (#2)", { "src/claude_mcp_plugin/code.js": "2;\n", "src/broken": "x" });
    f.hold();
    const run = f.run("deploy", "--idle", "1", "--rollback-wait", "2");
    await until("the build", () => f.builds() === 1);
    agent.send("get_selection");
    await until("the command to reach the plugin", () => plugin.held.length === 1);
    f.release();
    const r = await run.done;
    expect(r.code).toBe(1);
    expect(r.out).toContain("still in flight");
    expect(r.out).toContain("Run deploy again");
    expect(f.head()).toBe(to);
    expect(plugin.codeChanges).toBe(1);
    expect(f.tags("rollback")).toEqual([]);
    expect(f.deployState().pending.step).toBe("rollback");
    plugin.held[0]();
    await sleep(500);
    const again = await f.run("deploy", "--idle", "1", "--rollback-wait", "5").done;
    expect(again.code).toBe(1);
    expect(f.head()).toBe(from);
    expect(f.tagText(f.tags("rollback")[0])).toContain("rollback_deferred: 1");
  });

  describe("a plugin left unchecked by a failed rollback", () => {
    const fail = async () => {
      f.markDeployed();
      await f.startRelay();
      const plugin = await f.plugin();
      plugin.autoReload = true;
      plugin.dieAt = [1, 2];
      f.commit("fix(plugin): change (#2)", { "src/claude_mcp_plugin/code.js": "2;\n" });
      const first = await f.run("deploy", "--idle", "1").done;
      expect(first.code).toBe(1);
      expect(f.deployState().unverified).toEqual(["testchan"]);
      return plugin;
    };
    const next = () => f.commit("fix(plugin): again (#4)", { "src/claude_mcp_plugin/code.js": "4;\n" });
    const retry = () => ["--retry", f.tags("rollback")[0]];

    it("is reopened by the next deploy, which waits for it, and the notice goes away", async () => {
      const plugin = await fail();
      plugin.reviveOnRelaunch = true;
      next();
      const reopened = f.relaunched().length;
      const r = await f.run("deploy", "--idle", "1", ...retry()).done;
      expect(r.code).toBe(0);
      expect(f.relaunched().slice(reopened)).toEqual(["testchan"]);
      expect(f.tagText(f.tags("live")[0])).toContain("ping: ok");
      expect(f.deployState().unverified ?? []).toEqual([]);
    });

    it("keeps the notice while it still does not answer", async () => {
      const plugin = await fail();
      plugin.dieAt = [1, 2, 3, 4];
      next();
      const reopened = f.relaunched().length;
      const r = await f.run("deploy", "--idle", "1", ...retry()).done;
      expect(r.code).toBe(1);
      expect(f.relaunched().slice(reopened)).toContain("testchan");
      expect(f.deployState().unverified).toEqual(["testchan"]);
    });

    it("needs the menu even when nothing is connected, so a locked screen refuses", async () => {
      await fail();
      f.env.FIGMA_RESTART_SCREEN_LOCKED = "1";
      next();
      const headBefore = f.head();
      const r = await f.run("deploy", "--idle", "1", ...retry()).done;
      expect(r.code).toBe(2);
      expect(r.out).toContain("screen is locked");
      expect(f.head()).toBe(headBefore);
      expect(f.deployState().unverified).toEqual(["testchan"]);
    });
  });

  describe("open sessions", () => {
    const open = async () => {
      const session = new McpSession(path.join(f.live, "dist/talk_to_figma_mcp/server.js"), { env: f.env });
      sessions.push(session);
      await session.start();
      return session;
    };
    const sessions: McpSession[] = [];
    afterEach(() => Promise.all(sessions.splice(0).map((s) => s.close())));
    const published = () => JSON.parse(fs.readFileSync(path.join(f.live, ".figma-live/current.json"), "utf8"));

    it("move to the version of a finished deploy, stay on it after a failed one, and `sessions` says which they run", async () => {
      f.markDeployed();
      const first = f.commit("feat(mcp): keeper (#2)", {
        "src/talk_to_figma_mcp/server.js": bundle("session-keeper.ts"),
        "src/talk_to_figma_mcp/tools-server.js": fakeServer("one", ["same", "old"]),
      });
      expect((await f.run("deploy").done).code).toBe(0);
      expect(published().sha).toBe(first);
      expect(f.git(f.live, "status", "--porcelain")).toBe("");

      const session = await open();
      expect(await session.toolNames()).toEqual(["same", "old"]);

      const second = f.commit("feat(mcp): tools (#3)", { "src/talk_to_figma_mcp/tools-server.js": fakeServer("two", ["same", "added"]) });
      const good = await f.run("deploy").done;
      expect(good.code).toBe(0);
      expect(good.out).toContain("Open sessions: 1. On it: 1, behind: 0, need one restart by hand: 0.");
      expect(await session.toolNames()).toEqual(["same", "added"]);

      const killed = await open();
      killed.kill();
      await until("the killed session to end", () => killed.exitCode !== undefined);
      sessions.pop();

      f.commit("feat(mcp): does not start (#4)", { "src/talk_to_figma_mcp/tools-server.js": 'throw new Error("missing import");\n' });
      expect((await f.run("deploy").done).code).toBe(1);
      expect(published().sha).toBe(second);
      expect(await session.call("same")).toBe("two: same {}");

      const list = await f.run("sessions").done;
      expect(list.code).toBe(0);
      expect(list.out).toContain("Open sessions: 1. On it: 1");
      expect(list.out).toContain(`Published version: ${second.slice(0, 12)}`);
      expect(list.out).toContain(`pid ${session.pid}: ${second.slice(0, 12)}, channel none`);
    });

    it("that went back or ended after a deploy show in `sessions`, and the version to go back to is kept", async () => {
      f.markDeployed();
      const first = f.commit("feat(mcp): keeper (#2)", {
        "src/talk_to_figma_mcp/server.js": bundle("session-keeper.ts"),
        "src/talk_to_figma_mcp/tools-server.js": fakeServer("one", ["same", "die"]),
      });
      await f.run("deploy").done;
      const session = await open();
      const second = f.commit("feat(mcp): dies (#3)", { "src/talk_to_figma_mcp/tools-server.js": fakeServer("two", ["same", "die"]) });
      await f.run("deploy").done;
      f.commit("docs(x): same server (#4)", { "README.md": "1" });
      await f.run("deploy").done;

      await session.call("die");
      await session.swapped(2);
      const back = (await f.run("sessions").done).out;
      expect(back).toContain("Open sessions: 1. On it: 0, behind: 1");
      expect(back).toMatch(new RegExp(`${first.slice(0, 12)} \\(behind\\).*went back from ${second.slice(0, 12)}: it stopped`));

      await session.call("die");
      await until("the session to end", () => session.exitCode !== undefined);
      sessions.pop();
      const ended = (await f.run("sessions").done).out;
      expect(ended).toMatch(/Open sessions: 0\..*Ended by a failure since the last publish: 1\./);
      expect(ended).toMatch(/ENDED.*there is no earlier version/);
    });

    it("are not restarted by a deploy that does not change the MCP server, and one more deploy publishes what is missing", async () => {
      f.markDeployed();
      f.commit("docs(x): one (#2)", { "README.md": "1" });
      await f.run("deploy").done;
      const { id } = published();
      const to = f.commit("docs(x): two (#3)", { "README.md": "2" });
      await f.run("deploy").done;
      expect(published()).toMatchObject({ id, sha: to });

      fs.rmSync(path.join(f.live, ".figma-live/current.json"));
      const again = await f.run("deploy").done;
      expect(again.out).toContain("Nothing to deploy");
      expect(published()).toMatchObject({ id, sha: to });
    });
  });
});

describe("figma-restart decision table", () => {
  const code = (n = 2, extra: Record<string, string> = {}) =>
    f.commit(`fix(plugin): change (#${n})`, { "src/claude_mcp_plugin/code.js": `${n};\n`, ...extra });
  const screen = (value: string) => { f.env.FIGMA_RESTART_SCREEN_LOCKED = value; };
  const wait = (...extra: string[]) => ["deploy", "--idle", "1", "--rollback-wait", "3", ...extra];
  const setUp = async (autoReload = true) => {
    f.markDeployed();
    const from = f.head();
    await f.startRelay();
    const plugin = await f.plugin();
    plugin.autoReload = autoReload;
    return { from, plugin };
  };
  const commandInFlight = async (plugin: any, agent: any) => {
    const id = agent.send("get_selection");
    await until("the command to reach the plugin", () => plugin.held.length === 1);
    return id;
  };

  it("row 1: refuses before moving when the menu is needed and the screen is locked or unknown", async () => {
    const { from } = await setUp();
    screen("1");
    code(2, { "src/claude_mcp_plugin/ui.html": "<html></html>\n" });
    const locked = await f.run(...wait()).done;
    expect(locked.code).toBe(2);
    expect(f.head()).toBe(from);
    screen("unknown");
    const unknown = await f.run(...wait()).done;
    expect(unknown.code).toBe(2);
    expect(f.head()).toBe(from);
    expect(f.relaunched()).toEqual([]);
  });

  it("row 2: refuses when commands do not finish and the deploy would restart something", async () => {
    const { from, plugin } = await setUp();
    const agent = await f.agent();
    await commandInFlight(plugin, agent);
    code();
    const r = await f.run("deploy", "--idle", "1", "--wait", "2").done;
    expect(r.code).toBe(2);
    expect(f.head()).toBe(from);
    expect(plugin.codeChanges).toBe(0);
  });

  it("row 3: goes on with a locked screen when only code.js changed and the plugin reloads", async () => {
    const { plugin } = await setUp();
    screen("1");
    code();
    const r = await f.run(...wait()).done;
    expect(r.code).toBe(0);
    expect(plugin.codeChanges).toBe(1);
    expect(f.relaunched()).toEqual([]);
  });

  it("row 4: goes back at once when only the MCP server changed, with a command in flight", async () => {
    const { from, plugin } = await setUp();
    const agent = await f.agent();
    const id = await commandInFlight(plugin, agent);
    f.commit("fix(mcp): server that does not start (#2)", { "src/talk_to_figma_mcp/server.js": "process.exit(1);\n" });
    const r = await f.run("deploy", "--idle", "1", "--rollback-wait", "30").done;
    expect(r.code).toBe(1);
    expect(r.out).not.toContain("still in flight");
    expect(f.head()).toBe(from);
    expect(plugin.codeChanges).toBe(0);
    expect(plugin.held.length).toBe(1);
    plugin.held[0]();
    await until("the answer", () => agent.results[id]);
    expect(f.tags("rollback")).toHaveLength(1);
  });

  it("row 4: goes back at once when only the dependencies changed", async () => {
    const { from } = await setUp();
    const agent = await f.agent();
    expect(agent).toBeDefined();
    f.commit("chore(deps): bump (#2)", { "package.json": JSON.stringify({ type: "module", scripts: { build: "bun build.mjs" }, license: "MIT" }) });
    f.commit("fix(mcp): server that does not start (#3)", { "src/talk_to_figma_mcp/server.js": "process.exit(1);\n" });
    const r = await f.run("deploy", "--idle", "1", "--rollback-wait", "30").done;
    expect(r.code).toBe(1);
    expect(f.head()).toBe(from);
    expect(r.out).not.toContain("still in flight");
  });

  it("row 5: goes back at once when the new plugin stays connected but does not answer", async () => {
    const { from, plugin } = await setUp();
    f.commit("fix(plugin): change (#2)", { "src/claude_mcp_plugin/code.js": "2;\n" });
    f.hold();
    const run = f.run("deploy", "--idle", "1", "--rollback-wait", "30");
    await until("the first reload", () => plugin.codeChanges === 1);
    plugin.answers = false;
    f.release();
    const r = await run.done;
    expect(r.code).toBe(1);
    expect(r.out).not.toContain("still in flight");
    expect(f.head()).toBe(from);
    expect(f.tags("rollback")).toHaveLength(1);
    expect(f.deployState().pending).toBeNull();
  });

  it("row 5: goes back at once when a plugin that never answered has a command in flight", async () => {
    f.markDeployed();
    const from = f.head();
    await f.startRelay();
    const plugin = await f.plugin();
    plugin.autoReload = true;
    plugin.answers = false;
    const agent = await f.agent();
    f.commit("fix(plugin): change (#2)", { "src/claude_mcp_plugin/code.js": "2;\n", "src/broken": "x" });
    f.hold();
    const run = f.run("deploy", "--idle", "1", "--rollback-wait", "30");
    await until("the build", () => f.builds() === 1);
    agent.send("get_selection");
    await sleep(500);
    f.release();
    const r = await run.done;
    expect(r.code).toBe(1);
    expect(r.out).not.toContain("still in flight");
    expect(f.head()).toBe(from);
  });

  it("row 5: goes back at once when the new plugin disconnects", async () => {
    const { from, plugin } = await setUp();
    plugin.dieAt = [1];
    code();
    const r = await f.run("deploy", "--idle", "1", "--rollback-wait", "30").done;
    expect(r.code).toBe(1);
    expect(f.head()).toBe(from);
    expect(f.tagText(f.tags("rollback")[0])).toContain("rollback_ping: ok");
  });

  it("row 6: goes back at once when the plugin answers and nobody has a command", async () => {
    const { from, plugin } = await setUp();
    f.commit("fix(plugin): change (#2)", { "src/claude_mcp_plugin/code.js": "2;\n", "src/broken": "x" });
    const r = await f.run("deploy", "--idle", "1", "--rollback-wait", "30").done;
    expect(r.code).toBe(1);
    expect(r.out).not.toContain("still in flight");
    expect(f.head()).toBe(from);
    expect(plugin.codeChanges).toBe(2);
  });

  it("row 7: waits for the command to finish and then goes back", async () => {
    const { from, plugin } = await setUp();
    const agent = await f.agent();
    f.commit("fix(plugin): change (#2)", { "src/claude_mcp_plugin/code.js": "2;\n", "src/broken": "x" });
    f.hold();
    const run = f.run("deploy", "--idle", "1", "--rollback-wait", "30");
    await until("the build", () => f.builds() === 1);
    const id = await commandInFlight(plugin, agent);
    f.release();
    await until("the rollback to start", () => run.output().includes("Rolling back"), 40_000);
    await sleep(2000);
    expect(f.head()).not.toBe(from);
    plugin.held[0]();
    await until("the answer", () => agent.results[id]);
    const r = await run.done;
    expect(r.code).toBe(1);
    expect(f.head()).toBe(from);
  });

  it("row 8: postpones when the command does not finish, and says the next deploy finishes it first", async () => {
    const { from, plugin } = await setUp();
    const agent = await f.agent();
    const to = f.commit("fix(plugin): change (#2)", { "src/claude_mcp_plugin/code.js": "2;\n", "src/broken": "x" });
    f.hold();
    const run = f.run(...wait());
    await until("the build", () => f.builds() === 1);
    await commandInFlight(plugin, agent);
    f.release();
    const r = await run.done;
    expect(r.code).toBe(1);
    expect(r.out).toContain("finishes this rollback first");
    expect(f.head()).toBe(to);
    expect(f.tags("rollback")).toEqual([]);
    expect(f.deployState().pending.step).toBe("rollback");
    expect(f.deployState().deployed).toBe(from);
  });

  it("row 8: postpones the undo when the relay did not go quiet after the build, and finishes it without a rollback tag", async () => {
    const { from, plugin } = await setUp();
    const agent = await f.agent();
    code();
    f.hold();
    const run = f.run("deploy", "--idle", "1", "--wait", "2", "--rollback-wait", "2");
    await until("the build", () => f.builds() === 1);
    await commandInFlight(plugin, agent);
    f.release();
    const first = await run.done;
    expect(first.code).toBe(1);
    expect(first.out).toContain("finishes this rollback first");
    expect(f.head()).not.toBe(from);
    screen("1");
    plugin.held[0]();
    await sleep(500);
    const again = await f.run("deploy", "--idle", "1", "--rollback-wait", "5").done;
    expect(again.code).toBe(2);
    expect(again.out).toContain("finishing the postponed rollback");
    expect(f.head()).toBe(from);
    expect(f.tags("rollback")).toEqual([]);
    expect(f.deployState()).toMatchObject({ deployed: from, pending: null });
  });

  it("row 9: goes back with a locked screen and leaves the plugin it could not reopen unchecked", async () => {
    const { from, plugin } = await setUp();
    plugin.dieAt = [1, 2];
    screen("1");
    code();
    const r = await f.run(...wait()).done;
    expect(r.code).toBe(1);
    expect(f.head()).toBe(from);
    expect(r.out).toContain("screen is locked");
    expect(f.deployState().unverified).toEqual(["testchan"]);
  });

  it("row 10: the next deploy finishes a postponed rollback before deploying anything", async () => {
    const { from, plugin } = await setUp();
    const agent = await f.agent();
    f.commit("fix(plugin): change (#2)", { "src/claude_mcp_plugin/code.js": "2;\n", "src/broken": "x" });
    f.hold();
    const run = f.run(...wait());
    await until("the build", () => f.builds() === 1);
    await commandInFlight(plugin, agent);
    f.release();
    await run.done;
    plugin.held[0]();
    await sleep(500);
    const again = await f.run("deploy", "--idle", "1", "--rollback-wait", "10").done;
    expect(again.code).toBe(1);
    expect(again.out).toContain("finishing the postponed rollback");
    expect(f.head()).toBe(from);
    expect(f.tagText(f.tags("rollback")[0])).toContain("rollback_deferred: 1");
    expect(f.deployState().pending).toBeNull();
  });

  describe("unverified plugins", () => {
    const writeUnverified = (channels: string[]) => {
      const state = f.deployState();
      fs.writeFileSync(path.join(f.live, ".git/figma-deploy.json"), JSON.stringify({ ...state, unverified: channels }));
    };

    it("plugin reopens the unverified ones too and removes only those that answered", async () => {
      f.markDeployed();
      await f.startRelay();
      await f.plugin();
      writeUnverified(["testchan", "gone"]);
      const r = await f.run("plugin", "--idle", "1", "--no-build").done;
      expect(r.code).toBe(1);
      expect(f.relaunched()).toEqual(expect.arrayContaining(["testchan", "gone"]));
      expect(f.deployState().unverified).toEqual(["gone"]);
    });

    it("all removes only those that answered", async () => {
      f.markDeployed();
      await f.startRelay();
      await f.plugin();
      writeUnverified(["testchan", "gone"]);
      const r = await f.run("all", "--idle", "1", "--no-build").done;
      expect(r.code).toBe(1);
      expect(f.deployState().unverified).toEqual(["gone"]);
    });

    it("a file closed on purpose leaves the list only when the runner asks, and the tag says so", async () => {
      f.markDeployed();
      await f.startRelay();
      writeUnverified(["gone"]);
      code();
      const r = await f.run(...wait("--drop-unverified", "gone")).done;
      expect(r.code).toBe(0);
      expect(r.out).toContain("--drop-unverified");
      expect(f.deployState().unverified ?? []).toEqual([]);
      expect(f.tagText(f.tags("live")[0])).toContain("dropped_unverified: gone");
    });

    it("without the flag a plugin that stays down keeps the deploy failing", async () => {
      f.markDeployed();
      await f.startRelay();
      writeUnverified(["gone"]);
      code();
      const r = await f.run(...wait()).done;
      expect(r.code).toBe(1);
      expect(f.deployState().unverified).toEqual(["gone"]);
    });
  });
});
