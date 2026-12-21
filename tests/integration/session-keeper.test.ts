import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DeployFixture, sleep, until } from "../helpers/deploy-fixture";
import { bundle, fakeServer, McpSession } from "../helpers/mcp-session";

jest.setTimeout(60_000);

let dir: string;
let sessions: McpSession[];
let n: number;

const publish = (code: string) => {
  const id = `v${++n}`;
  const server = `versions/${id}/server.js`;
  const live = path.join(dir, ".figma-live");
  fs.mkdirSync(path.dirname(path.join(live, server)), { recursive: true });
  fs.writeFileSync(path.join(live, server), code);
  fs.writeFileSync(path.join(live, "current.tmp"), JSON.stringify({ id, sha: `sha-${id}`, at: new Date().toISOString(), server }));
  fs.renameSync(path.join(live, "current.tmp"), path.join(live, "current.json"));
};
const open = async (...args: string[]) => {
  const session = new McpSession(path.join(dir, "dist/talk_to_figma_mcp/server.js"), { args });
  sessions.push(session);
  await session.start();
  return session;
};
const state = (s: McpSession) => JSON.parse(fs.readFileSync(path.join(dir, `.figma-live/sessions/${s.pid}.json`), "utf8"));
const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeEach(() => {
  n = 0;
  sessions = [];
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "figma-keeper-")));
  fs.mkdirSync(path.join(dir, "dist/talk_to_figma_mcp"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(dir, "dist/talk_to_figma_mcp/server.js"), bundle("session-keeper.ts"));
});
afterEach(async () => {
  await Promise.all(sessions.map((s) => (s.exitCode === undefined ? s.close() : undefined)));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("session keeper", () => {
  it("runs the server next to it when nothing was published", async () => {
    fs.writeFileSync(path.join(dir, "dist/talk_to_figma_mcp/tools-server.js"), fakeServer("built", ["same"]));
    const s = await open();
    expect(await s.call("same")).toBe("built: same {}");
    expect(fs.existsSync(path.join(dir, ".figma-live"))).toBe(false);
  });

  it("gives an open session the tools of a new version, and refuses calls written for the old ones", async () => {
    publish(fakeServer("one", ["same", ["changed", ["a", "b"]], "removed"]));
    const s = await open();
    expect(await s.toolNames()).toEqual(["same", "changed", "removed"]);
    const oldServer = state(s).serverPid;

    publish(fakeServer("two", ["same", ["changed", ["a"]], "added"]));
    await s.swapped();
    expect(await s.call("same")).toBe("two: same {}");
    expect(await s.call("changed", { a: "1", b: "2" })).toMatch(/changed changed: .*updated to sha-v2\. Nothing was sent to Figma/);
    expect(await s.call("removed")).toMatch(/removed no longer exists.*Nothing was sent/);

    expect(await s.toolNames()).toEqual(["same", "changed", "added"]);
    expect(await s.call("changed", { a: "1", b: "2" })).toMatch(/does not take b since .*sha-v2/);
    expect(await s.call("changed", { a: "1" })).toBe('two: changed {"a":"1"}');
    expect(await s.call("added")).toBe("two: added {}");
    expect(state(s)).toMatchObject({ id: "v2", note: null });
    await until("the old server to stop", () => !running(oldServer));
  });

  it("lets a call in flight finish on the old version before it changes", async () => {
    publish(fakeServer("one", ["same", "slow"]));
    const s = await open();
    const slow = s.call("slow");
    const cancelled = s.request("tools/call", { name: "slow", arguments: {} });
    s.send({ method: "notifications/cancelled", params: { requestId: 3 } });
    publish(fakeServer("two", ["same", "slow"]));
    expect(await slow).toBe("one: slow {}");
    await s.swapped();
    expect(await s.call("same")).toBe("two: same {}");
    void cancelled;
  });

  it.each([
    ["does not start", 'throw new Error("missing import");\n', /it exited/],
    ["lists no tools", fakeServer("two", []), /it lists no tools/],
  ])("keeps the old version and says so when the new one %s", async (_, code, why) => {
    publish(fakeServer("one", ["same"]));
    const s = await open();
    publish(code);
    await until("the failure", () => state(s).note);
    expect(state(s).id).toBe("v1");
    expect(state(s).note).toMatch(why);
    expect(s.stderr).toMatch(/sha-v2 does not start: .*Still on sha-v1/);
    expect(await s.call("same")).toBe("one: same {}");
    publish(fakeServer("three", ["same"]));
    await s.swapped();
    expect(await s.call("same")).toBe("three: same {}");
  });

  it("answers the call that was running when the server dies, and ends if it dies right after starting", async () => {
    publish(fakeServer("one", ["same", "die"]));
    const s = await open();
    expect(await s.call("die")).toMatch(/stopped during this call/);
    await until("the session to end", () => s.exitCode !== undefined);
    expect(s.exitCode).toBe(3);
  });

  it("starts the server again when it dies later on", async () => {
    publish(fakeServer("one", ["same", "die"]));
    const s = await open();
    await sleep(10_100);
    expect(await s.call("die")).toMatch(/stopped during this call/);
    expect(await s.call("same")).toBe("one: same {}");
  });

  it("does not leave the server running when the session is killed", async () => {
    publish(bundle("server.ts"));
    const s = await open("--port=1");
    const { serverPid } = state(s);
    s.kill();
    await until("the server to stop", () => !running(serverPid));
  });

  it("does not break messages with Figma's line separators", async () => {
    publish(fakeServer("one", ["same"]));
    const s = await open();
    expect(await s.call("same", { text: "a b ñ" })).toBe('one: same {"text":"a b ñ"}');
  });
});

describe("two sessions with the real server and relay", () => {
  let f: DeployFixture;
  beforeEach(async () => {
    f = new DeployFixture();
    await f.setup();
    await f.startRelay();
  });
  afterEach(() => f.teardown());

  it("each stays on its own channel, or on none, when the version changes", async () => {
    const plugins = { red: await f.plugin("red"), blue: await f.plugin("blue") };
    publish(bundle("server.ts"));
    const [red, blue, none] = [await open(`--port=${f.port}`), await open(`--port=${f.port}`), await open(`--port=${f.port}`)];
    const joined = async (s: McpSession, channel: string) => {
      await until(`joining ${channel}`, async () => (await s.call("join_channel", { channel })).startsWith("Successfully"));
    };
    await joined(red, "red");
    await joined(blue, "blue");

    publish(bundle("server.ts").replace("Join a specific channel", "Version two: join a specific channel"));
    await Promise.all([red, blue, none].map((s) => s.swapped()));
    expect((await red.tools()).find((t) => t.name === "join_channel").description).toContain("Version two");

    const selection = async (s: McpSession, channel: "red" | "blue") => {
      const answer = s.call("get_selection");
      await until(`the command on ${channel}`, () => plugins[channel].held.length === 1);
      expect(plugins[channel === "red" ? "blue" : "red"].held).toEqual([]);
      plugins[channel].held.pop()!();
      expect(await answer).toContain("ok");
    };
    await selection(red, "red");
    await selection(blue, "blue");
    expect(await none.call("get_selection")).toContain("Must join a channel");
    expect([red, blue, none].map((s) => state(s).channel)).toEqual(["red", "blue", null]);
  });
});
