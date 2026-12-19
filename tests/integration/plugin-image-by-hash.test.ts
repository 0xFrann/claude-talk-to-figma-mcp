import { createHarness } from "../helpers/plugin-harness";

function setup() {
  const h = createHarness();
  h.figma.getImageByHash = jest.fn((hash: string) => (hash === "known-hash" ? { hash } : null));
  h.figma.createImage = jest.fn();
  h.figma.createImageAsync = jest.fn();
  const node = h.mk("1:1", "RECTANGLE", { fills: [] });
  return { h, node };
}

describe.each(["set_image_fill", "set_image"])("plugin: %s by imageHash", (command) => {
  it("sets an IMAGE fill with the hash and the scaleMode, without uploading", async () => {
    const { h, node } = setup();
    const result = await h.run(command, { nodeId: "1:1", imageHash: "known-hash", scaleMode: "FIT" });
    expect(node.fills).toEqual([{ type: "IMAGE", imageHash: "known-hash", scaleMode: "FIT" }]);
    expect(result.id).toBe("1:1");
    expect(result.imageHash).toBe("known-hash");
    expect(h.figma.createImage).not.toHaveBeenCalled();
    expect(h.figma.createImageAsync).not.toHaveBeenCalled();
  });

  it("defaults scaleMode to FILL", async () => {
    const { h, node } = setup();
    await h.run(command, { nodeId: "1:1", imageHash: "known-hash" });
    expect(node.fills[0].scaleMode).toBe("FILL");
  });

  it("fails clearly when the hash is not in the file, leaving fills alone", async () => {
    const { h, node } = setup();
    node.fills = [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }];
    await expect(h.run(command, { nodeId: "1:1", imageHash: "nope" })).rejects.toThrow(/No image found in this file with imageHash: nope/);
    expect(node.fills[0].type).toBe("SOLID");
  });

  it("rejects an unknown node and a node without fills", async () => {
    const { h } = setup();
    await expect(h.run(command, { nodeId: "9:9", imageHash: "known-hash" })).rejects.toThrow(/Node not found/);
    h.mk("2:1", "PAGE_LIKE", {});
    await expect(h.run(command, { nodeId: "2:1", imageHash: "known-hash" })).rejects.toThrow(/does not support fills/);
  });
});

describe("plugin: imageHash excludes the other sources", () => {
  it("set_image_fill rejects imageHash together with imageSource", async () => {
    const { h } = setup();
    await expect(h.run("set_image_fill", { nodeId: "1:1", imageHash: "known-hash", imageSource: "x", sourceType: "url" })).rejects.toThrow(/either imageHash or imageSource/);
  });

  it("set_image rejects imageHash together with imageData", async () => {
    const { h } = setup();
    await expect(h.run("set_image", { nodeId: "1:1", imageHash: "known-hash", imageData: "AAAA" })).rejects.toThrow(/either imageHash or imageData/);
  });

  it("set_image_fill still requires a source when no hash is given", async () => {
    const { h } = setup();
    await expect(h.run("set_image_fill", { nodeId: "1:1" })).rejects.toThrow(/Missing required parameters/);
  });

  it("set_image still requires imageData when no hash is given", async () => {
    const { h } = setup();
    await expect(h.run("set_image", { nodeId: "1:1" })).rejects.toThrow(/Missing imageData/);
  });
});
