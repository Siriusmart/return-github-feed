// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createRef, useState, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DOCS_BASE_URL } from "@superhive/protocol";
import { setLocalePreference } from "./i18n";
import { DESKTOP_DOWNLOAD_URL, RoomSidebar } from "./room-sidebar";
import type { RoomSummary } from "@superhive/protocol";
import { applyPinOrder, sidebarEntries, type RoomRowStatus } from "./room-groups";
import { buildRemoteGroups, remoteGuestRooms } from "./remote-servers-model";
import type { RemoteGuestRoom } from "./remote-servers-model";
import type { RemoteServersState } from "./remote-servers-list";
import type { DesktopRemoteServer } from "./desktop-bridge";
import { useRoomReorder } from "./room-reorder";
import { openJoinDialog } from "./join-remote";

// 「加入别人的房间」的对话框挂在 App 上，这里只看侧栏有没有去打开它
vi.mock("./join-remote", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./join-remote")>()),
  openJoinDialog: vi.fn(),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

type Props = ComponentProps<typeof RoomSidebar>;

/**
 * 最后一行只留图标的入口上挂的角标：一个图标最多一个，只标要人处理的（rd #782）。
 * 返回角标上的字；图标里不该再有整行入口用的 .sidebar-badge
 */
function iconBadges(entry: HTMLElement): string[] {
  expect(entry.querySelector(".sidebar-badge")).toBeNull();
  return [...entry.querySelectorAll(".sidebar-icon-badge")].map((badge) => {
    expect(badge.getAttribute("aria-hidden")).toBe("true");
    expect(badge.parentElement?.className).toBe("sidebar-icon-wrap");
    return badge.textContent ?? "";
  });
}

/** 菜单开关交给真实 state，测点击、点外面、Esc 的效果 */
function StatefulSidebar(patch: Partial<Props>) {
  const [open, setOpen] = useState(false);
  return <RoomSidebar {...props({ ...patch, userMenuOpen: open, setUserMenuOpen: setOpen })} />;
}

function props(patch: Partial<Props> = {}): Props {
  return {
    activeRoomCount: 0,
    attention: { items: [], open: vi.fn() } as unknown as Props["attention"],
    attentionGroup: true,
    closeMobilePanel: vi.fn(),
    connectionState: "online",
    currentRoomId: "general",
    freezeRoomList: vi.fn(),
    incidentAttention: [],
    incidentEntry: undefined,
    isOwner: true,
    mobilePanel: undefined,
    fingerTyping: false,
    openActivity: vi.fn(),
    openGoto: vi.fn(),
    openProgress: vi.fn(),
    openShortcuts: vi.fn(),
    openRoomDialog: vi.fn(),
    openRoomGroupMenu: vi.fn(),
    panelWidths: { rooms: 240, members: 240, preview: 480 },
    renderRoomItem: () => null,
    resizePanel: vi.fn(),
    collapsePanel: vi.fn(),
    roomNameOf: (id) => id,
    roomStatusOf: () => ({ running: 0, attention: 0, unseenDone: 0, unread: false }),
    roomReorder: {
      dragging: false,
      scrollRef: createRef(),
      listRef: createRef(),
    } as unknown as Props["roomReorder"],
    roomsCloseRef: createRef(),
    scheduleCounts: { pending: 0, attention: 0 },
    openSchedules: vi.fn(),
    setImDialogOpen: vi.fn(),
    setConnectorsOpen: vi.fn(),
    setMobilePanel: vi.fn(),
    setSettingsOpen: vi.fn(),
    setShowArchivedRooms: vi.fn(),
    setThemePreference: vi.fn(),
    setUserMenuOpen: vi.fn(),
    setUsername: vi.fn(),
    settingsTriggerRef: createRef(),
    showArchivedRooms: false,
    sidebarRooms: { pinned: [], others: [] },
    taskCounts: { waiting: 0, attention: 0, running: 0, queued: 0 },
    thawRoomList: vi.fn(),
    themePreference: "system",
    unreadMentionCount: 0,
    userMenuOpen: false,
    userMenuTriggerRef: createRef(),
    username: "rd",
    ...patch,
  };
}

describe("sidebar 「Agent 任务」上的数字", () => {
  it("和弹窗分段同一个口径：绿点是进行中，黄色是等你回答加需要处理，排队的不上角标", () => {
    render(
      <RoomSidebar
        {...props({ taskCounts: { waiting: 1, attention: 2, running: 3, queued: 4 } })}
      />,
    );
    const entry = screen.getByRole("button", { name: /^Agent 任务/ });
    expect(entry.getAttribute("aria-label")).toBe(
      "Agent 任务，3 个进行中，1 个等你回答，2 个需要处理，4 个排队",
    );
    expect(entry.querySelector(".sidebar-badge.running")?.textContent).toBe("3");
    expect(entry.querySelector(".sidebar-badge.warning")?.textContent).toBe("3");
    expect(entry.querySelectorAll(".sidebar-badge")).toHaveLength(2);
  });

  it("只有排队的：不上角标，读屏和悬停说明里写清有几个排队", () => {
    render(
      <RoomSidebar
        {...props({ taskCounts: { waiting: 0, attention: 0, running: 0, queued: 2 } })}
      />,
    );
    const entry = screen.getByRole("button", { name: "Agent 任务，2 个排队" });
    expect(entry.querySelector(".sidebar-badge")).toBeNull();
  });
});

describe("sidebar 上的快捷键提示", () => {
  function setPlatform(platform: string) {
    const original = Object.getOwnPropertyDescriptor(Navigator.prototype, "platform");
    Object.defineProperty(navigator, "platform", { configurable: true, get: () => platform });
    return () => {
      delete (navigator as { platform?: string }).platform;
      if (original) Object.defineProperty(Navigator.prototype, "platform", original);
    };
  }

  it("「搜索」右边一直写着 ⌘K，Windows 写 Ctrl K；只用手指操作时不显示", () => {
    const restore = setPlatform("MacIntel");
    try {
      const { rerender } = render(<RoomSidebar {...props()} />);
      const search = screen.getByRole("button", { name: "搜索消息" });
      const keys = search.querySelector(".sidebar-shortcut");
      expect([...keys!.querySelectorAll("kbd")].map((kbd) => kbd.textContent)).toEqual(["⌘", "K"]);
      // 悬停说明里连 ⌘P 跳转一起写上
      expect(document.getElementById(search.getAttribute("aria-describedby")!)?.textContent).toBe(
        "搜索所有房间的消息 (⌘K) 跳转到房间、Agent 或任务 (⌘P)",
      );

      rerender(<RoomSidebar {...props({ fingerTyping: true })} />);
      expect(search.querySelector(".sidebar-shortcut")).toBeNull();
    } finally {
      restore();
    }

    const restoreWindows = setPlatform("Win32");
    try {
      cleanup();
      render(<RoomSidebar {...props()} />);
      const keys = screen
        .getByRole("button", { name: "搜索消息" })
        .querySelector(".sidebar-shortcut");
      expect([...keys!.querySelectorAll("kbd")].map((kbd) => kbd.textContent)).toEqual([
        "Ctrl",
        "K",
      ]);
      expect(keys!.getAttribute("aria-label")).toBe("Ctrl+K");
    } finally {
      restoreWindows();
    }
  });

  it("搜索与快捷跳转常驻，房间列表标题旁的新建、加入只给房主", () => {
    const restore = setPlatform("MacIntel");
    try {
      const openGoto = vi.fn();
      const { rerender } = render(<RoomSidebar {...props({ openGoto })} />);
      const search = screen.getByRole("button", { name: "搜索消息" });
      const goto = screen.getByRole("button", { name: "跳转到房间、Agent 或任务" });
      expect(search.parentElement).toBe(goto.parentElement);
      expect(search.textContent).toBe("搜索消息⌘K");
      expect(
        screen.getByRole("button", { name: "新建房间" }).closest(".sidebar-section-label"),
      ).toBeTruthy();
      fireEvent.click(goto);
      expect(openGoto).toHaveBeenCalledOnce();
      rerender(<RoomSidebar {...props({ isOwner: false })} />);
      expect(screen.queryByRole("button", { name: "加入别人的房间" })).toBeNull();
      expect(screen.queryByRole("button", { name: "新建房间" })).toBeNull();
      expect(screen.getByRole("button", { name: "搜索消息" }).textContent).toBe("搜索消息⌘K");
      expect(screen.getByRole("button", { name: "跳转到房间、Agent 或任务" })).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("「连接器」平时不带数字；有邮箱授权码失效时图标右上角标黄色计数，读屏也念出来", () => {
    const { rerender } = render(<RoomSidebar {...props()} />);
    const entry = screen.getByRole("button", { name: "连接器" });
    expect(iconBadges(entry)).toEqual([]);
    rerender(<RoomSidebar {...props({ connectorIssues: 2 })} />);
    const flagged = screen.getByRole("button", { name: "连接器，2 个需要处理" });
    expect(iconBadges(flagged)).toEqual(["2"]);
    expect(document.getElementById(flagged.getAttribute("aria-describedby")!)?.textContent).toBe(
      "2 个邮箱的授权码失效了，点开更新",
    );
  });

  it("「Agent 任务」的悬停说明里写着 ⌘J 跳到下一个要你处理的任务", () => {
    const restore = setPlatform("MacIntel");
    try {
      render(
        <RoomSidebar
          {...props({ taskCounts: { waiting: 0, attention: 1, running: 0, queued: 0 } })}
        />,
      );
      const entry = screen.getByRole("button", { name: /^Agent 任务/ });
      expect(document.getElementById(entry.getAttribute("aria-describedby")!)?.textContent).toBe(
        "1 个需要处理 跳到下一个要你处理的任务 (⌘J)",
      );
    } finally {
      restore();
    }
  });

  it("用户菜单里有「快捷键」，点了收起菜单、打开快捷键帮助，关上后焦点回到头像那一栏", () => {
    const openShortcuts = vi.fn();
    const setUserMenuOpen = vi.fn();
    const userMenuTriggerRef = createRef<HTMLButtonElement>();
    const { rerender } = render(
      <RoomSidebar
        {...props({ userMenuOpen: true, openShortcuts, setUserMenuOpen, userMenuTriggerRef })}
      />,
    );
    const item = screen.getByRole("menuitem", { name: "快捷键" });
    expect(item.querySelector(".key-combo")?.textContent).toBe("?");
    fireEvent.click(item);
    expect(setUserMenuOpen).toHaveBeenCalledWith(false);
    expect(openShortcuts).toHaveBeenCalledWith(userMenuTriggerRef.current);
    expect(userMenuTriggerRef.current).toBe(screen.getByRole("button", { name: "用户菜单" }));

    // 手机上没有键盘，不放这一项
    rerender(<RoomSidebar {...props({ userMenuOpen: true, fingerTyping: true })} />);
    expect(screen.queryByRole("menuitem", { name: "快捷键" })).toBeNull();
  });
});

describe("sidebar incident entry", () => {
  it("keeps the identity menu and feedback as independent accessible buttons", () => {
    const openFeedback = vi.fn();
    const setUserMenuOpen = vi.fn();
    const { rerender } = render(<RoomSidebar {...props({ openFeedback, setUserMenuOpen })} />);
    const menu = screen.getByRole("button", { name: "用户菜单" });
    const feedback = screen.getByRole("button", { name: "反馈问题 / 建议功能" });
    expect(menu.contains(feedback)).toBe(false);
    expect(menu.querySelector(".icon")).toBeNull();
    fireEvent.click(feedback);
    expect(openFeedback).toHaveBeenCalledTimes(1);
    expect(setUserMenuOpen).not.toHaveBeenCalled();
    fireEvent.click(menu);
    expect(setUserMenuOpen).toHaveBeenCalled();
    rerender(<RoomSidebar {...props({ openFeedback, userMenuOpen: true })} />);
    fireEvent.click(screen.getByRole("menuitem", { name: "反馈问题 / 建议功能" }));
    expect(openFeedback).toHaveBeenCalledTimes(2);
  });
  it("opens the menu only by clicking: hover does nothing, click toggles, outside click and Esc close", () => {
    const matchMedia = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) => ({ matches: query === "(hover: hover)" }) as MediaQueryList);
    try {
      const { container } = render(<StatefulSidebar />);
      const chip = screen.getByRole("button", { name: "用户菜单" });
      fireEvent.mouseEnter(container.querySelector(".sidebar-user")!);
      fireEvent.mouseOver(chip);
      expect(screen.queryByRole("menu")).toBeNull();

      fireEvent.click(chip);
      expect(screen.getByRole("menu")).toBeTruthy();
      expect(chip.getAttribute("aria-expanded")).toBe("true");
      // 点菜单里面（主题那一行）不关
      fireEvent.mouseDown(screen.getByRole("menu"));
      expect(screen.getByRole("menu")).toBeTruthy();
      fireEvent.click(chip);
      expect(screen.queryByRole("menu")).toBeNull();

      fireEvent.click(chip);
      fireEvent.mouseDown(document.body);
      expect(screen.queryByRole("menu")).toBeNull();

      fireEvent.click(chip);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(document.activeElement).toBe(chip);
    } finally {
      matchMedia.mockRestore();
    }
  });

  it("puts 「设置」 next to feedback as its own button, not in the menu", () => {
    const setSettingsOpen = vi.fn();
    const settingsTriggerRef = createRef<HTMLButtonElement>();
    const { rerender } = render(
      <StatefulSidebar
        openFeedback={vi.fn()}
        setSettingsOpen={setSettingsOpen}
        settingsTriggerRef={settingsTriggerRef}
      />,
    );
    const settings = screen.getByRole("button", { name: "设置" });
    expect(settingsTriggerRef.current).toBe(settings);
    const feedback = screen.getByRole("button", { name: "反馈问题 / 建议功能" });
    expect(feedback.nextElementSibling).toBe(settings);

    fireEvent.click(screen.getByRole("button", { name: "用户菜单" }));
    expect(screen.queryByRole("menuitem", { name: "设置" })).toBeNull();
    fireEvent.click(settings);
    expect(setSettingsOpen).toHaveBeenCalledWith(true);
    expect(screen.queryByRole("menu")).toBeNull();

    // 没有反馈按钮时照样在头像栏右侧
    rerender(<StatefulSidebar setSettingsOpen={setSettingsOpen} />);
    expect(screen.queryByRole("button", { name: "反馈问题 / 建议功能" })).toBeNull();
    expect(screen.getByRole("button", { name: "用户菜单" }).nextElementSibling).toBe(
      screen.getByRole("button", { name: "设置" }),
    );
  });

  it("isn't there unless the page is the owner's on this computer", () => {
    render(<RoomSidebar {...props()} />);
    expect(screen.getByRole("button", { name: "Agent 任务" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^故障/ })).toBeNull();
  });

  it("sits first in the bottom icon row, not on a row of its own, with a count only when something needs handling", () => {
    const open = vi.fn();
    const { rerender } = render(<RoomSidebar {...props({ incidentEntry: { count: 0, open } })} />);
    const quick = screen.getByRole("navigation", { name: "快捷操作" });
    const row = screen.getByRole("navigation", { name: "房间工具" });
    const entry = screen.getByRole("button", { name: "故障" });
    // 排在那一行的第一个（最左边），和旁边几个一样是方形图标按钮
    expect(row.firstElementChild).toBe(entry);
    expect([...quick.children].includes(entry)).toBe(false);
    expect(entry.getAttribute("data-entry")).toBe("incidents");
    expect(entry.classList.contains("sidebar-tool")).toBe(true);
    expect(entry.getAttribute("aria-haspopup")).toBe("dialog");
    // 图标下的常驻短名字
    expect(entry.querySelector(".sidebar-tool-label")?.textContent).toBe("故障");
    expect(iconBadges(entry)).toEqual([]);
    // 悬停提示第一行写名字，第二行平时写点开是什么；读屏不念名字两遍
    expect(document.getElementById(entry.getAttribute("aria-describedby")!)?.textContent).toBe(
      "故障单和慢操作",
    );
    fireEvent.click(entry);
    expect(open).toHaveBeenCalledWith(entry);

    rerender(<RoomSidebar {...props({ incidentEntry: { count: 3, open } })} />);
    const counted = screen.getByRole("button", { name: "故障，3 条待处理" });
    expect(row.firstElementChild).toBe(counted);
    expect(iconBadges(counted)).toEqual(["3"]);
    // 「3 条待处理」已经在读屏的名字里，不再挂说明；悬停、键盘聚焦时气泡里看得到
    expect(counted.getAttribute("aria-describedby")).toBeNull();
    act(() => counted.focus());
    const bubble = screen.getByRole("tooltip");
    expect(bubble.querySelector(".tooltip-title")?.textContent).toBe("故障");
    expect(bubble.querySelector(".tooltip-row")?.textContent).toBe("3 条待处理");

    rerender(<RoomSidebar {...props({ incidentEntry: { count: 120, open } })} />);
    expect(iconBadges(screen.getByRole("button", { name: "故障，120 条待处理" }))).toEqual(["99+"]);
  });

  it("opens the escalated incident from 「需要你处理」", () => {
    const open = vi.fn();
    render(
      <RoomSidebar
        {...props({
          incidentEntry: { count: 1, open },
          incidentAttention: [{ id: "i1", kind: "incident", title: "TypeError: escalated" }],
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /TypeError: escalated/ }));
    expect(open).toHaveBeenCalledWith(undefined, "i1");
  });
});

describe("sidebar 加入别人的房间", () => {
  it("房主：加入和新建同一行，短标签保留完整读屏名字和悬停说明", () => {
    render(<RoomSidebar {...props()} />);
    const quick = screen.getByRole("navigation", { name: "快捷操作" });
    const join = screen.getByRole("button", { name: "加入别人的房间" });
    const create = screen.getByRole("button", { name: "新建房间" });
    expect(join.parentElement).toBe(create.parentElement);
    expect(join.closest(".sidebar-section-label")).toBeTruthy();
    expect(join.getAttribute("data-entry")).toBe("join");
    expect(join.textContent).toBe("加入");
    expect(join.getAttribute("aria-haspopup")).toBe("dialog");
    const actions = [...document.querySelectorAll(".rooms-panel button")];
    expect(actions.indexOf(join)).toBe(actions.indexOf(create) + 1);
    expect(quick.contains(join)).toBe(false);
    expect(document.getElementById(join.getAttribute("aria-describedby")!)?.textContent).toBe(
      "粘贴对方发来的邀请链接或接入命令",
    );
    fireEvent.click(join);
    expect(openJoinDialog).toHaveBeenCalledOnce();
  });
});

describe("sidebar 房间列表底部工具栏", () => {
  it("房主：定时任务、进展、连接 IM、连接器并成一行，各自打开对应的弹窗", () => {
    const openSchedules = vi.fn();
    const openProgress = vi.fn();
    const setImDialogOpen = vi.fn();
    const setConnectorsOpen = vi.fn();
    render(
      <RoomSidebar
        {...props({ openSchedules, openProgress, setImDialogOpen, setConnectorsOpen })}
      />,
    );
    const quick = screen.getByRole("navigation", { name: "快捷操作" });
    const row = screen.getByRole("navigation", { name: "房间工具" });
    // 排在快捷操作最后，Tab 顺序和看到的一样从左到右
    expect(quick.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row.previousElementSibling?.classList.contains("room-archived-toggle")).toBe(true);
    // 不是这台电脑上的房主页面时没有「故障」入口，这一行从定时任务开始
    expect(screen.queryByRole("button", { name: /^故障/ })).toBeNull();
    const tools = [...row.querySelectorAll("button")];
    expect(tools.map((tool) => tool.getAttribute("aria-label"))).toEqual([
      "定时任务",
      "所有房间的进展",
      "连接 IM",
      "连接器",
    ]);
    expect(tools.map((tool) => tool.getAttribute("data-entry"))).toEqual([
      "schedules",
      "progress",
      "im",
      "connectors",
    ]);
    for (const tool of tools) expect(tool.getAttribute("aria-haspopup")).toBe("dialog");
    // 图标下的常驻短名字
    expect(tools.map((tool) => tool.querySelector(".sidebar-tool-label")?.textContent)).toEqual([
      "定时任务",
      "进展",
      "连接 IM",
      "连接器",
    ]);

    fireEvent.click(tools[0]!);
    expect(openSchedules).toHaveBeenCalledWith(tools[0]);
    fireEvent.click(tools[1]!);
    expect(openProgress).toHaveBeenCalledWith(tools[1]);
    fireEvent.click(tools[2]!);
    expect(setImDialogOpen).toHaveBeenCalledWith(true);
    fireEvent.click(tools[3]!);
    expect(setConnectorsOpen).toHaveBeenCalledWith(true);
  });

  it("「故障」入口在时排在这一行最左边，Tab 顺序紧跟在归档开关后面；打开的 trigger 是这个按钮", () => {
    const open = vi.fn();
    const { container } = render(<RoomSidebar {...props({ incidentEntry: { count: 2, open } })} />);
    const row = screen.getByRole("navigation", { name: "房间工具" });
    const tools = [...row.querySelectorAll("button")];
    expect(tools.map((tool) => tool.getAttribute("data-entry"))).toEqual([
      "incidents",
      "schedules",
      "progress",
      "im",
      "connectors",
    ]);
    const order = [...container.querySelectorAll<HTMLButtonElement>(".rooms-panel button")];
    const archive = screen.getByRole("button", { name: "显示已归档房间" });
    const indexOf = (element: HTMLElement) => order.findIndex((button) => button === element);
    expect(indexOf(tools[0]!)).toBe(indexOf(archive) + 1);
    fireEvent.click(tools[0]!);
    expect(open).toHaveBeenCalledWith(tools[0]);
  });

  it("悬停提示第一行写名字，第二行写做什么用；名字不进说明，读屏不念两遍", () => {
    render(<RoomSidebar {...props()} />);
    const im = screen.getByRole("button", { name: "连接 IM" });
    expect(document.getElementById(im.getAttribute("aria-describedby")!)?.textContent).toBe(
      "扫码接入飞书或微信，在手机上给房间发消息",
    );
    act(() => im.focus());
    const bubble = screen.getByRole("tooltip");
    expect(bubble.querySelector(".tooltip-title")?.textContent).toBe("连接 IM");
    expect(bubble.querySelector(".tooltip-row")?.textContent).toBe(
      "扫码接入飞书或微信，在手机上给房间发消息",
    );
  });

  it("访客：没有这一行；定时任务照旧整行带字，紧跟在「Agent 任务」后面", () => {
    const openSchedules = vi.fn();
    render(<RoomSidebar {...props({ isOwner: false, openSchedules })} />);
    const quick = screen.getByRole("navigation", { name: "快捷操作" });
    expect(quick.querySelector(".sidebar-tools")).toBeNull();
    for (const name of ["故障", "所有房间的进展", "加入别人的房间", "连接 IM", "连接器"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    const entry = screen.getByRole("button", { name: "定时任务" });
    expect(entry.parentElement).toBe(quick);
    expect(entry.classList.contains("sidebar-tool")).toBe(false);
    expect(entry.textContent).toBe("定时任务");
    const actions: HTMLElement[] = [...quick.querySelectorAll("button")];
    expect(actions.indexOf(entry)).toBe(
      actions.indexOf(screen.getByRole("button", { name: "Agent 任务" })) + 1,
    );
    expect(entry.getAttribute("aria-haspopup")).toBe("dialog");
    expect(entry.querySelector(".sidebar-badge")).toBeNull();
    fireEvent.click(entry);
    expect(openSchedules).toHaveBeenCalledWith(entry);
  });
});

describe("sidebar progress entry", () => {
  it("有阻塞才挂黄色角标，数的是所有房间的阻塞；进行中只写在读屏名字和悬停提示里", () => {
    const { rerender } = render(<RoomSidebar {...props()} />);
    const quiet = screen.getByRole("button", { name: "所有房间的进展" });
    expect(iconBadges(quiet)).toEqual([]);
    expect(document.getElementById(quiet.getAttribute("aria-describedby")!)?.textContent).toBe(
      "各房间白板上的阻塞、进行中和里程碑",
    );

    rerender(<RoomSidebar {...props({ progressCounts: { blocked: 0, inProgress: 7 } })} />);
    const doing = screen.getByRole("button", { name: "所有房间的进展，7 个进行中的工作" });
    expect(iconBadges(doing)).toEqual([]);

    rerender(<RoomSidebar {...props({ progressCounts: { blocked: 3, inProgress: 15 } })} />);
    const blocked = screen.getByRole("button", {
      name: "所有房间的进展，3 个阻塞，15 个进行中的工作",
    });
    expect(iconBadges(blocked)).toEqual(["3"]);
    expect(document.getElementById(blocked.getAttribute("aria-describedby")!)?.textContent).toBe(
      "3 个阻塞 · 15 个进行中的工作",
    );
    act(() => blocked.focus());
    expect(screen.getByRole("tooltip").querySelector(".tooltip-title")?.textContent).toBe(
      "所有房间的进展",
    );

    rerender(<RoomSidebar {...props({ progressCounts: { blocked: 120, inProgress: 0 } })} />);
    expect(iconBadges(screen.getByRole("button", { name: "所有房间的进展，120 个阻塞" }))).toEqual([
      "99+",
    ]);
  });

  it("英文界面", () => {
    setLocalePreference("en");
    try {
      render(<RoomSidebar {...props({ progressCounts: { blocked: 2, inProgress: 5 } })} />);
      expect(
        screen.getByRole("button", { name: "Progress across rooms, 2 blocked, 5 in progress" }),
      ).toBeTruthy();
    } finally {
      setLocalePreference("zh-CN");
    }
  });
});

describe("sidebar schedules entry", () => {
  const badgesOf = (entry: HTMLElement) =>
    [...entry.querySelectorAll(".sidebar-badge")].map((badge) => [
      badge.className,
      badge.textContent,
    ]);

  it("房主的图标上只挂一个黄色角标：没正常完成的个数；待执行是正常状态，只写在读屏名字和悬停提示里（rd #782）", () => {
    const { rerender } = render(
      <RoomSidebar {...props({ scheduleCounts: { pending: 0, attention: 0 } })} />,
    );
    const quiet = screen.getByRole("button", { name: "定时任务" });
    expect(iconBadges(quiet)).toEqual([]);
    expect(document.getElementById(quiet.getAttribute("aria-describedby")!)?.textContent).toBe(
      "所有房间的定时任务",
    );

    // 只有待执行的：图标上什么都不挂，数在读屏名字和悬停提示里
    rerender(<RoomSidebar {...props({ scheduleCounts: { pending: 4, attention: 0 } })} />);
    const pending = screen.getByRole("button", { name: "定时任务，4 个待执行" });
    expect(iconBadges(pending)).toEqual([]);
    // 「4 个待执行」已经在读屏的名字里，不再挂说明；悬停、键盘聚焦时气泡里看得到
    expect(pending.getAttribute("aria-describedby")).toBeNull();
    act(() => pending.focus());
    expect(screen.getByRole("tooltip").querySelector(".tooltip-row")?.textContent).toBe(
      "4 个待执行",
    );
    act(() => pending.blur());

    // 截图里那种：5 个待执行 + 1 个没正常完成，图标上只有黄色的 1，不再并成「51」
    rerender(<RoomSidebar {...props({ scheduleCounts: { pending: 5, attention: 1 } })} />);
    const flagged = screen.getByRole("button", { name: "定时任务，5 个待执行，1 个没有正常完成" });
    expect(iconBadges(flagged)).toEqual(["1"]);
    expect(document.getElementById(flagged.getAttribute("aria-describedby")!)?.textContent).toBe(
      "5 个待执行 · 1 个没有正常完成",
    );
    act(() => flagged.focus());
    const bubble = screen.getByRole("tooltip");
    expect(bubble.querySelector(".tooltip-title")?.textContent).toBe("定时任务");
    expect(bubble.querySelector(".tooltip-row")?.textContent).toBe("5 个待执行 · 1 个没有正常完成");

    // 三位数写 99+，待执行再多也不上图标
    rerender(<RoomSidebar {...props({ scheduleCounts: { pending: 120, attention: 120 } })} />);
    expect(
      iconBadges(
        screen.getByRole("button", { name: "定时任务，120 个待执行，120 个没有正常完成" }),
      ),
    ).toEqual(["99+"]);

    // 只有失败、错过的
    rerender(<RoomSidebar {...props({ scheduleCounts: { pending: 0, attention: 1 } })} />);
    expect(iconBadges(screen.getByRole("button", { name: "定时任务，1 个没有正常完成" }))).toEqual([
      "1",
    ]);
  });

  it("最后一行每个图标最多一个角标：故障、定时任务、进展、连接器都有要处理的时各挂一个", () => {
    render(
      <RoomSidebar
        {...props({
          incidentEntry: { count: 2, open: vi.fn() },
          scheduleCounts: { pending: 5, attention: 1 },
          progressCounts: { blocked: 1, inProgress: 3 },
          connectorIssues: 12,
        })}
      />,
    );
    const row = screen.getByRole("button", { name: "故障，2 条待处理" }).parentElement!;
    expect(
      [...row.querySelectorAll<HTMLElement>(".sidebar-tool")].map((tool) => [
        tool.dataset.entry,
        iconBadges(tool),
      ]),
    ).toEqual([
      ["incidents", ["2"]],
      ["schedules", ["1"]],
      ["progress", ["1"]],
      ["im", []],
      ["connectors", ["12"]],
    ]);
  });

  it("访客的整行入口：计数排在字后面，口径一样", () => {
    render(
      <RoomSidebar {...props({ isOwner: false, scheduleCounts: { pending: 3, attention: 1 } })} />,
    );
    const entry = screen.getByRole("button", { name: "定时任务，3 个待执行，1 个没有正常完成" });
    expect(badgesOf(entry)).toEqual([
      ["sidebar-badge", "3"],
      ["sidebar-badge warning", "1"],
    ]);
  });

  it("英文界面：名字和计数都换成英文", () => {
    setLocalePreference("en");
    try {
      render(
        <RoomSidebar
          {...props({
            scheduleCounts: { pending: 2, attention: 1 },
            incidentEntry: { count: 1, open: vi.fn() },
          })}
        />,
      );
      expect(
        screen.getByRole("button", { name: "Schedules, 2 pending, 1 didn't finish normally" }),
      ).toBeTruthy();
      expect(screen.getByRole("button", { name: "Join someone else's room" })).toBeTruthy();
      const incident = screen.getByRole("button", { name: "Incidents, 1 to handle" });
      expect(incident.querySelector(".sidebar-tool-label")?.textContent).toBe("Issues");
      const toolsRow = screen.getByRole("navigation", { name: "Room tools" });
      expect(
        [...toolsRow.querySelectorAll(".sidebar-tool-label")].map((el) => el.textContent),
      ).toEqual(["Issues", "Timers", "Board", "IM", "Apps"]);
    } finally {
      setLocalePreference("zh-CN");
    }
  });
});

describe("sidebar user menu", () => {
  it("offers 「在其他设备登录」 only when the page can manage owner devices", () => {
    const openOwnerDevices = vi.fn();
    const setUserMenuOpen = vi.fn();
    const { rerender } = render(<RoomSidebar {...props({ userMenuOpen: true })} />);
    expect(screen.queryByRole("menuitem", { name: "在其他设备登录" })).toBeNull();

    rerender(<RoomSidebar {...props({ userMenuOpen: true, openOwnerDevices, setUserMenuOpen })} />);
    fireEvent.click(screen.getByRole("menuitem", { name: "在其他设备登录" }));
    expect(openOwnerDevices).toHaveBeenCalled();
    expect(setUserMenuOpen).toHaveBeenCalledWith(false);
  });

  it("links 「帮助与文档」 to the docs site in a new tab, in the interface language", () => {
    const setUserMenuOpen = vi.fn();
    const { rerender } = render(
      <RoomSidebar {...props({ userMenuOpen: true, setUserMenuOpen })} />,
    );
    const docs = screen.getByRole("menuitem", { name: /帮助与文档/ });
    expect(docs.getAttribute("href")).toBe(DOCS_BASE_URL);
    expect(docs.getAttribute("target")).toBe("_blank");
    fireEvent.click(docs);
    expect(setUserMenuOpen).toHaveBeenCalledWith(false);

    setLocalePreference("en");
    try {
      rerender(<RoomSidebar {...props({ userMenuOpen: true })} />);
      expect(screen.getByRole("menuitem", { name: /Help & docs/ }).getAttribute("href")).toBe(
        `${DOCS_BASE_URL}en/`,
      );
    } finally {
      setLocalePreference("zh-CN");
    }
  });

  it("links 「下载客户端」 to the latest GitHub release in the browser, but not in the desktop app", () => {
    const setUserMenuOpen = vi.fn();
    const setMobilePanel = vi.fn();
    const { rerender } = render(
      <RoomSidebar {...props({ userMenuOpen: true, setUserMenuOpen, setMobilePanel })} />,
    );
    const download = screen.getByRole("menuitem", { name: /下载客户端/ });
    expect(DESKTOP_DOWNLOAD_URL).toBe("https://github.com/wangrongding/SuperHive/releases/latest");
    expect(download.getAttribute("href")).toBe(DESKTOP_DOWNLOAD_URL);
    expect(download.getAttribute("target")).toBe("_blank");
    expect(download.getAttribute("rel")).toBe("noreferrer");
    fireEvent.click(download);
    expect(setUserMenuOpen).toHaveBeenCalledWith(false);
    expect(setMobilePanel).toHaveBeenCalledWith(undefined);

    const noop = () => () => {};
    window.superhiveDesktop = {
      version: 1,
      platform: "darwin",
      terminal: Object.fromEntries(
        ["create", "write", "resize", "kill", "onData", "onExit", "onNewRequest"].map((name) => [
          name,
          noop,
        ]),
      ),
    };
    try {
      rerender(<RoomSidebar {...props({ userMenuOpen: true })} />);
      expect(screen.getByRole("menuitem", { name: /帮助与文档/ })).toBeTruthy();
      expect(screen.queryByRole("menuitem", { name: /下载客户端/ })).toBeNull();
    } finally {
      delete window.superhiveDesktop;
    }
  });
});

function room(id: string, patch: Partial<RoomSummary> = {}): RoomSummary {
  return {
    id,
    name: id,
    createdAt: "2026-12-01T00:00:00.000Z",
    onlineCount: 1,
    latestSeq: 0,
    ...patch,
  };
}

/** 房间行只画名字，够看出哪几行露在外面、排在哪一段 */
const renderRoomItem = (item: RoomSummary) => (
  <div key={item.id} className="room-item" data-room={item.id}>
    # {item.name}
  </div>
);

const idle: RoomRowStatus = { running: 0, attention: 0, unseenDone: 0, unread: false };

function roomIds(container: ParentNode): string[] {
  return [...container.querySelectorAll<HTMLElement>("[data-room]")].map(
    (element) => element.dataset.room!,
  );
}

/** 已经按活跃度排好的房间：pinned / groupPinned 都在房间摘要上，和网页真实拿到的一样 */
const entries = (rooms: RoomSummary[]) =>
  sidebarEntries({
    pinned: rooms.filter((item) => item.pinned !== undefined).sort((a, b) => a.pinned! - b.pinned!),
    others: rooms.filter((item) => item.pinned === undefined),
  });

describe("sidebar 飞书房间分组", () => {
  const others = [
    room("general"),
    room("dafront", { imGroups: 1 }),
    room("zbot", { imGroups: 2 }),
    room("autoclaw"),
    room("ddd", { imGroups: 1 }),
  ];

  it("绑了飞书群的房间合成一组，和别的房间一起排，排在组里最活跃那个房间的位置；组头带房间数", () => {
    const { container } = render(
      <RoomSidebar {...props({ renderRoomItem, sidebarRooms: entries(others) })} />,
    );
    const group = screen.getByRole("group", { name: "飞书" });
    expect(roomIds(group)).toEqual(["dafront", "zbot", "ddd"]);
    expect(roomIds(container.querySelector(".room-scroll")!)).toEqual([
      "general",
      "dafront",
      "zbot",
      "ddd",
      "autoclaw",
    ]);
    // 组里的房间放在单独的一层里（CSS 往右缩进一级）
    expect(group.querySelector(".room-group-rooms")?.children).toHaveLength(3);
    const toggle = within(group).getByRole("button", { name: "飞书，3 个房间" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toContain("3");
  });

  it("没有绑飞书群的房间时不出这一组", () => {
    render(
      <RoomSidebar {...props({ renderRoomItem, sidebarRooms: entries([room("general")]) })} />,
    );
    expect(screen.queryByRole("group", { name: "飞书" })).toBeNull();
  });

  it("单独置顶的飞书房间留在置顶区，不进飞书组", () => {
    render(
      <RoomSidebar
        {...props({
          renderRoomItem,
          sidebarRooms: entries([room("pinned-feishu", { imGroups: 1, pinned: 0 }), ...others]),
        })}
      />,
    );
    expect(roomIds(screen.getByRole("group", { name: "已置顶" }))).toEqual(["pinned-feishu"]);
    expect(roomIds(screen.getByRole("group", { name: "飞书" }))).toEqual([
      "dafront",
      "zbot",
      "ddd",
    ]);
  });

  it("点组头折叠、再点展开；Enter 和空格是按钮自带的；折叠状态记在本地，重新打开页面后保持", () => {
    const view = render(
      <RoomSidebar {...props({ renderRoomItem, sidebarRooms: entries(others) })} />,
    );
    const toggle = () => screen.getByRole("button", { name: /^飞书，3 个房间/ });
    expect(toggle().tagName).toBe("BUTTON");
    expect(toggle().getAttribute("type")).toBe("button");
    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(roomIds(screen.getByRole("group", { name: "飞书" }))).toEqual([]);
    expect(localStorage.getItem("superhive.room-groups-collapsed")).toBe('["feishu"]');

    view.unmount();
    render(<RoomSidebar {...props({ renderRoomItem, sidebarRooms: entries(others) })} />);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(roomIds(screen.getByRole("group", { name: "飞书" }))).toEqual([]);

    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(roomIds(screen.getByRole("group", { name: "飞书" }))).toEqual([
      "dafront",
      "zbot",
      "ddd",
    ]);
    expect(localStorage.getItem("superhive.room-groups-collapsed")).toBe("[]");
  });

  it("本地存的值坏了就当没折叠", () => {
    localStorage.setItem("superhive.room-groups-collapsed", "{oops");
    render(<RoomSidebar {...props({ renderRoomItem, sidebarRooms: entries(others) })} />);
    expect(
      screen.getByRole("button", { name: /^飞书，3 个房间/ }).getAttribute("aria-expanded"),
    ).toBe("true");
  });

  it("当前打开的房间在折叠的组里时，这一行仍显示在组头下面", () => {
    localStorage.setItem("superhive.room-groups-collapsed", '["feishu"]');
    render(
      <RoomSidebar
        {...props({ renderRoomItem, currentRoomId: "zbot", sidebarRooms: entries(others) })}
      />,
    );
    expect(roomIds(screen.getByRole("group", { name: "飞书" }))).toEqual(["zbot"]);
    expect(screen.getByRole("button", { name: /^飞书，3 个房间/ }).textContent).toContain("3");
  });

  it("折叠后组头汇总藏起来的房间：进行中、要处理的任务和有未读的房间数，读屏也念出来；展开时不汇总", () => {
    localStorage.setItem("superhive.room-groups-collapsed", '["feishu"]');
    const statuses: Record<string, RoomRowStatus> = {
      dafront: { running: 1, attention: 2, unseenDone: 0, unread: true },
      ddd: { running: 0, attention: 1, unseenDone: 1, unread: true },
      // 当前房间露在外面，自己那一行有标记，不再算进组头
      zbot: { running: 3, attention: 5, unseenDone: 0, unread: false },
    };
    render(
      <RoomSidebar
        {...props({
          renderRoomItem,
          currentRoomId: "zbot",
          roomStatusOf: (item) => statuses[item.id] ?? idle,
          sidebarRooms: entries(others),
        })}
      />,
    );
    const toggle = screen.getByRole("button", { name: /^飞书，3 个房间/ });
    expect(toggle.getAttribute("aria-label")).toBe(
      "飞书，3 个房间，1 个任务进行中，3 个任务需要处理，2 个房间有未读消息",
    );
    expect(toggle.querySelector(".room-task.running")).not.toBeNull();
    expect(toggle.querySelector(".room-task.attention")?.textContent).toBe("3");
    expect(toggle.querySelector(".room-group-unread")?.textContent).toBe("2");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-label")).toBe("飞书，3 个房间");
    expect(toggle.querySelector(".room-group-status")).toBeNull();
  });

  it("没有要处理的任务时，做完没看的显示 ✓，和房间行一样", () => {
    localStorage.setItem("superhive.room-groups-collapsed", '["feishu"]');
    render(
      <RoomSidebar
        {...props({
          renderRoomItem,
          roomStatusOf: (item) => (item.id === "ddd" ? { ...idle, unseenDone: 2 } : idle),
          sidebarRooms: entries(others),
        })}
      />,
    );
    const toggle = screen.getByRole("button", { name: /^飞书，3 个房间/ });
    // 绿底的勾后面跟条数，勾是图标不是字
    const mark = toggle.querySelector(".room-task.done");
    expect(mark?.querySelector("svg")).not.toBeNull();
    expect(mark?.textContent).toBe("2");
    expect(toggle.getAttribute("aria-label")).toBe("飞书，3 个房间，2 个任务做完了，你还没看结果");
  });

  it("折叠的组头上的 ✓ 写清是谁做完的；点 ✓ 跳到藏起来的房间里没看的，点别处照旧展开", () => {
    localStorage.setItem("superhive.room-groups-collapsed", '["feishu"]');
    const openUnseenDone = vi.fn();
    render(
      <RoomSidebar
        {...props({
          renderRoomItem,
          openUnseenDone,
          roomStatusOf: (item) =>
            item.id === "ddd"
              ? { ...idle, unseenDone: 2, unseenAgents: ["codex", "claude"] }
              : item.id === "zbot"
                ? { ...idle, unseenDone: 1, unseenAgents: ["codex"] }
                : idle,
          sidebarRooms: entries(others),
        })}
      />,
    );
    const toggle = screen.getByRole("button", { name: /^飞书，3 个房间/ });
    expect(toggle.getAttribute("aria-label")).toBe(
      "飞书，3 个房间，codex、claude 做完了 3 个任务，你还没看结果",
    );
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle.querySelector(".room-task.done svg")!);
    expect(openUnseenDone).toHaveBeenCalledWith(["zbot", "ddd"]);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle.querySelector(".room-group-name")!);
    expect(openUnseenDone).toHaveBeenCalledTimes(1);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("折叠的组头汇总藏起来房间的运行 Agent 图标，并在 aria-label 与悬停提示里列出名单", () => {
    localStorage.setItem("superhive.room-groups-collapsed", '["feishu"]');
    render(
      <RoomSidebar
        {...props({
          renderRoomItem,
          currentRoomId: "zbot",
          roomStatusOf: (item) =>
            item.id === "dafront"
              ? {
                  ...idle,
                  running: 1,
                  runningAgents: [{ name: "rd-claude", logo: "claude" }],
                }
              : item.id === "ddd"
                ? {
                    ...idle,
                    running: 1,
                    runningAgents: [{ name: "Codex", logo: "codex" }],
                  }
                : idle,
          sidebarRooms: entries(others),
        })}
      />,
    );
    const toggle = screen.getByRole("button", { name: /^飞书，3 个房间/ });
    expect(toggle.getAttribute("aria-label")).toBe(
      "飞书，3 个房间，2 个任务进行中：rd-claude、Codex",
    );
    const running = toggle.querySelector(".room-task.running");
    expect(running?.querySelector(".room-task-spinner.has-icon")).not.toBeNull();
    expect(running?.querySelector('.provider-logo[data-logo="claude"]')).not.toBeNull();
    expect(running?.querySelector(".room-task-count")?.textContent).toBe("2");
  });

  it("减少动态效果下，折叠飞书组里的房间因普通消息重排时，组头图标与名单顺序保持稳定", () => {
    localStorage.setItem("superhive.room-groups-collapsed", '["feishu"]');
    document.documentElement.dataset.reduceMotion = "true";
    try {
      const roomStatusOf = (item: RoomSummary) =>
        item.id === "dafront"
          ? {
              ...idle,
              running: 1,
              runningAgents: [
                {
                  id: "inv-early",
                  name: "Gemini",
                  logo: "gemini" as const,
                  startedAt: "2026-12-28T03:00:01.000Z",
                },
              ],
            }
          : item.id === "ddd"
            ? {
                ...idle,
                running: 1,
                runningAgents: [
                  {
                    id: "inv-late",
                    name: "Deepseek",
                    logo: "deepseek" as const,
                    startedAt: "2026-12-28T03:00:02.000Z",
                  },
                ],
              }
            : idle;
      const reordered = [...others].reverse();
      const { rerender } = render(
        <RoomSidebar
          {...props({
            renderRoomItem,
            currentRoomId: "zbot",
            roomStatusOf,
            sidebarRooms: entries(others),
          })}
        />,
      );
      const activeIcon = () =>
        screen
          .getByRole("button", { name: /^飞书，3 个房间/ })
          .querySelector<HTMLElement>('.room-task-spinner-icon[data-active="true"]')
          ?.getAttribute("data-running-logo");
      expect(activeIcon()).toBe("gemini");
      expect(
        screen.getByRole("button", { name: /^飞书，3 个房间/ }).getAttribute("aria-label"),
      ).toBe("飞书，3 个房间，2 个任务进行中：Gemini、Deepseek");

      // 两个隐藏房间交替有新消息导致活跃顺序翻转，运行任务不变时组头图标与名单都不跳变
      for (const list of [reordered, others, reordered]) {
        rerender(
          <RoomSidebar
            {...props({
              renderRoomItem,
              currentRoomId: "zbot",
              roomStatusOf,
              sidebarRooms: entries(list),
            })}
          />,
        );
        expect(activeIcon()).toBe("gemini");
        expect(
          screen.getByRole("button", { name: /^飞书，3 个房间/ }).getAttribute("aria-label"),
        ).toBe("飞书，3 个房间，2 个任务进行中：Gemini、Deepseek");
      }
    } finally {
      delete document.documentElement.dataset.reduceMotion;
    }
  });

  it("组放在跟着鼠标冻结顺序的那个列表里：停在飞书房间上时，新消息也不会把它们顶走", () => {
    const freezeRoomList = vi.fn();
    render(
      <RoomSidebar {...props({ renderRoomItem, freezeRoomList, sidebarRooms: entries(others) })} />,
    );
    fireEvent.pointerEnter(screen.getByRole("group", { name: "飞书" }).parentElement!);
    expect(freezeRoomList).toHaveBeenCalled();
  });

  it("组头右键、触屏的「⋯」打开分组菜单，带上组里的房间和折叠状态；「⋯」贴着按钮弹出", () => {
    const openRoomGroupMenu = vi.fn();
    render(
      <RoomSidebar
        {...props({ renderRoomItem, openRoomGroupMenu, sidebarRooms: entries(others) })}
      />,
    );
    const group = screen.getByRole("group", { name: "飞书" });
    fireEvent.contextMenu(within(group).getByRole("button", { name: /^飞书，3 个房间/ }));
    expect(openRoomGroupMenu).toHaveBeenCalledTimes(1);
    const [, target, anchor] = openRoomGroupMenu.mock.calls[0]!;
    expect(target).toMatchObject({ id: "group:feishu", label: "飞书", collapsed: false });
    expect(target.rooms.map((item: RoomSummary) => item.id)).toEqual(["dafront", "zbot", "ddd"]);
    expect(anchor).toBeUndefined();
    // 菜单里的「收起」走的就是组头的开关
    act(() => target.toggle());
    expect(
      screen.getByRole("button", { name: /^飞书，3 个房间/ }).getAttribute("aria-expanded"),
    ).toBe("false");

    const more = within(group).getByRole("button", { name: "飞书 分组的更多操作" });
    fireEvent.click(more);
    expect(openRoomGroupMenu).toHaveBeenCalledTimes(2);
    expect(openRoomGroupMenu.mock.calls[1]![2]).toBe(more);
    expect(openRoomGroupMenu.mock.calls[1]![1]).toMatchObject({ collapsed: true });
  });

  it("组里房间上的右键是房间自己的菜单，不打开分组菜单", () => {
    const openRoomGroupMenu = vi.fn();
    render(
      <RoomSidebar
        {...props({ renderRoomItem, openRoomGroupMenu, sidebarRooms: entries(others) })}
      />,
    );
    fireEvent.contextMenu(document.querySelector('[data-room="zbot"]')!);
    expect(openRoomGroupMenu).not.toHaveBeenCalled();
  });
});

/** 置顶区用真的 useRoomReorder：Alt + ↑/↓ 写回整份置顶顺序，房间摘要跟着本地改好 */
function PinnedSidebar({
  initial,
  patch = {},
}: {
  initial: RoomSummary[];
  patch?: Partial<Props>;
}) {
  const [rooms, setRooms] = useState(initial);
  const sidebarRooms = entries(rooms);
  const roomReorder = useRoomReorder(
    sidebarRooms.pinned.map((entry) => entry.id),
    (next) => setRooms((current) => applyPinOrder(current, next)),
  );
  return (
    <RoomSidebar
      {...props({
        renderRoomItem: (item, index, pinned) => (
          <div
            key={item.id}
            className="room-item"
            data-room={item.id}
            {...(pinned ? roomReorder.itemProps(item.id) : {})}
          >
            <button type="button" className="room-item-main">
              # {item.name}
            </button>
          </div>
        ),
        roomReorder,
        sidebarRooms,
        ...patch,
      })}
    />
  );
}

describe("sidebar 整组置顶的飞书组", () => {
  const rooms = [
    room("general", { pinned: 0 }),
    room("pinned-feishu", { imGroups: 1, pinned: 2, groupPinned: 1 }),
    room("dafront", { imGroups: 1, groupPinned: 1 }),
    room("autoclaw"),
    room("ddd", { imGroups: 1, groupPinned: 1 }),
  ];

  const pinnedOrder = () => {
    const area = screen.getByRole("group", { name: "已置顶" });
    return [
      ...area.querySelectorAll<HTMLElement>(":scope > [data-room], :scope > [data-group]"),
    ].map((element) => element.dataset.room ?? `group:${element.dataset.group}`);
  };

  it("整组置顶后是置顶区里的一项，和置顶的房间按置顶顺序排；下面不再有这一组，单独置顶的飞书房间不重复", () => {
    const { container } = render(<PinnedSidebar initial={rooms} />);
    expect(pinnedOrder()).toEqual(["general", "group:feishu", "pinned-feishu"]);
    const groups = screen.getAllByRole("group", { name: "飞书" });
    expect(groups).toHaveLength(1);
    expect(roomIds(groups[0]!)).toEqual(["dafront", "ddd"]);
    expect(roomIds(container.querySelector(".room-scroll")!)).toEqual([
      "general",
      "dafront",
      "ddd",
      "pinned-feishu",
      "autoclaw",
    ]);
    // 置顶区标题统一带纤细图钉，整组置顶的组头不再重复挂图钉，仍保留快捷键与可拖提示
    const pinnedGroup = screen.getByRole("group", { name: "已置顶" });
    expect(pinnedGroup.querySelector(".room-pinned-heading .room-item-pin")).not.toBeNull();
    const toggle = within(groups[0]!).getByRole("button", { name: /^飞书，2 个房间/ });
    expect(toggle.querySelector(".room-item-pin")).toBeNull();
    expect(toggle.getAttribute("aria-keyshortcuts")).toBe("Alt+ArrowUp Alt+ArrowDown");
    expect(groups[0]!.classList.contains("pinned")).toBe(true);
  });

  it("组头上按 Alt + ↑/↓ 和置顶的房间换位置，焦点留在组头", async () => {
    render(<PinnedSidebar initial={rooms} />);
    const toggle = () => screen.getByRole("button", { name: /^飞书，2 个房间/ });
    toggle().focus();
    fireEvent.keyDown(toggle(), { key: "ArrowUp", altKey: true });
    expect(pinnedOrder()).toEqual(["group:feishu", "general", "pinned-feishu"]);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(document.activeElement).toBe(toggle());
    fireEvent.keyDown(toggle(), { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(toggle(), { key: "ArrowDown", altKey: true });
    expect(pinnedOrder()).toEqual(["general", "pinned-feishu", "group:feishu"]);
  });

  it("在组里的房间上按 Alt + ↑/↓ 不会挪动整组", () => {
    render(<PinnedSidebar initial={rooms} />);
    const inside = document.querySelector<HTMLElement>('[data-room="dafront"] button')!;
    fireEvent.keyDown(inside, { key: "ArrowUp", altKey: true });
    expect(pinnedOrder()).toEqual(["general", "group:feishu", "pinned-feishu"]);
  });

  it("取消整组置顶后回到下面，按组里最活跃的房间排位", () => {
    const unpinned = applyPinOrder(rooms, ["general", "pinned-feishu"]);
    const { container } = render(<PinnedSidebar initial={unpinned} />);
    expect(pinnedOrder()).toEqual(["general", "pinned-feishu"]);
    expect(roomIds(container.querySelector(".room-list:not(.pinned)")!)).toEqual([
      "dafront",
      "ddd",
      "autoclaw",
    ]);
  });

  it("整组置顶时折叠、当前房间照样露在组头下面；停在组上也冻结组里房间的先后", () => {
    localStorage.setItem("superhive.room-groups-collapsed", '["feishu"]');
    const freezeRoomList = vi.fn();
    render(<PinnedSidebar initial={rooms} patch={{ currentRoomId: "ddd", freezeRoomList }} />);
    const group = screen.getByRole("group", { name: "飞书" });
    expect(roomIds(group)).toEqual(["ddd"]);
    fireEvent.pointerEnter(group);
    expect(freezeRoomList).toHaveBeenCalled();
  });
});

describe("sidebar 里别人的房间", () => {
  const servers: DesktopRemoteServer[] = [
    {
      origin: "http://10.0.0.2:8787",
      host: "10.0.0.2:8787",
      url: "http://10.0.0.2:8787/#kx001",
      lastOpenedAt: "2026-12-04T09:00:00Z",
      open: true,
      name: "小明的 Hive",
      reportedAt: "2026-12-04T09:05:00Z",
      rooms: [
        {
          id: "kx001",
          name: "设计评审",
          unread: false,
          mention: false,
          attention: 0,
          running: 0,
          current: false,
        },
      ],
    },
  ];
  /** 侧栏拿到的那份：桌面端的能力加上按服务器合好的房间 */
  const remoteState = (list: DesktopRemoteServer[]): RemoteServersState => {
    const remote = {
      list: vi.fn(async () => list),
      open: vi.fn(async () => true),
      remove: vi.fn(async () => true),
      onChange: () => () => undefined,
      onJoinRequest: () => () => undefined,
    };
    const groups = buildRemoteGroups(list, []);
    return {
      remote,
      ready: true,
      groups,
      guest: remoteGuestRooms(groups),
      shown: undefined,
      openRoom: vi.fn(),
      showLocal: vi.fn(),
      openWindow: vi.fn(),
      openEntryWindow: vi.fn(),
      refreshJoins: vi.fn(),
      forget: vi.fn(async () => undefined),
      canForget: true,
      hive: undefined,
      mentions: [],
      setPushMentions: undefined,
    };
  };

  it("并进房间列表：按传进来的先后画在本机房间之间，名字右边只有一个 ↗ 图标（对方 Hive 是谁在悬停里）；「房间列表」的数把它们算进去", () => {
    const state = remoteState(servers);
    const { container } = render(
      <RoomSidebar
        {...props({
          renderRoomItem,
          activeRoomCount: 2,
          sidebarRooms: {
            pinned: [],
            others: [{ kind: "room", id: "general", room: room("general") }, ...state.guest],
          },
          remote: state,
        })}
      />,
    );
    expect(roomIds(container.querySelector(".room-scroll")!)).toEqual(["general", "kx001"]);
    const item = container.querySelector<HTMLElement>('.remote-room[data-room="kx001"]')!;
    expect(item.querySelector(".room-item-name")?.textContent).toBe("# 设计评审");
    // 不撞名：图标后不写服务器名，谁的 Hive 写在图标的读屏名字和悬停里
    const tag = item.querySelector<HTMLElement>(".room-item-remote")!;
    expect(tag.textContent).toBe("");
    expect(tag.classList.contains("named")).toBe(false);
    expect(tag.getAttribute("aria-label")).toBe("小明的 Hive（10.0.0.2:8787）");
    expect(
      screen.getByText("房间列表").parentElement?.querySelector(".panel-meta")?.textContent,
    ).toBe("3");
    // 这个服务器的房间你都进得去、没有只带 Agent 进去的：最下面不再列「你的 Agent 在别人的服务器上」
    expect(screen.queryByRole("group", { name: "你的 Agent 在别人的服务器上" })).toBeNull();
    fireEvent.click(within(item).getByRole("button", { name: /^# 设计评审/ }));
    expect(state.openRoom).toHaveBeenCalledWith(state.guest[0]);
    expect(item.classList.contains("active")).toBe(false);
  });

  it("列表里另有同名的房间（本机的、别的服务器上的，不分大小写）：图标后写短服务器名，不撞名的不写", () => {
    const other: DesktopRemoteServer = {
      origin: "http://10.253.210.185:8787",
      host: "10.253.210.185:8787",
      url: "http://10.253.210.185:8787/#build",
      lastOpenedAt: "2026-12-04T09:00:00Z",
      open: true,
      reportedAt: "2026-12-04T09:05:00Z",
      rooms: ["Build", "zwork", "设计评审"].map((name) => ({
        id: name.toLowerCase(),
        name,
        unread: false,
        mention: false,
        attention: 0,
        running: 0,
        current: false,
      })),
    };
    const state = remoteState([...servers, other]);
    const { container } = render(
      <RoomSidebar
        {...props({
          renderRoomItem,
          sidebarRooms: {
            pinned: [{ kind: "room", id: "build", room: room("build") }],
            others: [{ kind: "room", id: "general", room: room("general") }, ...state.guest],
          },
          remote: state,
        })}
      />,
    );
    const tagOf = (origin: string, roomId: string) =>
      container.querySelector<HTMLElement>(
        `.remote-room[data-origin="${origin}"][data-room="${roomId}"] .room-item-remote`,
      )!;
    // 本机置顶的 build 和对方的 Build 撞名：只有地址的服务器写地址，去掉默认端口
    expect(tagOf(other.origin, "build").textContent).toBe("10.253.210.185");
    expect(tagOf(other.origin, "build").classList.contains("named")).toBe(true);
    // 两台服务器上都有「设计评审」：两行都写，有名字的写名字
    expect(tagOf("http://10.0.0.2:8787", "kx001").textContent).toBe("小明的 Hive");
    expect(tagOf(other.origin, "设计评审".toLowerCase()).textContent).toBe("10.253.210.185");
    // 不撞名的只留图标
    expect(tagOf(other.origin, "zwork").textContent).toBe("");
    expect(tagOf(other.origin, "zwork").getAttribute("aria-label")).toBe("10.253.210.185:8787");
  });

  it("主窗口右边正放着这个房间：这一行标成当前房间（同一个服务器的别的房间不标）", () => {
    const state = {
      ...remoteState(servers),
      shown: { origin: "http://10.0.0.2:8787", roomId: "kx001" },
    };
    const { container } = render(
      <RoomSidebar
        {...props({
          renderRoomItem,
          sidebarRooms: { pinned: [], others: state.guest },
          remote: state,
        })}
      />,
    );
    const item = container.querySelector<HTMLElement>('.remote-room[data-room="kx001"]')!;
    expect(item.classList.contains("active")).toBe(true);
    expect(
      within(item)
        .getByRole("button", { name: /^# 设计评审/ })
        .getAttribute("aria-current"),
    ).toBe("true");
    for (const other of container.querySelectorAll('.remote-room:not([data-room="kx001"])'))
      expect(other.classList.contains("active")).toBe(false);
  });

  it("右键这一行打开它的菜单（在新窗口打开、忘掉这个服务器），带的是这一项", () => {
    const state = remoteState(servers);
    const openRemoteRoomMenu = vi.fn();
    const { container } = render(
      <RoomSidebar
        {...props({
          renderRoomItem,
          sidebarRooms: { pinned: [], others: state.guest },
          remote: state,
          openRemoteRoomMenu,
        })}
      />,
    );
    const item = container.querySelector<HTMLElement>(".remote-room")!;
    fireEvent.contextMenu(item, { clientX: 40, clientY: 80 });
    expect(openRemoteRoomMenu).toHaveBeenCalledTimes(1);
    const entry = openRemoteRoomMenu.mock.calls[0]![1] as RemoteGuestRoom;
    expect(entry.origin).toBe("http://10.0.0.2:8787");
    expect(entry.room.id).toBe("kx001");
  });

  it("没有别人的房间时「房间列表」的数照旧只算本机房间；浏览器里打开（没传 remote）最下面什么都没有", () => {
    render(
      <RoomSidebar
        {...props({
          renderRoomItem,
          activeRoomCount: 2,
          sidebarRooms: {
            pinned: [],
            others: [{ kind: "room", id: "general", room: room("general") }],
          },
        })}
      />,
    );
    expect(
      screen.getByText("房间列表").parentElement?.querySelector(".panel-meta")?.textContent,
    ).toBe("2");
    expect(document.querySelector(".remote-servers")).toBeNull();
    expect(document.querySelector(".remote-room")).toBeNull();
  });
});

describe("侧栏房间行布局与置顶视觉（#25805）", () => {
  const shellCss = readFileSync(path.join(import.meta.dirname, "styles/shell.css"), "utf8");
  const sessionsCss = readFileSync(
    path.join(import.meta.dirname, "styles/room-sessions.css"),
    "utf8",
  );

  it("置顶区渲染轻标题与线性图钉，无置顶房间时不渲染标题", () => {
    const { container, rerender } = render(
      <RoomSidebar
        {...props({
          renderRoomItem: (item) => (
            <div key={item.id} className="room-item" data-room={item.id}>
              # {item.name}
            </div>
          ),
          sidebarRooms: {
            pinned: [
              { kind: "room", id: "build", room: room("build", { pinned: 0 }) },
              { kind: "room", id: "zwork", room: room("zwork", { pinned: 1 }) },
            ],
            others: [{ kind: "room", id: "docs", room: room("docs") }],
          },
        })}
      />,
    );
    const pinnedGroup = screen.getByRole("group", { name: "已置顶" });
    const heading = pinnedGroup.querySelector(".room-pinned-heading");
    expect(heading?.textContent).toContain("已置顶");
    expect(heading?.querySelector(".panel-meta")?.textContent).toBe("2");
    const pinSvg = heading?.querySelector<SVGSVGElement>("svg.room-item-pin");
    expect(pinSvg).not.toBeNull();
    expect(pinSvg?.getAttribute("fill")).toBe("none");
    expect(pinSvg?.getAttribute("stroke")).toBe("currentColor");

    rerender(
      <RoomSidebar
        {...props({
          renderRoomItem: (item) => (
            <div key={item.id} className="room-item" data-room={item.id}>
              # {item.name}
            </div>
          ),
          sidebarRooms: {
            pinned: [],
            others: [{ kind: "room", id: "docs", room: room("docs") }],
          },
        })}
      />,
    );
    expect(container.querySelector(".room-pinned-heading")).toBeNull();
  });

  it("操作按钮组默认绝对定位隐藏不占位，悬停或键盘聚焦才显现；触屏隐藏动作组只留「⋯」", () => {
    expect(shellCss).toMatch(
      /\.room-item-actions\s*\{[^}]*position:\s*absolute;[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/,
    );
    expect(shellCss).toMatch(
      /\.room-item-row:is\(:hover,\s*:has\(:focus-visible\)\)\s*\.room-item-actions\s*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/,
    );
    // 禁止把齿轮放回文档流占死宽
    expect(sessionsCss).not.toMatch(/\.room-item-manage\s*\{[^}]*position:\s*static/);
    // 触屏下隐藏桌面动作组，避免满屏 + 和齿轮
    const touchIdx = shellCss.indexOf(
      "@media (any-hover: none) and (pointer: coarse) {\n  .room-item .btn.room-item-more",
    );
    expect(touchIdx).toBeGreaterThan(-1);
    const touchSlice = shellCss.slice(touchIdx, touchIdx + 600);
    expect(touchSlice).toMatch(/\.room-item\s+\.room-item-actions\s*\{[^}]*display:\s*none;/);
  });

  it("按实际行宽收起多个状态旁的双按钮，保留房间菜单和键盘入口", () => {
    expect(shellCss).toMatch(/\.room-item-row\s*\{[^}]*container: room-row \/ inline-size;/);
    const narrow = shellCss
      .split("@container room-row (max-width: 224px)")[1]
      ?.split("@container")[0];
    expect(narrow).toContain("--room-action-space: 30px");
    expect(narrow).toMatch(
      /\.has-task-pair \.room-item-actions:has\(\.room-item-manage\)\s*\{\s*display: none/,
    );
    expect(narrow).toMatch(
      /\.has-task-pair:has\(\.room-item-manage\) \.btn\.room-item-more\s*\{[^}]*display: inline-flex/,
    );
    expect(narrow).toContain(
      ".has-task-pair:is(:hover, :has(:focus-visible)) .room-item-menu-slot",
    );
  });

  it("飞书组头、已置顶标题、带子会话与普通房间共用左侧 20px 垂直基准线（#25819）", () => {
    expect(shellCss).toMatch(/\.room-pinned-heading-icon\s*\{[^}]*width:\s*20px;/);
    expect(shellCss).toMatch(/\.room-group-chevron\s*\{[^}]*width:\s*20px;/);
    expect(shellCss).toMatch(/\.room-drag-handle\s*\{[^}]*width:\s*20px;/);
    expect(shellCss).toMatch(/\.room-item-main\s*\{[^}]*padding:\s*0\s+10px\s+0\s+20px;/);
    expect(sessionsCss).toMatch(
      /\.room-item\s+\.btn\.session-expand\s*\{[^}]*--btn-height:\s*20px;/,
    );
    expect(sessionsCss).toMatch(
      /\.room-item-row:has\(\.session-expand\)\s+\.room-item-main\s*\{[^}]*padding-left:\s*0;/,
    );
  });

  it("触屏下置顶带子会话的房间与整组置顶的飞书组头不右偏，统一对齐 24px 左侧轨道（#25872）", () => {
    expect(sessionsCss).not.toContain(".room-item-row:has(.room-drag-handle) .btn.session-expand");
    expect(shellCss).not.toContain(".room-group.pinned .room-group-toggle");
    expect(shellCss).not.toContain(".room-group.pinned .room-group-head .room-drag-handle");
    expect(shellCss).toMatch(
      /\.room-pinned-heading-icon,\s*\.room-group-chevron\s*\{[^}]*width:\s*24px;/,
    );
    expect(sessionsCss).toMatch(
      /@media\s*\(any-hover:\s*none\)\s*and\s*\(pointer:\s*coarse\)\s*\{[^}]*\.room-item\s+\.btn\.session-expand\s*\{[^}]*--btn-height:\s*24px;/,
    );
  });
});
