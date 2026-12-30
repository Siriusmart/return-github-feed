// @vitest-environment jsdom

import type { Participant } from "@superhive/protocol";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidePanel } from "./side-panel";

afterEach(cleanup);

function members(status: Participant["status"], ...names: string[]): Participant[] {
  return names.map((username) => ({
    id: username,
    roomId: "studio",
    username,
    type: username === "rd" ? "human" : "agent",
    status,
    joinedAt: "2026-12-29T00:00:00Z",
    lastSeenAt: "2026-12-29T00:00:00Z",
  }));
}

function setup() {
  type Props = ComponentProps<typeof SidePanel>;
  const actions = {
    openMemberMenu: vi.fn(),
    appendMention: vi.fn(),
    closeMobilePanel: vi.fn(),
    openAgentTask: vi.fn(),
    openAgentLatestMessage: vi.fn(),
    setInviteDialogOpen: vi.fn(),
  };
  const props: Props = {
    ...actions,
    studio: true,
    sidePanelTab: "members",
    mobilePanel: "members",
    currentRoomId: "studio",
    viewerId: "rd",
    isOwner: true,
    online: members("online", "rd", "Bee-1", "Bee-2", "Bee-3", "Wren", "Hana", "Leaf"),
    offline: members("offline", "Bee-4", "Bee-5", "Iris"),
    isRemovedMember: (m) => m.username === "Bee-5",
    agentTaskSummary: (name) => {
      if (name === "Bee-3") return { count: 1, seq: 12, attention: "等你回答" };
      if (name === "Bee-2") return { count: 1, seq: 10, status: "执行中" };
    },
    latestAgentMessageSeq: () => undefined,
    isLeadAgent: () => false,
    memberRecoveryActions: () => null,
    localAgentNames: new Set(),
    local: { canManage: false } as Props["local"],
    agentSettingsButton: () => null,
    agentDialogOpen: false,
    openAgentDialog: vi.fn(),
    openGuestAgentDialog: vi.fn(),
    membersCloseRef: { current: null },
    setSidePanelTab: vi.fn(),
    progressGroups: { attention: [], blocked: [], doing: [], results: [] },
    progressPage: "summary",
    setProgressPage: vi.fn(),
    locateProgress: vi.fn(),
    previewDocked: false,
    dockedPreview: undefined,
    dockedNewerNotice: undefined,
    closeDockedPreview: vi.fn(),
    setDockedPreview: vi.fn(),
    panelWidths: { rooms: 260, members: 324, preview: 360 },
    resizePanel: vi.fn(),
    collapsePanel: vi.fn(),
    whiteboard: new Map(),
    whiteboardEpochRef: { current: 0 },
    changeWhiteboardArchive: vi.fn(),
    loadWhiteboardHistory: vi.fn(),
    removeWhiteboardEntry: vi.fn(),
    roomWorkspace: undefined,
    roomWorkspaceKnown: false,
    accessNow: Date.now(),
    authToken: undefined,
    guest: undefined,
    base: "",
  };
  const { rerender } = render(<SidePanel {...props} />);
  return {
    actions,
    change: (patch: Partial<Props>) => rerender(<SidePanel {...props} {...patch} />),
    names: () => [...document.querySelectorAll(".member-name")].map((e) => e.textContent),
    search: (value: string) =>
      fireEvent.change(screen.getByRole("searchbox", { name: "查找成员" }), { target: { value } }),
  };
}

