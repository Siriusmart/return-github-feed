// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, useState, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoomDeletePreview, RoomSummary } from "@superhive/protocol";
import { AgentRoomSettings } from "./agent-room-scope";
import { RoomDialog } from "./room-dialog";
import { AUTO_LEAD } from "./lead-agent";
import { createRoomStorageUpdates, type LocalAgentsState } from "./local-agents";

const room: RoomSummary = {
  id: "product",
  name: "产品群",
  createdAt: new Date(0).toISOString(),
  onlineCount: 1,
  latestSeq: 0,
  leadMode: "auto",
};
const connectionId = "11111111-1111-4111-8111-111111111111";

function dialogProps(
  overrides: Partial<ComponentProps<typeof RoomDialog>> = {},
): ComponentProps<typeof RoomDialog> {
  const noop = () => undefined;
  return {
    agentAvatarByName: new Map(),
    archiveConfirmOpen: false,
    authToken: "t",
    serverBase: "",
    clearConfirmOpen: false,
    clearRoom: async () => undefined,
    clearWhiteboard: false,
    closeRoomDialog: noop,
    currentRoomId: "product",
    deleteConfirmOpen: false,
    deleteRoom: async () => undefined,
    isOwner: true,
    leadCandidates: () => [],
    local: { enabled: false } as LocalAgentsState,
    roomDialog: { mode: "manage", room },
    roomDialogBusy: false,
    roomDialogCloseRef: createRef(),
    roomDialogError: undefined,
    roomDialogId: room.id,
    roomDialogLead: AUTO_LEAD,
    roomDialogName: room.name,
    roomDialogRef: createRef(),
    roomDialogWorkspace: "",
    setArchiveConfirmOpen: noop,
    setClearConfirmOpen: noop,
    setClearWhiteboard: noop,
    setDeleteConfirmOpen: noop,
    setRoomArchived: async () => undefined,
    setRoomDialogId: noop,
    setRoomDialogLead: noop,
    setRoomDialogName: noop,
    setRoomDialogWorkspace: noop,
    submitCreateRoom: async () => undefined,
    submitRenameRoom: async () => undefined,
    ...overrides,
  };
}

function dialog(overrides: Partial<ComponentProps<typeof RoomDialog>> = {}) {
  return render(<RoomDialog {...dialogProps(overrides)} />);
}

describe("房间和 Agent 双向选择", () => {
  afterEach(cleanup);
  const agents = [
    { id: "all", name: "AllRooms" },
    { id: "one", name: "OnlyHere", roomScope: { mode: "selected", rooms: ["product"] } },
  ] as LocalAgentsState["agents"];

  it("创建时默认只勾选跟随新房间的 Agent，提交时只发送修改项", async () => {
    const user = userEvent.setup();
    const submit = vi.fn();
    function Fixture() {
      const [changes, setChanges] = useState<Record<string, boolean>>({});
      return (
        <RoomDialog
          {...dialogProps({
            roomDialog: { mode: "create" },
            local: { ownerAccess: true, agents } as LocalAgentsState,
            agentChanges: changes,
            setAgentChanges: setChanges,
            submitCreateRoom: async () => {
              submit(changes);
            },
          })}
        />
      );
    }
    render(<Fixture />);
    const all = screen.getByRole("checkbox", { name: "@AllRooms" }) as HTMLInputElement;
    const one = screen.getByRole("checkbox", { name: "@OnlyHere" }) as HTMLInputElement;
    expect(all.checked).toBe(true);
    expect(one.checked).toBe(false);
    await user.click(all);
    await user.click(one);
    await user.click(one);
    await user.click(document.querySelector('.room-dialog button[type="submit"]')!);
    expect(submit).toHaveBeenCalledWith({ all: false });
  });

  it("设置可只选当前房间，其他未归档房间可追加", async () => {
    const user = userEvent.setup();
    const save = vi.fn().mockResolvedValue(undefined);
    render(
      <AgentRoomSettings
        rooms={[
          room,
          { ...room, id: "dev", name: "开发" },
          { ...room, id: "old", name: "旧群", archivedAt: "2026-01-01" },
        ]}
        current={room.id}
        agent={agents[0]!}
        save={save}
      />,
    );
    await user.click(screen.getByRole("radio", { name: "指定房间" }));
    expect((screen.getByRole("checkbox", { name: /产品群/ }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect(screen.queryByText(/旧群/)).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: /开发/ }));
    await user.click(screen.getByRole("button", { name: "保存房间范围" }));
    expect(save).toHaveBeenCalledWith("all", { mode: "selected", rooms: ["product", "dev"] });
  });
});

