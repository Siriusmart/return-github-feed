import { describe, expect, it, vi } from "vitest";
import { createDrafts } from "./drafts";
import { roomTitle } from "./client";

const photo = {
  uri: "file:///photo.jpg",
  width: 20,
  height: 30,
  file: new File(["example"], "photo.jpg", { type: "image/jpeg" }),
};
function setup() {
  let next = 0;
  const drafts = createDrafts(() => "request-" + ++next);
  const client = {
    upload: vi.fn().mockResolvedValue({ id: "image" }),
    act: vi.fn().mockResolvedValue(undefined),
  };
  drafts.setText("room", "检查排版");
  drafts.setPhoto("room", photo);
  return { drafts, client };
}
describe("room drafts survive the composer", () => {
  it("drops an acknowledged draft while the input is unmounted, without losing another room", async () => {
    const { drafts, client } = setup();
    const unsubscribe = drafts.subscribe(vi.fn());
    const pending = drafts.send("room", client);
    unsubscribe();
    drafts.setText("other", "新消息");
    await pending;
    expect(drafts.get("room")).toEqual({ content: "" });
    expect(drafts.get("other").content).toBe("新消息");
    expect(client.act).toHaveBeenCalledWith("room", {
      type: "message.send",
      content: "检查排版",
      attachmentIds: ["image"],
      clientMessageId: "request-1",
    });
  });
  it("keeps the exact attachment and message ID until a manual retry succeeds", async () => {
    const { drafts, client } = setup();
    client.act.mockRejectedValueOnce(new Error("reply lost"));
    await expect(drafts.send("room", client)).rejects.toThrow("reply lost");
    expect(client.act).toHaveBeenCalledTimes(1);
    expect(drafts.get("room")).toMatchObject({ upload: "image", clientMessageId: "request-1" });
    drafts.setText("room", " 检查排版 ");
    await drafts.send("room", client);
    expect(client.upload).toHaveBeenCalledTimes(1);
    expect(client.act).toHaveBeenCalledTimes(2);
    expect(client.act.mock.calls[1]).toEqual(client.act.mock.calls[0]);
    expect(drafts.get("room")).toEqual({ content: "" });
  });
  it("reuploads the photo only on an explicit send after the caption changes", async () => {
    const { drafts, client } = setup();
    client.act.mockRejectedValueOnce(new Error("reply lost"));
    await expect(drafts.send("room", client)).rejects.toThrow("reply lost");
    drafts.setText("room", "检查配色");
    expect(drafts.get("room")).toEqual({ content: "检查配色", photo });
    expect(client.upload).toHaveBeenCalledOnce();
    expect(client.act).toHaveBeenCalledOnce();
    client.upload.mockResolvedValueOnce({ id: "new-image" });
    await drafts.send("room", client);
    expect(client.upload).toHaveBeenCalledTimes(2);
    expect(client.act).toHaveBeenLastCalledWith("room", {
      type: "message.send",
      content: "检查配色",
      attachmentIds: ["new-image"],
      clientMessageId: "request-2",
    });
    expect(drafts.get("room")).toEqual({ content: "" });
  });
  it("retains a newer draft if an old receipt arrives late", async () => {
    const { drafts, client } = setup();
    const pending = drafts.send("room", client);
    drafts.setText("room", "继续检查");
    drafts.setPhoto("room", undefined);
    await pending;
    expect(drafts.get("room")).toEqual({ content: "继续检查" });
    await drafts.send("room", client);
    expect(client.act.mock.calls[1]?.[1]).toMatchObject({
      content: "继续检查",
      clientMessageId: "request-2",
      attachmentIds: [],
    });
  });
  it("assigns a new ID to a replaced image after an error", async () => {
    const { drafts, client } = setup();
    client.act.mockRejectedValueOnce(new Error("failed"));
    await expect(drafts.send("room", client)).rejects.toThrow();
    drafts.setPhoto("room", { ...photo, uri: "file:///updated.jpg" });
    client.upload.mockResolvedValueOnce({ id: "new-image" });
    await drafts.send("room", client);
    expect(client.act.mock.calls[1]?.[1]).toMatchObject({
      attachmentIds: ["new-image"],
      clientMessageId: "request-2",
    });
    expect(client.upload).toHaveBeenCalledTimes(2);
  });
});
it("identifies same-name rooms even when the visible list is filtered", () => {
  const one = { id: "ui-demo", name: "界面设计" },
    two = { id: "ui-release", name: "界面设计" };
  expect(roomTitle(one, [one])).toBe("界面设计");
  expect(roomTitle(one, [one, two])).toContain(one.id);
  expect(roomTitle(two, [one, two])).toContain(two.id);
});