describe("工作室成员抽屉", () => {
  it("按姓名筛选在线、离线与已移除成员，保留任务优先级和未筛选的在线总数", () => {
    const { names, search } = setup();
    const list = screen.getByRole("tabpanel");
    list.scrollTop = 200;
    search(" BEE- ");
    expect(list.scrollTop).toBe(0);
    expect(names()).toEqual(["Bee-3", "Bee-2", "Bee-1", "Bee-4", "Bee-5"]);
    expect(screen.getByRole("heading", { name: "当前任务 2" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "其他在线成员 1" })).toBeTruthy();
    expect(screen.getByText("离线 · 1")).toBeTruthy();
    expect(screen.getByText("已移除 · 1")).toBeTruthy();
    expect(screen.getByLabelText("7 位在线")).toBeTruthy();
  });

  it("搜索后仍可右键、提及、定位任务与邀请，只读模式不出现邀请或提及按钮", () => {
    const { actions, change, search } = setup();
    search("Bee-2");
    const name = screen.getByText("Bee-2");
    fireEvent.contextMenu(name);
    expect(actions.openMemberMenu.mock.calls[0]?.[1]?.username).toBe("Bee-2");
    fireEvent.click(screen.getByLabelText("在输入框里 @Bee-2"));
    expect(actions.appendMention).toHaveBeenCalledWith("Bee-2");
    expect(actions.openAgentTask).not.toHaveBeenCalled();
    fireEvent.click(name);
    expect(actions.openAgentTask).toHaveBeenCalledWith("Bee-2");
    fireEvent.click(screen.getByText("邀请成员"));
    expect(actions.setInviteDialogOpen).toHaveBeenCalledWith(true);
    change({ readOnly: true });
    expect(screen.queryByLabelText("在输入框里 @Bee-2")).toBeNull();
    expect(screen.queryByText("邀请成员")).toBeNull();
  });

  it("点可见工位打开对应输出，工位撤走后仍能定位原任务", () => {
    const { actions, change, search } = setup();
    const openDesk = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    const desks = { atlas: "/actors.webp", rows: new Map([["Bee-2", 0]]) };
    change({ desks, openDesk });
    search("Bee-2");
    expect(document.querySelectorAll(".studio-portrait")).toHaveLength(1);
    fireEvent.click(screen.getByText("Bee-2"));
    expect(openDesk).toHaveBeenCalledWith("Bee-2");
    expect(actions.closeMobilePanel).toHaveBeenCalledWith(false);
    expect(actions.openAgentTask).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Bee-2"));
    expect(actions.openAgentTask).toHaveBeenCalledWith("Bee-2");
    change({ studio: false, desks, openDesk });
    expect(document.querySelector(".studio-portrait")).toBeNull();
  });

  it.each(["click", "Enter", " "])(
    "离线成员仍有未读工位时优先查看结果，工位消失后才跳最近发言（%s）",
    (key) => {
      const { actions, change, search } = setup();
      const openDesk = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
      const desks = {
        atlas: "/actors.webp",
        rows: new Map([
          ["Bee-4", 6],
          ["Bee-5", 1],
        ]),
      };
      change({ desks, openDesk, latestAgentMessageSeq: () => 3 });
      search("Bee-4");
      const member = screen.getByText("Bee-4").closest<HTMLElement>('[role="button"]')!;
      const activate = () =>
        key === "click" ? fireEvent.click(member) : fireEvent.keyDown(member, { key });
      expect(member.querySelector(".studio-portrait")?.getAttribute("data-look")).toBe("6");
      activate();
      expect(openDesk).toHaveBeenCalledWith("Bee-4");
      expect(actions.openAgentLatestMessage).not.toHaveBeenCalled();
      expect(actions.closeMobilePanel).toHaveBeenCalledWith(false);
      activate();
      expect(actions.openAgentLatestMessage).toHaveBeenCalledWith("Bee-4");
      search("Bee-5");
      expect(document.querySelector(".studio-portrait")).toBeNull();
      search("Bee-4");
      change({ studio: false, desks, openDesk });
      fireEvent.click(screen.getByText("Bee-4"));
      expect(openDesk).toHaveBeenCalledTimes(2);
      expect(actions.openAgentLatestMessage).toHaveBeenCalledTimes(2);
    },
  );

  it("成员减少不丢搜索焦点，有输入时 Esc 先清空，再交给外层关闭", () => {
    const { names, change, search } = setup();
    const field = screen.getByRole("searchbox");
    fireEvent.focus(field);
    search("none");
    expect(screen.getByRole("status").textContent).toBe("没有找到匹配的成员");
    change({ offline: [] });
    expect(screen.getByRole("searchbox")).toBe(field);
    expect(fireEvent.keyDown(field, { key: "Escape", isComposing: true })).toBe(true);
    expect(names()).toEqual([]);
    expect(fireEvent.keyDown(field, { key: "Escape" })).toBe(false);
    expect(names()).toHaveLength(7);
    expect(fireEvent.keyDown(field, { key: "Escape" })).toBe(true);
    search("Bee");
    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    expect(names()).toHaveLength(7);
    expect(document.activeElement).toBe(field);
  });

  it("切房或退出工作室时清空筛选，普通成员列表和短名单不增加搜索框", () => {
    const { names, change, search } = setup();
    search("Bee-5");
    expect(names()).toEqual(["Bee-5"]);
    change({ studio: false });
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(names()).toHaveLength(10);
    change({});
    expect(names()).toHaveLength(10);
    search("Bee-4");
    change({ currentRoomId: "other" });
    expect(names()).toHaveLength(10);
    change({ offline: [] });
    expect(screen.queryByRole("searchbox")).toBeNull();
  });
});