describe("房间设置 → 自动清理已合入的任务目录", () => {
  const name = /自动清理已合入的任务目录/;
  const checkbox = () => screen.getByRole("checkbox", { name });
  function client() {
    // 飞书群和消息保留各自加载，测试只驱动任务目录接口。
    vi.stubGlobal("fetch", () => new Promise(() => undefined));
    const settings = new Map<string, boolean>();
    return {
      enabled: true,
      ownerAccess: true,
      canManage: true,
      roomStorage: () => new Promise(() => undefined),
      roomStorageUpdates: createRoomStorageUpdates(),
      worktrees: vi.fn(async (id: string) => ({
        worktrees: [],
        autoCleanup: settings.get(id) ?? false,
      })),
      configureWorktreeCleanup: vi.fn(async (id: string, enabled: boolean) => {
        settings.set(id, enabled);
      }),
    } as unknown as LocalAgentsState;
  }
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("编辑其他房间时只读写该房间，确认开启、直接关闭都不提交房间表单", async () => {
    const user = userEvent.setup();
    const local = client();
    const submitRenameRoom = vi.fn();
    dialog({ local, currentRoomId: "general", submitRenameRoom });
    await waitFor(() => expect(checkbox()).toHaveProperty("disabled", false));
    expect(local.worktrees).toHaveBeenCalledWith(room.id, { notice: true });
    await user.click(checkbox());
    const confirm = screen.getByRole("dialog", { name: "确认开启自动清理" });
    expect(checkbox()).toHaveProperty("checked", false);
    await user.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(local.configureWorktreeCleanup).not.toHaveBeenCalled();
    await user.click(checkbox());
    await user.click(screen.getByRole("button", { name: "开启" }));
    await waitFor(() => expect(checkbox()).toHaveProperty("checked", true));
    await user.click(checkbox());
    await waitFor(() => expect(checkbox()).toHaveProperty("checked", false));
    expect(vi.mocked(local.configureWorktreeCleanup).mock.calls).toEqual([
      [room.id, true, room.createdAt],
      [room.id, false, room.createdAt],
    ]);
    expect(submitRenameRoom).not.toHaveBeenCalled();
  });

  it.each(["再次点击开关", "长按 Esc"])("%s 后只取消确认，保留未保存的房间草稿", async (action) => {
    const user = userEvent.setup();
    const local = client();
    const closeRoomDialog = vi.fn();
    dialog({
      local,
      closeRoomDialog,
      roomDialogName: "未保存的名称",
      roomDialogWorkspace: "/draft",
    });
    await waitFor(() => expect(checkbox()).toHaveProperty("disabled", false));
    await user.click(checkbox());
    if (action === "再次点击开关") {
      await user.click(checkbox());
      expect(document.activeElement).toBe(checkbox());
    }
    const confirm = () => screen.queryByRole("dialog", { name: "确认开启自动清理" });
    expect(confirm()).toBeTruthy();
    const outer = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeRoomDialog();
    };
    window.addEventListener("keydown", outer);
    try {
      await user.keyboard("{Escape>}");
      if (action === "长按 Esc")
        fireEvent.keyDown(document.activeElement!, { key: "Escape", repeat: true });
      await user.keyboard("{/Escape}");
      expect(confirm()).toBeNull();
      expect(document.activeElement).toBe(checkbox());
      expect(closeRoomDialog).not.toHaveBeenCalled();
      expect(local.configureWorktreeCleanup).not.toHaveBeenCalled();
      expect(screen.getByDisplayValue("未保存的名称")).toBeTruthy();
      expect(screen.getByRole("textbox", { name: "工作区" })).toHaveProperty("value", "/draft");
      await user.keyboard("{Escape}");
      expect(closeRoomDialog).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", outer);
    }
  });

  it.each(["{Enter}", " "])(
    "工作区后用 Tab 聚焦开关，按 %j 只打开确认，Tab 和 Esc 不提交或关闭房间草稿",
    async (key) => {
      const user = userEvent.setup();
      const local = client();
      const submitRenameRoom = vi.fn();
      const closeRoomDialog = vi.fn();
      dialog({
        local,
        submitRenameRoom,
        closeRoomDialog,
        roomDialogName: "未保存的名称",
        roomDialogWorkspace: "/draft",
      });
      await waitFor(() => expect(checkbox()).toHaveProperty("disabled", false));
      const workspace = screen.getByRole("textbox", { name: "工作区" });
      workspace.focus();
      await user.tab();
      expect(document.activeElement).toBe(checkbox());
      await user.keyboard(key);
      expect(submitRenameRoom).not.toHaveBeenCalled();
      const confirm = within(screen.getByRole("dialog", { name: "确认开启自动清理" }));
      const enable = confirm.getByRole("button", { name: "开启" });
      const cancel = confirm.getByRole("button", { name: "取消" });
      expect(document.activeElement).toBe(enable);
      await user.tab();
      expect(document.activeElement).toBe(cancel);
      await user.tab({ shift: true });
      expect(document.activeElement).toBe(enable);
      await user.tab();
      // App 在 window 上监听 Esc 来关闭房间设置。
      const outer = (event: KeyboardEvent) => {
        if (event.key === "Escape") closeRoomDialog();
      };
      window.addEventListener("keydown", outer);
      try {
        await user.keyboard("{Escape}");
      } finally {
        window.removeEventListener("keydown", outer);
      }
      expect(screen.queryByRole("dialog", { name: "确认开启自动清理" })).toBeNull();
      expect(document.activeElement).toBe(checkbox());
      expect(workspace).toHaveProperty("value", "/draft");
      expect(screen.getByDisplayValue("未保存的名称")).toBeTruthy();
      expect(closeRoomDialog).not.toHaveBeenCalled();
      expect(submitRenameRoom).not.toHaveBeenCalled();
      expect(local.configureWorktreeCleanup).not.toHaveBeenCalled();
    },
  );

  it("新建房间和访客不读取开关，只读设备不能改动", async () => {
    const local = client();
    const { rerender } = dialog({ local, roomDialog: { mode: "create" } });
    expect(screen.queryByRole("checkbox", { name })).toBeNull();
    rerender(<RoomDialog {...dialogProps({ local, isOwner: false })} />);
    expect(screen.queryByRole("checkbox", { name })).toBeNull();
    expect(local.worktrees).not.toHaveBeenCalled();
    vi.mocked(local.worktrees).mockResolvedValue({ worktrees: [], autoCleanup: true });
    rerender(<RoomDialog {...dialogProps({ local: { ...local, canManage: false } })} />);
    await waitFor(() => expect(checkbox()).toHaveProperty("checked", true));
    expect(checkbox()).toHaveProperty("disabled", true);
    expect(local.configureWorktreeCleanup).not.toHaveBeenCalled();
  });

  it("换房后忽略原房间迟到的开关值", async () => {
    const local = client();
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(local.worktrees).mockImplementationOnce(async () => {
      await delayed;
      return { worktrees: [], autoCleanup: true };
    });
    const { rerender } = dialog({ local });
    const other = { ...room, id: "dev", name: "开发" };
    rerender(
      <RoomDialog {...dialogProps({ local, roomDialog: { mode: "manage", room: other } })} />,
    );
    await waitFor(() => expect(checkbox()).toHaveProperty("disabled", false));
    expect(local.worktrees).toHaveBeenLastCalledWith(other.id, { notice: true });
    await act(async () => {
      release();
      await delayed;
    });
    expect(checkbox()).toHaveProperty("checked", false);
    expect(local.configureWorktreeCleanup).not.toHaveBeenCalled();
  });

  it("读取失败后可重试，按服务端的值恢复，不触发保存", async () => {
    const local = client();
    vi.mocked(local.worktrees)
      .mockRejectedValueOnce(new Error("读取失败"))
      .mockResolvedValue({ worktrees: [], autoCleanup: true });
    const submitRenameRoom = vi.fn();
    dialog({ local, submitRenameRoom });
    await userEvent.click(await screen.findByRole("button", { name: "重试" }));
    await waitFor(() => expect(checkbox()).toHaveProperty("checked", true));
    expect(checkbox()).toHaveProperty("disabled", false);
    expect(local.configureWorktreeCleanup).not.toHaveBeenCalled();
    expect(submitRenameRoom).not.toHaveBeenCalled();
  });

  it("保存回执丢失且回读失败时禁用开关，重试只读不重复写", async () => {
    const local = client();
    const user = userEvent.setup();
    vi.mocked(local.worktrees)
      .mockResolvedValueOnce({ worktrees: [], autoCleanup: true })
      .mockRejectedValueOnce(new Error("网络中断"))
      .mockResolvedValue({ worktrees: [], autoCleanup: false });
    vi.mocked(local.configureWorktreeCleanup).mockRejectedValueOnce(new Error("保存响应丢失"));
    dialog({ local });
    await waitFor(() => expect(checkbox()).toHaveProperty("checked", true));
    await user.click(checkbox());
    await screen.findByText("网络中断");
    expect(checkbox()).toHaveProperty("disabled", true);
    expect(checkbox()).toHaveProperty("indeterminate", true);
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(checkbox()).toHaveProperty("disabled", false));
    expect(checkbox()).toHaveProperty("checked", false);
    expect(local.configureWorktreeCleanup).toHaveBeenCalledTimes(1);
  });
});

