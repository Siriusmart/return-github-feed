// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  RoomAttachmentPreview,
  RoomAttachmentPruneScope,
  ChatMessage,
  DataUsage,
  RoomPrunePreview,
  RoomStorage,
} from "@superhive/protocol";
import { DataUsageSettingsGroup, RoomStorageSection } from "./room-storage";
import { AttachmentQuotaNotice, AttachmentStorageButton } from "./attachment-storage";
import { addSnapshot, NO_GAPS } from "./history-gap";
import { createRoomStorageUpdates, type LocalAgentsState } from "./local-agents";

const storage: RoomStorage = {
  roomId: "zai",
  // 房主改成了永久保留（默认是只留 30 天）
  retention: { days: null, scope: "all" },
  custom: true,
  defaultRetention: { days: 30, scope: "all" },
  groupSync: true,
  messages: 863,
  passiveMessages: 749,
  textBytes: 2 * 1024 * 1024,
  attachments: 262,
  attachmentBytes: 900 * 1024 * 1024,
  attachmentQuotaBytes: 1024 * 1024 * 1024,
  defaultAttachmentQuotaBytes: 1024 * 1024 * 1024,
  oldestAt: new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString(),
};

const createdAt = "2026-11-01T00:00:00.000Z";

const preview = (messages: number): RoomPrunePreview => ({
  before: "2026-11-05T00:00:00.000Z",
  messages,
  attachments: 3,
  attachmentBytes: 5 * 1024 * 1024,
  textBytes: 1024,
  skipped: 2,
});

const attachmentPreview = (
  scope: number | RoomAttachmentPruneScope,
  attachments: number,
  extra?: { before?: string; skipped?: number },
): RoomAttachmentPreview => {
  const base = {
    attachments,
    before:
      extra?.before ??
      (typeof scope !== "number" && "before" in scope ? scope.before : "2026-11-05T00:00:00.000Z"),
    revision: "a".repeat(64),
    attachmentBytes: attachments * 1024,
    skipped: extra?.skipped ?? 0,
  };
  if (typeof scope === "number") return { days: scope, ...base };
  if ("days" in scope) return { days: scope.days, ...base };
  if ("hours" in scope) return { hours: scope.hours, ...base };
  return base;
};

