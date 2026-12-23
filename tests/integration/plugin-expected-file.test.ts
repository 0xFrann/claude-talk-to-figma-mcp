import { createHarness } from "../helpers/plugin-harness";

/** Sends a command the way the UI does, and gives back what the plugin answers. */
async function execute(fileKey: string | undefined, expectedFileKey?: string) {
  const h = createHarness();
  const node = h.mk("1:1", "FRAME", { name: "before" });
  const answers: any[] = [];
  h.figma.fileKey = fileKey;
  h.figma.root.name = "Untitled";
  h.figma.ui.postMessage = (m: any) => answers.push(m);
  await h.figma.ui.onmessage({ type: "execute-command", id: "1", command: "rename_node", params: { nodeId: "1:1", name: "after", expectedFileKey } });
  return { name: node.name, answer: answers.find((m) => /^command-/.test(m.type)) };
}

describe("plugin: expectedFileKey", () => {
  it("runs in the expected file, and without one (scripts that talk to the relay)", async () => {
    expect((await execute("a", "a")).name).toBe("after");
    expect((await execute("a")).name).toBe("after");
  });

  it.each([["b"], [undefined]])("writes nothing when the file is %s", async (fileKey) => {
    const { name, answer } = await execute(fileKey, "a");
    expect(name).toBe("before");
    expect(answer).toMatchObject({ type: "command-error", error: expect.stringMatching(/^WRONG_FILE: .*file a,/) });
  });
});
