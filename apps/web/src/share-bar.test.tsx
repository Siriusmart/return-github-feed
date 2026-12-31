// @vitest-environment jsdom
import type { ChatMessage } from "@superhive/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toPng } from "html-to-image";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShareBar, StudioShareDialog, useShareSelection } from "./share-bar";

vi.mock("html-to-image", () => ({ toPng: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const message: ChatMessage = {
  id: "m1",
  roomId: "general",
  seq: 1,
  senderId: "rd",
  senderName: "rd",
  senderType: "human",
  content: "选择这一条消息",
  mentions: [],
  traceId: "trace",
  hopCount: 0,
  createdAt: "2026-12-29T00:00:00.000Z",
};

function Harness({ messages }: { messages: ChatMessage[] }) {
  const share = useShareSelection({
    messages,
    currentRoomId: "general",
    currentRoomName: "general",
    studioScope: "general",
    captureShareScroll: () => undefined,
  });
  return (
    <>
      <button onClick={() => share.setShareMode(true)}>分享</button>
      <StudioShareDialog
        share={share}
        messages={messages}
        currentRoomName="general"
        agentAvatarByName={new Map()}
      />
    </>
  );
}

function openShare() {
  const { rerender } = render(<Harness messages={[message]} />);
  const opener = screen.getByRole("button", { name: "分享" });
  opener.focus();
  fireEvent.click(opener);
  const panel = screen.getByRole("dialog");
  const row = screen.getByRole("checkbox");
  row.focus();
  fireEvent.click(row);
  return { opener, panel, row, rerender };
}

describe("在对话里跳来跳去时的分享选区", () => {
  const row = (seq: number): ChatMessage => ({ ...message, id: `m${seq}`, seq });
  const old = [201, 202, 203].map(row);
  const recent = [941, 942].map(row);

  function Chat({ messages, shown }: { messages: ChatMessage[]; shown: ChatMessage[] }) {
    const share = useShareSelection({
      messages,
      currentRoomId: "general",
      currentRoomName: "general",
      captureShareScroll: () => undefined,
    });
    return (
      <>
        <button onClick={() => share.setShareMode(true)}>分享</button>
        <button onClick={() => share.toggleMessageSelected("m201")}>选第 201 条</button>
        <output>{share.selectedMessages.map(({ seq }) => seq).join()}</output>
        <ShareBar
          share={share}
          messages={shown}
          currentRoomName="general"
          agentAvatarByName={new Map()}
        />
      </>
    );
  }

  it("在一处选好再去别处全选：条数和要导出的内容一致，清空后一条不留", () => {
    const messages = [...old, ...recent];
    const { rerender } = render(<Chat messages={messages} shown={old} />);
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    const selected = () => [
      document.querySelector(".share-count")?.textContent,
      document.querySelector("output")?.textContent,
    ];
    click("分享");
    click("选第 201 条");
    rerender(<Chat messages={messages} shown={recent} />);
    expect(selected()).toEqual(["已选 1 条", "201"]);
    click("全选");
    expect(selected()).toEqual(["已选 3 条", "201,941,942"]);
    // 选中的被撤回：条数和内容一起减
    const recalled = messages.map((item) =>
      item.seq === 942 ? { ...item, content: "", deletedAt: "2026-12-30T00:00:00Z" } : item,
    );
    rerender(<Chat messages={recalled} shown={recalled.slice(3)} />);
    expect(selected()).toEqual(["已选 2 条", "201,941"]);
    click("清空");
    expect(selected()).toEqual(["已选 0 条", ""]);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "下载 .md" }).disabled).toBe(true);
  });
});

describe("工作室分享弹窗的键盘焦点", () => {
  it.each(["勾选行", "下载 .md"])(
    "撤回最后一条消息时聚焦%s，仍能用 Esc 关闭并回到入口",
    (where) => {
      const { opener, panel, row, rerender } = openShare();
      const target = where === "勾选行" ? row : screen.getByRole("button", { name: where });
      target.focus();
      expect(document.activeElement).toBe(target);
      rerender(
        <Harness messages={[{ ...message, content: "", deletedAt: "2026-12-29T01:00:00.000Z" }]} />,
      );
      expect(screen.queryByRole("checkbox")).toBeNull();
      expect(document.activeElement).toBe(panel);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(opener);
    },
  );

  it("导出期间禁用按钮后 Tab 仍在弹窗内，导出结束不抢回用户已移动的焦点", async () => {
    vi.mocked(toPng).mockRejectedValueOnce(new Error("图片导出失败"));
    const { panel, row } = openShare();
    const button = screen.getByRole("button", { name: "导出图片" });
    button.focus();
    fireEvent.click(button);
    expect(button.matches(":disabled")).toBe(true);
    expect(document.activeElement).toBe(panel);
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(panel.querySelector(".share-exit"));
    row.focus();
    await screen.findByText("图片导出失败，请重试。");
    expect(document.activeElement).toBe(row);
  });

  it("增加消息时保留原有选中行和有效焦点", () => {
    const { row, rerender } = openShare();
    rerender(<Harness messages={[message, { ...message, id: "m2", seq: 2 }]} />);
    expect(row.matches(":checked")).toBe(true);
    expect(document.activeElement).toBe(row);
  });

  it("导出未完成就用 Esc 关闭，迟到的结果不下载也不影响新弹窗", async () => {
    let finish!: (url: string) => void;
    const pending = new Promise<string>((resolve) => {
      finish = resolve;
    });
    vi.mocked(toPng).mockReturnValueOnce(pending);
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const { opener } = openShare();
    const button = screen.getByRole("button", { name: "导出图片" });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(toPng).toHaveReturnedWith(pending));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(opener);
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole("checkbox"));
    await act(async () => finish("data:image/png;base64,AQID"));
    expect(download).not.toHaveBeenCalled();
    expect(screen.queryByText("图片已导出")).toBeNull();
    expect(screen.getByRole("button", { name: "导出图片" }).matches(":disabled")).toBe(false);
  });
});