function fakeLocal(overrides: Partial<LocalAgentsState> = {}) {
  return {
    enabled: true,
    canManage: true,
    ownerAccess: true,
    roomStorageUpdates: createRoomStorageUpdates(),
    roomStorage: vi.fn(async () => storage),
    setRoomRetention: vi.fn(
      async (_roomId: string, retention: RoomStorage["retention"] | null) => ({
        ...storage,
        retention: retention ?? storage.defaultRetention,
        custom: Boolean(retention),
      }),
    ),
    roomPrunePreview: vi.fn(async () => preview(120)),
    pruneRoom: vi.fn(async () => ({ ...preview(120), freedBytes: 6 * 1024 * 1024 })),
    dataUsage: vi.fn(async (): Promise<DataUsage> => ({
      dir: "/Users/me/hive/data",
      database: { bytes: 129 * 1024 * 1024, freeBytes: 12 * 1024 * 1024 },
      attachments: { bytes: 975 * 1024 * 1024, files: 2983 },
      logs: { bytes: 51 * 1024 * 1024 },
      other: { bytes: 4 * 1024 * 1024 },
      total: 1159 * 1024 * 1024,
      rooms: [
        { id: "build", name: "build", messages: 4823, attachmentBytes: 683 * 1024 * 1024 },
        { id: "zai", name: "zai", messages: 863, attachmentBytes: 159 * 1024 * 1024 },
      ],
    })),
    ...overrides,
  } as unknown as LocalAgentsState;
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("房主的附件空间提醒", () => {
  const warning = {
    roomId: "zai",
    attachments: storage.attachments,
    attachmentBytes: storage.attachmentBytes,
    attachmentQuotaBytes: storage.attachmentQuotaBytes,
    attachmentRolling: false,
    notice: { id: "notice1", level: "warning" as const },
  };
  it("只向本房间房主显示，升级成存不下时可暂缓，失败可重试", async () => {
    const user = userEvent.setup();
    const dismiss = vi
      .fn()
      .mockRejectedValueOnce(new Error("暂缓失败"))
      .mockResolvedValueOnce(undefined);
    const local = fakeLocal({ dismissAttachmentNotice: dismiss });
    const { publishSpace } = local.roomStorageUpdates;
    publishSpace(warning);
    const view = (id: string, ownerAccess = true) => (
      <AttachmentQuotaNotice
        roomId={id}
        roomCreatedAt={createdAt}
        local={{ ...local, ownerAccess }}
        items={[]}
        updateQuota={vi.fn()}
      />
    );
    const result = render(view("other"));
    expect(screen.queryByText("附件快满了")).toBeNull();
    result.rerender(view("zai", false));
    expect(screen.queryByText("附件快满了")).toBeNull();
    result.rerender(view("zai"));
    expect(screen.getByText("附件快满了")).toBeTruthy();
    act(() => publishSpace({ ...warning, notice: { id: "notice2", level: "full" } }));
    expect(screen.getByRole("alert").textContent).toContain("房间附件空间不足");
    const close = screen.getByRole("button", { name: "暂不处理" });
    await user.click(close);
    expect(await screen.findByText("暂缓失败")).toBeTruthy();
    await user.click(close);
    expect(dismiss).toHaveBeenLastCalledWith("zai", "notice2", createdAt);
    act(() => publishSpace({ ...warning, notice: undefined }));
    expect(screen.queryByRole("button", { name: "扩容或清理" })).toBeNull();
  });

  it("飞书扩容解除提醒后保留已打开的管理窗口和上限草稿，关闭时回输入框", async () => {
    const user = userEvent.setup();
    const previewAttachments = vi.fn(async () => attachmentPreview(7, 0));
    const local = fakeLocal({ previewAttachments });
    const updateQuota = vi.fn(),
      focusComposer = vi.fn();
    local.roomStorageUpdates.publishSpace(warning);
    render(
      <AttachmentQuotaNotice
        roomId="zai"
        roomCreatedAt={createdAt}
        local={local}
        items={[]}
        updateQuota={updateQuota}
        focusComposer={focusComposer}
      />,
    );
    await user.click(screen.getByRole("button", { name: "扩容或清理" }));
    const input = (await screen.findByRole("spinbutton")) as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "3072");
    act(() =>
      local.roomStorageUpdates.publishSpace({
        ...warning,
        attachmentQuotaBytes: 2 * 1024 ** 3,
        notice: undefined,
      }),
    );
    expect(input.value).toBe("3072");
    expect(within(screen.getByRole("dialog")).getByText("已用 900.0 MB / 2.0 GB")).toBeTruthy();
    expect(updateQuota).toHaveBeenLastCalledWith(storage.attachmentBytes, 2 * 1024 ** 3);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "扩容或清理" })).toBeNull();
    expect(focusComposer).toHaveBeenCalledTimes(1);
  });

  it.each(["管理空间", "扩容或清理"])(
    "%s：另一窗口清空预览后取消确认，键盘仍留在附件弹窗",
    async (label) => {
      const user = userEvent.setup();
      let remaining = 3;
      const local = fakeLocal({
        roomStorage: vi.fn(async () => ({ ...storage, attachmentRolling: false })),
        previewAttachments: vi.fn(async (_room: string, scope: RoomAttachmentPruneScope) =>
          attachmentPreview(scope, remaining),
        ),
        pruneAttachments: vi.fn(),
      });
      const notice = label === "扩容或清理";
      local.roomStorageUpdates.publishSpace(warning);
      render(
        notice ? (
          <AttachmentQuotaNotice
            roomId="zai"
            roomCreatedAt={createdAt}
            local={local}
            items={[]}
            updateQuota={vi.fn()}
          />
        ) : (
          <AttachmentStorageButton roomId="zai" roomCreatedAt={createdAt} local={local} />
        ),
      );
      await user.click(screen.getByRole("button", { name: label }));
      const dialog = screen.getByRole("dialog");
      const clear = (await within(dialog).findByRole("button", {
        name: "清理附件…",
      })) as HTMLButtonElement;
      await waitFor(() => expect(clear.disabled).toBe(false));
      await user.click(clear);
      await screen.findByRole("alertdialog");
      remaining = 0;
      act(() =>
        local.roomStorageUpdates.publishSpace({
          ...warning,
          attachments: 0,
          attachmentBytes: 0,
          notice: undefined,
        }),
      );
      await waitFor(() =>
        expect(within(dialog).getByRole("status").textContent).toContain("没有可清理的附件"),
      );
      expect(clear.disabled).toBe(true);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(dialog.contains(document.activeElement)).toBe(true);
      await user.keyboard("{Shift>}{Tab}{/Shift}{Enter}");
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(local.pruneAttachments).not.toHaveBeenCalled();
    },
  );

  it("另一窗口修改上限时保留输入焦点，保存变灰或恢复按钮消失时焦点留在弹窗", async () => {
    const user = userEvent.setup();
    const local = fakeLocal({ previewAttachments: vi.fn(async () => attachmentPreview(30, 3)) });
    render(<AttachmentStorageButton roomId="zai" roomCreatedAt={createdAt} local={local} />);
    await user.click(screen.getByRole("button", { name: "管理空间" }));
    const dialog = screen.getByRole("dialog");
    const input = await within(dialog).findByRole("spinbutton");
    await user.clear(input);
    await user.type(input, "2048");
    const sync = (mb: number) =>
      act(() =>
        local.roomStorageUpdates.publishSpace({
          ...warning,
          attachmentQuotaBytes: mb * 1024 * 1024,
        }),
      );
    sync(1536);
    expect(document.activeElement).toBe(input);
    const save = within(dialog).getByRole("button", { name: "保存上限" });
    save.focus();
    expect(document.activeElement).toBe(save);
    sync(2048);
    expect(document.activeElement).toBe(dialog);
    const reset = within(dialog).getByRole("button", { name: /恢复默认上限/ });
    reset.focus();
    expect(document.activeElement).toBe(reset);
    sync(1024);
    expect(reset.isConnected).toBe(false);
    expect(document.activeElement).toBe(dialog);
  });

  it("旧服务器隐藏滚动清理。新服务器须确认后才开启，关闭不清附件，也不保存上限草稿", async () => {
    const user = userEvent.setup();
    const toggle = vi.fn(async (_room: string, enabled: boolean) => ({
      ...storage,
      attachmentRolling: enabled,
    }));
    const local = fakeLocal({
      setAttachmentRolling: toggle,
      roomStorage: vi
        .fn()
        .mockResolvedValueOnce(storage)
        .mockResolvedValue({ ...storage, attachmentRolling: false }),
      previewAttachments: vi.fn(async () => attachmentPreview(30, 3)),
      pruneAttachments: vi.fn(),
      setAttachmentQuota: vi.fn(),
    });
    render(<AttachmentStorageButton roomId="zai" roomCreatedAt={createdAt} local={local} />);
    const trigger = screen.getByRole("button", { name: "管理空间" });
    await user.click(trigger);
    await screen.findByRole("spinbutton");
    expect(screen.queryByRole("checkbox")).toBeNull();
    await user.keyboard("{Escape}");
    local.roomStorageUpdates.publishSpace(warning);
    await user.click(trigger);
    const box = (await screen.findByRole("checkbox", {
      name: "空间不足时滚动清理",
    })) as HTMLInputElement;
    const input = screen.getByRole("spinbutton") as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "2048");
    expect(box.checked).toBe(false);
    await user.click(box);
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm.textContent).toContain("永久清理 7 天前");
    expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "取消" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(toggle).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(box);
    await user.click(box);
    const yes = await screen.findByRole("button", { name: "开启滚动清理" });
    await user.pointer({
      target: yes,
      coords: { clientX: 150, clientY: 250 },
      keys: "[MouseLeft]",
    });
    await screen.findByText("已开启滚动清理");
    expect(box.checked).toBe(true);
    expect(input.value).toBe("2048");
    await user.click(box);
    await screen.findByText("已关闭滚动清理");
    expect(box.checked).toBe(false);
    act(() => local.roomStorageUpdates.publishSpace({ ...warning, attachmentRolling: true }));
    expect(box.checked).toBe(true);
    expect(screen.queryByText("已关闭滚动清理")).toBeNull();
    expect(input.value).toBe("2048");
    expect(toggle.mock.calls).toEqual([
      ["zai", true, createdAt],
      ["zai", false, createdAt],
    ]);
    expect(local.setAttachmentQuota).not.toHaveBeenCalled();
    expect(local.pruneAttachments).not.toHaveBeenCalled();
  });
});