describe("房间设置 → 飞书群的「更新授权」", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function stubGroups() {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              groups: [],
              feishu: true,
              needsRescan: true,
              rescanConnectionId: connectionId,
            }),
          ),
      ),
    );
  }

  it("没改设置：直接去 IM 连接并定位到那个连接", async () => {
    stubGroups();
    const openImConnection = vi.fn();
    dialog({ openImConnection });
    await userEvent.click(await screen.findByRole("button", { name: "更新授权" }));
    expect(openImConnection).toHaveBeenCalledWith(connectionId);
  });

  it("改了还没保存：先问一声，取消就留在房间设置", async () => {
    stubGroups();
    const user = userEvent.setup();
    const openImConnection = vi.fn();
    dialog({ openImConnection, roomDialogName: "改过的名字" });
    await user.click(await screen.findByRole("button", { name: "更新授权" }));
    let confirm = await screen.findByRole("alertdialog", { name: "放弃没保存的修改？" });
    await user.click(within(confirm).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(openImConnection).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "更新授权" }));
    confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "放弃并前往" }));
    await waitFor(() => expect(openImConnection).toHaveBeenCalledWith(connectionId));
  });
});

describe("删除房间", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });
  const archived: RoomSummary = { ...room, archivedAt: new Date(0).toISOString() };
  const preview: RoomDeletePreview = {
    counts: {
      messages: 12,
      attachments: 0,
      invocations: 3,
      whiteboard: 0,
      todos: 0,
      schedules: 1,
      members: 4,
      invites: 0,
      imGroups: 1,
    },
    active: 1,
    worktrees: { moved: 1, released: 2, movedTo: { id: "proj", name: "项目" } },
    imConnections: { count: 1, movedTo: { id: "general", name: "general" } },
    mailboxes: {
      unlinked: 2,
      notifyOff: ["me@qq.com"],
      disconnected: ["a@163.com", "b@gmail.com"],
    },
  };
  const localState = (canManage = true) =>
    ({
      enabled: true,
      canManage,
      roomDeletePreview: async () => preview,
      worktrees: () => new Promise(() => undefined),
      // 「消息保留」那块自己去取占用：这里不关心，一直取不回来就不显示
      roomStorage: () => new Promise(() => undefined),
    }) as unknown as LocalAgentsState;

  /** 确认框的开合放在 App 的 state 里：这里用一个 state 代替 */
  function Harness(overrides: Partial<ComponentProps<typeof RoomDialog>>) {
    const [open, setOpen] = useState(false);
    return (
      <RoomDialog
        {...dialogProps({ roomDialog: { mode: "manage", room: archived }, ...overrides })}
        deleteConfirmOpen={open}
        setDeleteConfirmOpen={setOpen}
      />
    );
  }

  it("写清删什么、不动什么，输入房间名才能删；回车不会提交成「保存」", async () => {
    const user = userEvent.setup();
    const deleteRoom = vi.fn(async () => undefined);
    const submitRenameRoom = vi.fn(async () => undefined);
    render(
      <Harness local={localState()} deleteRoom={deleteRoom} submitRenameRoom={submitRenameRoom} />,
    );
    await user.click(screen.getByRole("button", { name: "删除房间" }));
    const confirm = screen.getByRole("alert");
    expect(within(confirm).getByText("彻底删除 # 产品群？")).toBeTruthy();
    expect(
      await within(confirm).findByText("12 条消息、3 次 Agent 调用、1 个定时任务、4 个成员"),
    ).toBeTruthy();
    expect(within(confirm).getByText("工作区目录、仓库和任务线里的代码")).toBeTruthy();
    expect(
      within(confirm)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "1 个任务还没结束，会先停下。",
      "绑定的 1 个 IM 群会解绑。",
      "默认发到这里的 IM 消息改发到 # general。",
      "1 个任务目录改登记到 # 项目。",
      "2 个任务目录只解除登记，目录和分支留着。",
      "邮箱 me@qq.com 的新邮件提醒发在这里，会改成不提醒。",
      "邮箱 a@163.com、b@gmail.com 只在这个房间可用，会断开，保存的授权码一起删除。",
      "2 个邮箱不再在这个房间可用。",
    ]);
    const remove = within(confirm).getByRole("button", { name: "彻底删除" });
    const input = within(confirm).getByLabelText("输入房间名「产品群」确认");
    expect((remove as HTMLButtonElement).disabled).toBe(true);
    await user.type(input, "product{Enter}");
    expect((remove as HTMLButtonElement).disabled).toBe(true);
    expect(deleteRoom).not.toHaveBeenCalled();
    expect(submitRenameRoom).not.toHaveBeenCalled();
    await user.clear(input);
    await user.type(input, " 产品群 {Enter}");
    expect(deleteRoom).toHaveBeenCalledWith(archived, " 产品群 ");
    expect(submitRenameRoom).not.toHaveBeenCalled();
    await user.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("alert")).toBeNull();
    const trigger = screen.getByRole("button", { name: "删除房间" });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    // 再点一次「删除房间」也能收起
    await user.click(trigger);
    expect(screen.getByRole("alert")).toBeTruthy();
    await user.click(trigger);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("统计没拉到：说明原因，删除按钮不可用", async () => {
    const user = userEvent.setup();
    const local = {
      ...localState(),
      roomDeletePreview: async () => {
        throw new Error("这是最后一个没归档的房间，不能删除。");
      },
    } as unknown as LocalAgentsState;
    render(<Harness local={local} />);
    await user.click(screen.getByRole("button", { name: "删除房间" }));
    expect(await screen.findByText("这是最后一个没归档的房间，不能删除。")).toBeTruthy();
    await user.type(screen.getByLabelText("输入房间名「产品群」确认"), "产品群");
    expect((screen.getByRole("button", { name: "彻底删除" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("没归档的房间也能直接删，和清空、归档的确认只开一个", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ groups: [], feishu: false }))),
    );
    const user = userEvent.setup();
    const deleteRoom = vi.fn(async () => undefined);
    const setClearConfirmOpen = vi.fn();
    const setArchiveConfirmOpen = vi.fn();
    render(
      <Harness
        roomDialog={{ mode: "manage", room }}
        local={localState()}
        deleteRoom={deleteRoom}
        setClearConfirmOpen={setClearConfirmOpen}
        setArchiveConfirmOpen={setArchiveConfirmOpen}
      />,
    );
    expect(screen.getByRole("button", { name: "归档房间" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "清空房间" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "删除房间" }));
    expect(setClearConfirmOpen).toHaveBeenLastCalledWith(false);
    expect(setArchiveConfirmOpen).toHaveBeenLastCalledWith(false);
    const confirm = screen.getByRole("alert");
    await within(confirm).findByText("12 条消息、3 次 Agent 调用、1 个定时任务、4 个成员");
    await user.type(within(confirm).getByLabelText("输入房间名「产品群」确认"), "产品群");
    await user.click(within(confirm).getByRole("button", { name: "彻底删除" }));
    expect(deleteRoom).toHaveBeenCalledWith(room, "产品群");
    // 改去归档：删除确认收起
    await user.click(screen.getByRole("button", { name: "归档房间" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(setArchiveConfirmOpen).toHaveBeenLastCalledWith(true);
  });

  it("默认房间不能删；只能查看的设备上删除按钮不可用；不是房主的看不到", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ groups: [], feishu: false }))),
    );
    const general: RoomSummary = { ...room, id: "general", name: "general" };
    const disabled = () =>
      (screen.getByRole("button", { name: "删除房间" }) as HTMLButtonElement).disabled;
    const { unmount } = render(
      <Harness roomDialog={{ mode: "manage", room: general }} local={localState()} />,
    );
    expect(disabled()).toBe(true);
    unmount();
    const viewer = render(<Harness local={localState(false)} />);
    expect(disabled()).toBe(true);
    viewer.unmount();
    render(<Harness roomDialog={{ mode: "manage", room }} local={localState()} />);
    expect(disabled()).toBe(false);
    cleanup();
    dialog({ local: { enabled: false } as LocalAgentsState });
    expect(screen.queryByRole("button", { name: "删除房间" })).toBeNull();
  });
});