describe("房间设置里的「消息保留」", () => {
  it("显示占用；附件快满了提醒；绑了群的永久保留不显示范围", async () => {
    render(
      <RoomStorageSection
        local={fakeLocal()}
        roomId="zai"
        roomCreatedAt={createdAt}
        username="rd"
      />,
    );
    await waitFor(() =>
      expect(screen.getByText(/863 条消息（约 2\.0 MB），附件 900\.0 MB \/ 1\.0 GB/)).toBeTruthy(),
    );
    expect(screen.getByText(/附件快满了/)).toBeTruthy();
    // 永久保留时「只删群里同步来的」没意义，不显示
    expect(screen.queryByRole("combobox", { name: "删哪些消息" })).toBeNull();
  });

  it("附件上限不能低于用量，可单独扩容、恢复默认并回焦", async () => {
    const user = userEvent.setup();
    const local = fakeLocal({
      setAttachmentQuota: vi.fn(async (_room: string, bytes: number | null) => ({
        ...storage,
        attachmentQuotaBytes: bytes ?? storage.attachmentQuotaBytes,
      })),
      previewAttachments: vi.fn(async () => attachmentPreview(30, 0)),
    });
    render(
      <RoomStorageSection local={local} roomId="zai" roomCreatedAt={createdAt} username="rd" />,
    );
    const trigger = await screen.findByRole("button", { name: "管理空间" });
    await user.click(trigger);
    const input = await screen.findByRole("spinbutton", { name: "本房间上限" });
    const save = screen.getByRole("button", { name: "保存上限" });
    expect((screen.getByRole("button", { name: "清理附件…" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await user.clear(input);
    await user.type(input, "899");
    expect(screen.getByRole("alert").textContent).toBe("不能低于当前用量");
    expect((save as HTMLButtonElement).disabled).toBe(true);
    await user.clear(input);
    await user.type(input, "2048");
    await user.click(save);
    expect(local.setAttachmentQuota).toHaveBeenCalledWith("zai", 2 * 1024 ** 3, createdAt);
    expect(await screen.findByText(/附件 900.0 MB \/ 2.0 GB/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /恢复默认上限/ }));
    expect(local.setAttachmentQuota).toHaveBeenLastCalledWith("zai", null, createdAt);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(local.setRoomRetention).not.toHaveBeenCalled();
  });

  it.each(["用量", "预览"])("%s加载失败，回车重试成功后 Esc 仍能关闭并回焦", async (failure) => {
    const user = userEvent.setup();
    const roomStorage = vi.fn(async () => storage);
    const previewAttachments = vi.fn(async () => attachmentPreview(30, 3));
    if (failure === "用量") roomStorage.mockRejectedValueOnce(new Error("503"));
    else previewAttachments.mockRejectedValueOnce(new Error("503"));
    const local = fakeLocal({ roomStorage, previewAttachments });
    render(<AttachmentStorageButton local={local} roomId="zai" roomCreatedAt={createdAt} />);
    const trigger = screen.getByRole("button", { name: "管理空间" });
    await user.click(trigger);
    const retry = await screen.findByRole("button", { name: "重试" });
    retry.focus();
    await user.keyboard("{Enter}");
    await screen.findByText(/3 个附件，可释放/);
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("从设置连续保存只写一次，关窗后结果仍同步到本房间队列，重开时旧读取不覆盖新上限", async () => {
    const user = userEvent.setup();
    let finish!: (value: RoomStorage) => void;
    let finishRead!: (value: RoomStorage) => void;
    const save = new Promise<RoomStorage>((resolve) => {
      finish = resolve;
    });
    const oldRead = new Promise<RoomStorage>((resolve) => {
      finishRead = resolve;
    });
    const roomStorage = vi.fn(async () => storage);
    const local = fakeLocal({
      roomStorage,
      previewAttachments: vi.fn(async () => attachmentPreview(30, 3)),
      setAttachmentQuota: vi.fn(() => save),
    });
    const update = vi.fn();
    const other = vi.fn();
    render(
      <>
        <RoomStorageSection local={local} roomId="zai" roomCreatedAt={createdAt} username="rd" />
        <AttachmentQuotaNotice
          local={local}
          roomId="zai"
          roomCreatedAt={createdAt}
          items={[]}
          updateQuota={update}
        />
        <AttachmentQuotaNotice
          local={local}
          roomId="other"
          roomCreatedAt={createdAt}
          items={[]}
          updateQuota={other}
        />
      </>,
    );
    const trigger = await screen.findByRole("button", { name: "管理空间" });
    await user.click(trigger);
    const input = await screen.findByRole("spinbutton", { name: "本房间上限" });
    await user.clear(input);
    await user.type(input, "2048");
    const button = screen.getByRole("button", { name: "保存上限" });
    act(() => {
      button.click();
      button.click();
      button.click();
    });
    expect(local.setAttachmentQuota).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    roomStorage.mockReturnValueOnce(oldRead);
    await user.click(trigger);
    await act(async () => finish({ ...storage, attachmentQuotaBytes: 2 * 1024 ** 3 }));
    await act(async () => finishRead(storage));
    expect(update).toHaveBeenCalledWith(storage.attachmentBytes, 2 * 1024 ** 3);
    expect(other).not.toHaveBeenCalled();
    expect((screen.getByRole("spinbutton") as HTMLInputElement).value).toBe("2048");
    expect(screen.getByText(/附件 900.0 MB \/ 2.0 GB/)).toBeTruthy();
  });

  it("重开后再次保存，第一笔响应晚到不回退用量", async () => {
    const user = userEvent.setup();
    let finish!: (value: RoomStorage) => void;
    const late = new Promise<RoomStorage>((resolve) => {
      finish = resolve;
    });
    const first = { ...storage, attachmentQuotaBytes: 2 * 1024 ** 3 };
    const latest = { ...storage, attachmentQuotaBytes: 3 * 1024 ** 3 };
    const local = fakeLocal({
      roomStorage: vi
        .fn()
        .mockResolvedValueOnce(storage)
        .mockResolvedValueOnce(first)
        .mockResolvedValue(latest),
      previewAttachments: vi.fn(async () => attachmentPreview(30, 0)),
      setAttachmentQuota: vi.fn().mockReturnValueOnce(late).mockResolvedValueOnce(latest),
    });
    render(<AttachmentStorageButton local={local} roomId="zai" roomCreatedAt={createdAt} />);
    const trigger = screen.getByRole("button", { name: "管理空间" });
    for (const value of ["2048", "3072"]) {
      await user.click(trigger);
      const input = await screen.findByRole("spinbutton");
      await user.clear(input);
      await user.type(input, value);
      await user.click(screen.getByRole("button", { name: "保存上限" }));
      if (value === "2048") await user.keyboard("{Escape}");
    }
    expect(await screen.findByText(/已用 900.0 MB \/ 3.0 GB/)).toBeTruthy();
    await act(async () => finish(first));
    expect((screen.getByRole("spinbutton") as HTMLInputElement).value).toBe("3072");
  });

  it("忽略过期预览，取消不删除，确认只提交这批附件；预览失效会重算", async () => {
    const user = userEvent.setup();
    let resolve!: (result: RoomAttachmentPreview) => void;
    const late = new Promise<RoomAttachmentPreview>((done) => {
      resolve = done;
    });
    const roomStorage = vi.fn(async () => storage);
    const local = fakeLocal({
      roomStorage,
      previewAttachments: vi.fn(async (_room: string, scope: RoomAttachmentPruneScope) =>
        "days" in scope && scope.days === 30 ? late : attachmentPreview(scope, 3),
      ),
      pruneAttachments: vi
        .fn()
        .mockRejectedValueOnce(new Error("可清理的附件已变化，请重新预览。"))
        .mockResolvedValueOnce({ ...storage, attachmentBytes: 0 }),
    });
    render(
      <RoomStorageSection local={local} roomId="zai" roomCreatedAt={createdAt} username="rd" />,
    );
    const trigger = await screen.findByRole("button", { name: "管理空间" });
    await user.click(trigger);
    const select = await screen.findByRole("combobox", { name: "清理范围" });
    await user.click(select);
    await user.click(await screen.findByRole("option", { name: "7 天以前" }));
    resolve(attachmentPreview(30, 100));
    expect(await screen.findByText(/3 个附件，可释放/)).toBeTruthy();
    const clear = screen.getByRole("button", { name: "清理附件…" });
    await user.click(clear);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("清理 #zai 中 7 天前的附件？");
    expect(dialog.textContent).toContain("所有消息正文保留");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(local.pruneAttachments).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(clear);
    roomStorage.mockResolvedValueOnce({ ...storage, attachmentBytes: 512 * 1024 });
    for (let i = 0; i < 2; i++) {
      await user.pointer({
        target: clear,
        coords: { clientX: 190, clientY: 240 },
        keys: "[MouseLeft]",
      });
      const confirm = await screen.findByRole("button", { name: "永久清理附件" });
      // 连点打开位置不会误删。确认按钮位于另一处，按实际点击位置分开模拟。
      await user.pointer({
        target: confirm,
        coords: { clientX: 160, clientY: 180 },
        keys: "[MouseLeft]",
      });
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      if (!i) {
        expect(await screen.findByText(/请重新预览/)).toBeTruthy();
        expect(await screen.findByText("已用 512 KB / 1.0 GB")).toBeTruthy();
        expect(local.previewAttachments).toHaveBeenCalledTimes(3);
      }
    }
    const { before, revision } = attachmentPreview(7, 3);
    expect(local.pruneAttachments).toHaveBeenLastCalledWith("zai", {
      days: 7,
      before,
      revision,
      expectedCreatedAt: createdAt,
    });
    expect(await screen.findByText(/已清理 3 个附件/)).toBeTruthy();
    expect(local.pruneRoom).not.toHaveBeenCalled();
    expect(local.setRoomRetention).not.toHaveBeenCalled();
    await user.click(document.querySelector(".app-dialog-scrim")!);
    expect(document.activeElement).toBe(trigger);
  });

  it("支持今天以前、昨天以前、全部附件和自定义天/小时清理，非法输入禁点且过期响应不覆盖", async () => {
    const user = userEvent.setup();
    let resolveSlow!: (result: RoomAttachmentPreview) => void;
    const slowDays = new Promise<RoomAttachmentPreview>((done) => {
      resolveSlow = done;
    });
    const previewAttachments = vi.fn(async (_room: string, scope: RoomAttachmentPruneScope) => {
      if ("days" in scope && scope.days === 3) return slowDays;
      if ("before" in scope) return attachmentPreview(scope, 4, { skipped: 1 });
      if ("days" in scope && scope.days === 0) return attachmentPreview(scope, 9);
      if ("hours" in scope) return attachmentPreview(scope, 2);
      return attachmentPreview(scope, 5);
    });
    const pruneAttachments = vi.fn(async () => ({ ...storage, attachmentBytes: 0 }));
    const local = fakeLocal({ previewAttachments, pruneAttachments });
    render(<AttachmentStorageButton local={local} roomId="zai" roomCreatedAt={createdAt} />);
    const trigger = screen.getByRole("button", { name: "管理空间" });
    await user.click(trigger);
    const range = await screen.findByRole("combobox", { name: "清理范围" });
    await screen.findByText(/5 个附件，可释放/);

    // 1. 今天以前：发送本地今日 00:00 的 ISO 截止时间
    await user.click(range);
    await user.click(await screen.findByRole("option", { name: "今天以前" }));
    await waitFor(() => {
      const lastScope = previewAttachments.mock.calls.at(-1)?.[1];
      expect(lastScope && "before" in lastScope).toBe(true);
    });
    const todayScope = previewAttachments.mock.calls.at(-1)![1] as { before: string };
    const todayMidnight = new Date(todayScope.before);
    expect([
      todayMidnight.getHours(),
      todayMidnight.getMinutes(),
      todayMidnight.getSeconds(),
    ]).toEqual([0, 0, 0]);
    expect(await screen.findByText(/今天.*以前：4 个附件，可释放.*另有 1 个仍在使用/)).toBeTruthy();
    await user.pointer({
      target: screen.getByRole("button", { name: "清理附件…" }),
      coords: { clientX: 190, clientY: 240 },
      keys: "[MouseLeft]",
    });
    const todayDialog = await screen.findByRole("alertdialog");
    expect(todayDialog.textContent).toMatch(/清理 #zai 今天 .* 以前的附件？/);
    await user.pointer({
      target: within(todayDialog).getByRole("button", { name: "永久清理附件" }),
      coords: { clientX: 160, clientY: 180 },
      keys: "[MouseLeft]",
    });
    await waitFor(() => expect(pruneAttachments).toHaveBeenCalledTimes(1));
    expect(pruneAttachments).toHaveBeenLastCalledWith("zai", {
      before: todayScope.before,
      revision: "a".repeat(64),
      expectedCreatedAt: createdAt,
    });

    // 2. 昨天以前：发送本地昨日 00:00 的 ISO 截止时间（比今天 00:00 早 1 个自然日）
    await user.click(range);
    await user.click(await screen.findByRole("option", { name: "昨天以前" }));
    await waitFor(() => {
      const lastScope = previewAttachments.mock.calls.at(-1)?.[1];
      expect(lastScope && "before" in lastScope && lastScope.before !== todayScope.before).toBe(
        true,
      );
    });
    const yesterdayScope = previewAttachments.mock.calls.at(-1)![1] as { before: string };
    const yesterdayMidnight = new Date(yesterdayScope.before);
    expect([
      yesterdayMidnight.getHours(),
      yesterdayMidnight.getMinutes(),
      yesterdayMidnight.getSeconds(),
    ]).toEqual([0, 0, 0]);
    expect(yesterdayMidnight.getTime()).toBeLessThan(todayMidnight.getTime());
    expect(await screen.findByText(/昨天.*以前：4 个附件，可释放.*另有 1 个仍在使用/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "清理附件…" }));
    expect((await screen.findByRole("alertdialog")).textContent).toMatch(
      /清理 #zai 昨天 .* 以前的附件？/,
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    // 3. 全部附件：发送 days: 0
    await user.click(range);
    await user.click(await screen.findByRole("option", { name: "全部附件" }));
    expect(await screen.findByText(/9 个附件，可释放/)).toBeTruthy();
    expect(previewAttachments).toHaveBeenLastCalledWith("zai", { days: 0 }, createdAt);
    await user.click(screen.getByRole("button", { name: "清理附件…" }));
    expect((await screen.findByRole("alertdialog")).textContent).toContain(
      "清理 #zai 中的全部附件？",
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    // 4. 自定义…：默认 3 天前（暂未返回），切到小时前，旧的 3 天前响应晚到不得覆盖
    await user.click(range);
    await user.click(await screen.findByRole("option", { name: "自定义…" }));
    const duration = await screen.findByRole("spinbutton", { name: "自定义时长" });
    const unit = screen.getByRole("combobox", { name: "时长单位" });
    expect((duration as HTMLInputElement).value).toBe("3");
    await user.click(unit);
    await user.click(await screen.findByRole("option", { name: "小时前" }));
    resolveSlow(attachmentPreview({ days: 3 }, 99));
    expect(await screen.findByText(/2 个附件，可释放/)).toBeTruthy();
    expect(previewAttachments).toHaveBeenLastCalledWith("zai", { hours: 3 }, createdAt);

    // 5. 非法输入（0 和超出 720 小时）：标红提示、按钮禁用、不发请求
    const callsBeforeInvalid = previewAttachments.mock.calls.length;
    await user.clear(duration);
    await user.type(duration, "0");
    expect(screen.getByRole("alert").textContent).toBe("填 1 到 720 之间的小时数");
    expect((screen.getByRole("button", { name: "清理附件…" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await user.clear(duration);
    await user.type(duration, "721");
    expect(screen.getByRole("alert").textContent).toBe("填 1 到 720 之间的小时数");
    await new Promise((done) => setTimeout(done, 260));
    expect(previewAttachments.mock.calls.length).toBe(callsBeforeInvalid);

    // 6. 填合法小时数 6，确认清理提交 hours: 6
    await user.clear(duration);
    await user.type(duration, "6");
    await waitFor(() =>
      expect(previewAttachments).toHaveBeenLastCalledWith("zai", { hours: 6 }, createdAt),
    );
    await user.pointer({
      target: screen.getByRole("button", { name: "清理附件…" }),
      coords: { clientX: 190, clientY: 240 },
      keys: "[MouseLeft]",
    });
    const hourDialog = await screen.findByRole("alertdialog");
    expect(hourDialog.textContent).toContain("清理 #zai 中 6 小时前的附件？");
    await user.pointer({
      target: within(hourDialog).getByRole("button", { name: "永久清理附件" }),
      coords: { clientX: 160, clientY: 180 },
      keys: "[MouseLeft]",
    });
    await waitFor(() => expect(pruneAttachments).toHaveBeenCalledTimes(2));
    expect(pruneAttachments).toHaveBeenLastCalledWith("zai", {
      hours: 6,
      before: "2026-11-05T00:00:00.000Z",
      revision: "a".repeat(64),
      expectedCreatedAt: createdAt,
    });

    // 7. 切回天前并改为 1 天，确认按 days: 1 预览
    await user.click(unit);
    await user.click(await screen.findByRole("option", { name: "天前" }));
    await user.clear(duration);
    await user.type(duration, "1");
    await waitFor(() =>
      expect(previewAttachments).toHaveBeenLastCalledWith("zai", { days: 1 }, createdAt),
    );

    // 8. 切回预设 7 天以前，自定义输入框收起
    await user.click(range);
    await user.click(await screen.findByRole("option", { name: "7 天以前" }));
    expect(screen.queryByRole("spinbutton", { name: "自定义时长" })).toBeNull();
    expect(previewAttachments).toHaveBeenLastCalledWith("zai", { days: 7 }, createdAt);

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("改短了先说会删多少，确认后才保存；取消就不改", async () => {
    const user = userEvent.setup();
    const local = fakeLocal();
    render(
      <RoomStorageSection local={local} roomId="zai" roomCreatedAt={createdAt} username="rd" />,
    );
    const select = await screen.findByRole("combobox", { name: "消息保留" });
    await user.click(select);
    await user.click(await screen.findByRole("option", { name: /保留 30 天/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("改成保留 30 天？");
    expect(dialog.textContent).toContain("现在就会删掉 120 条消息、3 个附件（约 5.0 MB）");
    expect(dialog.textContent).toContain("附件跟着删，产物里也就没有了。");
    expect(local.roomPrunePreview).toHaveBeenCalledWith("zai", {
      days: 30,
      scope: "all",
      expectedCreatedAt: createdAt,
    });
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(local.setRoomRetention).not.toHaveBeenCalled();

    await user.click(select);
    await user.click(await screen.findByRole("option", { name: /保留 30 天/ }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "删除并保存" }),
    );
    await waitFor(() =>
      expect(local.setRoomRetention).toHaveBeenCalledWith(
        "zai",
        { days: 30, scope: "all" },
        createdAt,
      ),
    );
    // 改成有期限以后显示「删哪些」
    expect(await screen.findByRole("combobox", { name: "删哪些消息" })).toBeTruthy();
  });

  it("没有要删的就直接保存，不弹确认", async () => {
    const user = userEvent.setup();
    const local = fakeLocal({
      roomPrunePreview: vi.fn(async () => preview(0)),
    } as Partial<LocalAgentsState>);
    render(
      <RoomStorageSection local={local} roomId="zai" roomCreatedAt={createdAt} username="rd" />,
    );
    await user.click(await screen.findByRole("combobox", { name: "消息保留" }));
    await user.click(await screen.findByRole("option", { name: /保留 180 天/ }));
    await waitFor(() =>
      expect(local.setRoomRetention).toHaveBeenCalledWith(
        "zai",
        { days: 180, scope: "all" },
        createdAt,
      ),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("手动删：预览会删多少，删完说腾出多少、焦点回到按钮；Esc 收起", async () => {
    const user = userEvent.setup();
    const local = fakeLocal();
    render(
      <RoomStorageSection local={local} roomId="zai" roomCreatedAt={createdAt} username="rd" />,
    );
    const trigger = await screen.findByRole("button", { name: "删除旧消息…" });
    await user.click(trigger);
    const panel = screen.getByRole("group", { name: "删除多久以前的消息" });
    await waitFor(() =>
      expect(panel.textContent).toContain(
        "会删掉 120 条消息、3 个附件（约 5.0 MB），删了找不回来。附件跟着删，产物里也就没有了。",
      ),
    );
    expect(panel.textContent).toContain("另有 2 条还用得着，先留着。");
    expect(local.roomPrunePreview).toHaveBeenLastCalledWith("zai", {
      days: 30,
      scope: "all",
      expectedCreatedAt: createdAt,
    });

    // 填错了：不预览、不能删
    const days = within(panel).getByRole("spinbutton");
    await user.clear(days);
    await user.type(days, "0");
    expect(panel.textContent).toContain("填 1 到 3650 之间的天数");
    expect(
      (within(panel).getByRole("button", { name: "删除" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.clear(days);
    await user.type(days, "7");
    await waitFor(() =>
      expect(local.roomPrunePreview).toHaveBeenLastCalledWith("zai", {
        days: 7,
        scope: "all",
        expectedCreatedAt: createdAt,
      }),
    );

    await user.click(await within(panel).findByRole("button", { name: "删除 120 条" }));
    await waitFor(() =>
      expect(local.pruneRoom).toHaveBeenCalledWith("zai", {
        username: "rd",
        days: 7,
        scope: "all",
        before: "2026-11-05T00:00:00.000Z",
        expectedCreatedAt: createdAt,
      }),
    );
    expect(await screen.findByText("删掉了 120 条消息，腾出 6.0 MB。")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "删除多久以前的消息" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    // 再打开，按 Esc 收起
    await user.click(trigger);
    within(screen.getByRole("group", { name: "删除多久以前的消息" }))
      .getByRole("spinbutton")
      .focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("group", { name: "删除多久以前的消息" })).toBeNull();
  });

  const roomChanged = () => Object.assign(new Error("房间不存在"), { code: "ROOM_CHANGED" });
  const rejectChanged = () => vi.fn().mockRejectedValue(roomChanged());

  it.each(["读占用", "改保留", "改保留的预览", "删消息的预览", "删消息"] as const)(
    "原房间已删除或重建：%s被拒时停用房间设置，不写成可重试的报错",
    async (step) => {
      const user = userEvent.setup();
      const onRoomChanged = vi.fn();
      const local = fakeLocal(
        step === "读占用"
          ? { roomStorage: rejectChanged() }
          : step === "改保留"
            ? { setRoomRetention: rejectChanged() }
            : step === "删消息"
              ? { pruneRoom: rejectChanged() }
              : { roomPrunePreview: rejectChanged() },
      );
      render(
        <RoomStorageSection
          local={local}
          roomId="zai"
          roomCreatedAt={createdAt}
          onRoomChanged={onRoomChanged}
          username="rd"
        />,
      );
      if (step.startsWith("改保留")) {
        await user.click(await screen.findByRole("combobox", { name: "消息保留" }));
        await user.click(await screen.findByRole("option", { name: /保留 7 天/ }));
        if (step === "改保留")
          await user.click(await screen.findByRole("button", { name: "删除并保存" }));
      } else if (step.startsWith("删消息")) {
        await user.click(await screen.findByRole("button", { name: "删除旧消息…" }));
        if (step === "删消息")
          await user.click(await screen.findByRole("button", { name: "删除 120 条" }));
      }
      await waitFor(() => expect(onRoomChanged).toHaveBeenCalled());
      expect(local.roomStorage).toHaveBeenCalledWith("zai", createdAt);
      expect(screen.queryByText("房间不存在")).toBeNull();
    },
  );

  it.each(["读占用", "保存上限", "清理预览", "清理附件", "滚动清理"] as const)(
    "原房间已删除或重建：附件空间的%s被拒时只留说明，不再给操作",
    async (step) => {
      const user = userEvent.setup();
      const onRoomChanged = vi.fn();
      const local = fakeLocal({
        previewAttachments:
          step === "清理预览" ? rejectChanged() : vi.fn(async () => attachmentPreview(30, 3)),
        setAttachmentQuota: rejectChanged(),
        setAttachmentRolling: rejectChanged(),
        pruneAttachments: rejectChanged(),
        roomStorage:
          step === "读占用"
            ? rejectChanged()
            : vi.fn(async () => ({ ...storage, attachmentRolling: false })),
      });
      render(
        <AttachmentStorageButton
          local={local}
          roomId="zai"
          roomCreatedAt={createdAt}
          onRoomChanged={onRoomChanged}
        />,
      );
      await user.click(screen.getByRole("button", { name: "管理空间" }));
      const dialog = await screen.findByRole("dialog");
      if (step === "保存上限") {
        const input = await screen.findByRole("spinbutton", { name: "本房间上限" });
        await user.clear(input);
        await user.type(input, "2048");
        await user.click(screen.getByRole("button", { name: "保存上限" }));
      }
      if (step === "清理附件") {
        await screen.findByText(/3 个附件，可释放/);
        await user.click(screen.getByRole("button", { name: "清理附件…" }));
        await user.pointer({
          target: await screen.findByRole("button", { name: "永久清理附件" }),
          coords: { clientX: 160, clientY: 180 },
          keys: "[MouseLeft]",
        });
      }
      if (step === "滚动清理") {
        const box = await screen.findByRole("checkbox", { name: "空间不足时滚动清理" });
        await user.click(box);
        await user.pointer({
          target: await screen.findByRole("button", { name: "开启滚动清理" }),
          coords: { clientX: 160, clientY: 180 },
          keys: "[MouseLeft]",
        });
      }
      await waitFor(() =>
        expect(within(dialog).getByRole("alert").textContent).toContain("原房间已删除或重建"),
      );
      expect(onRoomChanged).toHaveBeenCalled();
      expect(within(dialog).queryByRole("button", { name: /保存|清理|重试/ })).toBeNull();
    },
  );

  it("默认只留 30 天；升级前就有的房间写着哪天开始清理", async () => {
    const user = userEvent.setup();
    const startsAt = new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString();
    const local = fakeLocal({
      roomStorage: vi.fn(async () => ({
        ...storage,
        retention: { days: 30, scope: "all" } as const,
        custom: false,
        startsAt,
      })),
    } as Partial<LocalAgentsState>);
    render(
      <RoomStorageSection local={local} roomId="zai" roomCreatedAt={createdAt} username="rd" />,
    );
    expect(await screen.findByText(/^(\d+年)?\d+月\d+日开始清理，之前一条不删。$/)).toBeTruthy();
    // 绑了群的房间默认也是全部消息，可以改成只删群里同步来的
    expect(screen.getByRole("combobox", { name: "删哪些消息" }).textContent).toContain("全部消息");
    await user.click(screen.getByRole("combobox", { name: "消息保留" }));
    expect((await screen.findByRole("option", { name: /保留 30 天/ })).textContent).toContain(
      "默认",
    );
    expect(screen.getByRole("option", { name: /永久保留/ }).textContent).not.toContain("默认");
  });

  it("不是房主（只读设备）：控件都不能用", async () => {
    render(
      <RoomStorageSection
        local={fakeLocal({ canManage: false, ownerAccess: false })}
        roomId="zai"
        roomCreatedAt={createdAt}
        username="rd"
      />,
    );
    const trigger = await screen.findByRole("button", { name: "删除旧消息…" });
    expect((trigger as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("自动删暂停、本机 Agent 关着", () => {
  it("存的设置无法识别、房间里还没发出清理提示：写明暂不清理", async () => {
    const held = (hold: RoomStorage["hold"]) =>
      fakeLocal({
        roomStorage: vi.fn(async () => ({ ...storage, hold })),
      } as Partial<LocalAgentsState>);
    render(
      <RoomStorageSection
        local={held("unrecognized")}
        roomId="zai"
        roomCreatedAt={createdAt}
        username="rd"
      />,
    );
    expect(await screen.findByText(/存的设置无法识别（可能是新版本改的），暂不清理/)).toBeTruthy();
    cleanup();
    render(
      <RoomStorageSection
        local={held("notice")}
        roomId="zai"
        roomCreatedAt={createdAt}
        username="rd"
      />,
    );
    expect(await screen.findByText("房间里还没发出清理提示，暂不清理。")).toBeTruthy();
  });

  it("本机 Agent 关着（--no-local-agents）但确认过是房主：消息保留和数据占用照样能用", async () => {
    const user = userEvent.setup();
    const local = fakeLocal({ enabled: false, canManage: false, ownerAccess: true });
    render(
      <RoomStorageSection local={local} roomId="zai" roomCreatedAt={createdAt} username="rd" />,
    );
    const select = await screen.findByRole("combobox", { name: "消息保留" });
    expect((select as HTMLButtonElement).disabled).toBe(false);
    await user.click(select);
    await user.click(await screen.findByRole("option", { name: /保留 180 天/ }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "删除并保存" }),
    );
    await waitFor(() =>
      expect(local.setRoomRetention).toHaveBeenCalledWith(
        "zai",
        { days: 180, scope: "all" },
        createdAt,
      ),
    );
    cleanup();
    render(<DataUsageSettingsGroup local={local} />);
    expect(await screen.findByText(/都存在 \/Users\/me\/hive\/data/)).toBeTruthy();
  });
});

describe("设置里的数据占用", () => {
  const usage = (compact?: NonNullable<DataUsage["database"]["compact"]>): DataUsage => ({
    dir: "/Users/me/hive/data",
    database: { bytes: 2 * 1024 ** 3, freeBytes: 0, ...(compact ? { compact } : {}) },
    attachments: { bytes: 0, files: 0 },
    logs: { bytes: 0 },
    other: { bytes: 0 },
    total: 2 * 1024 ** 3,
    rooms: [],
  });

  it("老库没自动整理：说明要停几秒、要多少空间，确认后整理；整理完按钮收起", async () => {
    const user = userEvent.setup();
    const compactDatabase = vi.fn(async () => usage());
    const local = fakeLocal({
      dataUsage: vi.fn(async () =>
        usage({ seconds: 41, requiredBytes: 5 * 1024 ** 3, availableBytes: 80 * 1024 ** 3 }),
      ),
      compactDatabase,
    } as Partial<LocalAgentsState>);
    render(<DataUsageSettingsGroup local={local} />);
    expect(await screen.findByText(/整理时 Hive 暂停约 41 秒，要 5\.0 GB 空余空间/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "整理数据库" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("整理时 Hive 会暂停约 41 秒");
    await user.click(within(dialog).getByRole("button", { name: "整理" }));
    await waitFor(() => expect(compactDatabase).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("button", { name: "整理数据库" })).toBeNull());
  });

  it("磁盘不够不让点；上次整理失败、做到一半被关掉的写出原因", async () => {
    const local = (compact: NonNullable<DataUsage["database"]["compact"]>) =>
      fakeLocal({ dataUsage: vi.fn(async () => usage(compact)) } as Partial<LocalAgentsState>);
    render(
      <DataUsageSettingsGroup
        local={local({
          seconds: 41,
          requiredBytes: 5 * 1024 ** 3,
          availableBytes: 1024 ** 3,
          error: { at: new Date().toISOString(), message: "database or disk is full" },
        })}
      />,
    );
    expect(await screen.findByText(/整理要 5\.0 GB 空余空间，现在只有 1\.0 GB/)).toBeTruthy();
    expect(screen.getByText("上次整理没成功：database or disk is full")).toBeTruthy();
    expect((screen.getByRole("button", { name: "整理数据库" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    cleanup();
    render(
      <DataUsageSettingsGroup
        local={local({
          seconds: 41,
          requiredBytes: 5 * 1024 ** 3,
          error: { at: new Date().toISOString(), message: "", interrupted: true },
        })}
      />,
    );
    expect(await screen.findByText("上次整理到一半 Hive 被关掉了，不会再自动整理。")).toBeTruthy();
  });

  it("数据库、附件、日志、其他各多大，占地方多的房间", async () => {
    render(<DataUsageSettingsGroup local={fakeLocal()} />);
    expect(await screen.findByText(/都存在 \/Users\/me\/hive\/data，共 1\.1 GB/)).toBeTruthy();
    expect(screen.getByText("129.0 MB")).toBeTruthy();
    expect(screen.getByText(/其中 12\.0 MB 是删掉后空出来的/)).toBeTruthy();
    expect(screen.getByText("975.0 MB")).toBeTruthy();
    expect(screen.getByText("2983 个文件".replace("2983", (2983).toLocaleString()))).toBeTruthy();
    expect(
      screen.getByText(/4,823 条消息，附件 683\.0 MB|4823 条消息，附件 683\.0 MB/),
    ).toBeTruthy();
  });
});

describe("回到缓存过的房间", () => {
  const message = (seq: number): ChatMessage =>
    ({ id: `m${seq}`, seq, roomId: "zai", content: String(seq) }) as ChatMessage;

  it("快照那一段里没有的（离开时被删了）不留着，更早的照旧", () => {
    const cached = [1, 2, 5, 6, 7].map(message);
    const after = (messages: ChatMessage[]) =>
      addSnapshot({ messages: cached, gaps: NO_GAPS, unchecked: [] }, { messages }, 7).history;
    expect(after([5, 7, 8].map(message)).messages.map((item) => item.seq)).toEqual([1, 2, 5, 7, 8]);
    expect(after([]).messages).toEqual(cached);
  });
});
