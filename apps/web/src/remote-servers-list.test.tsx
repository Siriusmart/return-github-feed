// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GuestServer, RemoteJoin, RemoteMention } from "@superhive/protocol";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  GUEST_ROOMS_LIVE_POLL_MS,
  RemoteRoomRow,
  RemoteServerList,
  useRemoteServers,
  type RemoteAgentRoomMenu,
  type RemoteServersState,
} from "./remote-servers-list";
import type { RemoteAgentRoom, RemoteGuestRoom } from "./remote-servers-model";
import type { DesktopRemoteApi, DesktopRemoteRoom, DesktopRemoteServer } from "./desktop-bridge";
import { storedRemoteGroupsCollapsedKey, storedRemoteSessionPinsKey } from "./app-storage";
import type { LocalAgentsState } from "./local-agents";
import { hoverTooltip } from "./test-hover";
import { notifyGuestRoomsChanged, type GuestRoomsApi } from "./guest-rooms-api";
import { emitRemoteRoomsEvent } from "./remote-rooms-events";

const terminal = {
  create: async () => ({ id: "t", shell: "zsh", cwd: "/" }),
  write: () => undefined,
  resize: () => undefined,
  kill: () => undefined,
  onData: () => () => undefined,
  onExit: () => () => undefined,
  onNewRequest: () => () => undefined,
};

const room = (id: string, extra: Partial<DesktopRemoteRoom> = {}) => ({
  id,
  name: `房间 ${id}`,
  unread: false,
  mention: false,
  attention: 0,
  running: 0,
  current: false,
  ...extra,
});

const servers: DesktopRemoteServer[] = [
  {
    origin: "http://10.0.0.2:8787",
    host: "10.0.0.2:8787",
    url: "http://10.0.0.2:8787/#kx001",
    lastOpenedAt: "2026-12-04T09:00:00Z",
    open: true,
    name: "小明的 Hive",
    reportedAt: new Date(Date.now() - 5_000).toISOString(),
    rooms: [
      room("kx001", { name: "设计评审", unread: true, mention: true, attention: 2, running: 1 }),
      room("general", { current: true }),
    ],
  },
  {
    origin: "http://10.0.0.3:8787",
    host: "10.0.0.3:8787",
    url: "http://10.0.0.3:8787/#design",
    lastOpenedAt: "2026-12-04T08:00:00Z",
    open: false,
    reportedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    rooms: [room("design", { name: "设计" })],
  },
];

function join(
  id: string,
  server: string,
  roomId: string | null,
  name: string,
  status: RemoteJoin["status"],
): RemoteJoin {
  return {
    id,
    server,
    roomId,
    name,
    runtime: "claude",
    access: "read-only",
    cwd: null,
    model: null,
    pid: 100,
    background: true,
    status,
    rooms: [],
    startedAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    stoppedAt: null,
    logFile: null,
    canRestart: true,
    lastError: null,
  };
}

const joins: RemoteJoin[] = [
  join("join-1", "http://10.0.0.2:8787", "kx002", "guest-bot", "online"),
  join("join-2", "http://10.0.0.2:8787", "kx002", "review-bot", "stopped"),
  join("join-3", "http://10.0.0.9:8787", "ops", "ops-bot", "connecting"),
  join("join-4", "http://10.0.0.3:8787", "design", "design-bot", "online"),
];

function installBridge(list: unknown = servers, extra: Partial<DesktopRemoteApi> = {}) {
  let listener: ((next: unknown) => void) | undefined;
  const remote: DesktopRemoteApi = {
    ...extra,
    list: vi.fn(async () => list as DesktopRemoteServer[]),
    open: vi.fn(async () => true),
    remove: vi.fn(async () => true),
    onChange: vi.fn((next) => {
      listener = next as (next: unknown) => void;
      return () => {
        listener = undefined;
      };
    }),
    onJoinRequest: () => () => undefined,
  };
  window.superhiveDesktop = { version: 1, platform: "darwin", terminal, remote };
  return { remote, push: (next: unknown) => act(() => listener?.(next)) };
}

function installLocal(list: RemoteJoin[] | Error = joins) {
  const remoteJoins = vi.fn(async () => {
    if (list instanceof Error) throw list;
    return list;
  });
  const local = { enabled: true, remoteJoins } as unknown as Pick<
    LocalAgentsState,
    "enabled" | "remoteJoins"
  >;
  return { local, remoteJoins };
}

type Menu = (
  event: ReactMouseEvent<HTMLElement>,
  entry: RemoteGuestRoom,
  anchor?: HTMLElement,
) => void;

/** 像房间列表那样：并进来的房间一行行画出来，最下面接「你的 Agent 在别人的服务器上」 */
function Harness({
  local,
  openRemoteJoins,
  openRemoteRoomMenu,
  onAgentMenu,
  canManage,
  onState,
}: {
  local: Pick<LocalAgentsState, "enabled" | "remoteJoins"> | undefined;
  openRemoteJoins?: (joinId: string) => void;
  openRemoteRoomMenu?: Menu;
  onAgentMenu?: RemoteAgentRoomMenu;
  canManage?: boolean;
  /** 每次渲染把 hook 的结果交出去（看 ready 什么时候变） */
  onState?: (state: RemoteServersState) => void;
}) {
  const state = useRemoteServers(local);
  onState?.(state);
  return (
    <>
      <div className="room-list">
        {state.guest.map((entry) => (
          <RemoteRoomRow
            key={entry.id}
            entry={entry}
            active={state.shown?.origin === entry.origin && state.shown.roomId === entry.room.id}
            inWindow={!state.remote?.show || entry.window}
            onOpen={(target) => state.openRoom(target)}
            onMenu={openRemoteRoomMenu}
          />
        ))}
      </div>
      <RemoteServerList
        state={state}
        openRemoteJoins={openRemoteJoins}
        onAgentMenu={onAgentMenu}
        canManage={canManage}
      />
    </>
  );
}

const row = (name: RegExp) =>
  screen.getByRole("button", { name }).closest<HTMLElement>(".room-item")!;

afterEach(() => {
  cleanup();
  delete window.superhiveDesktop;
  localStorage.clear();
});

describe("别人的房间并进房间列表", () => {
  it("你去过的：一行，名字右边只有 ↗ 图标（对方 Hive 是谁在悬停里），未读、@ 我、等你处理的标记和本机房间行同一套；只有 Agent 在的房间留在最下面", async () => {
    installBridge();
    const { local } = installLocal();
    render(<Harness local={local} />);
    const group = await screen.findByRole("group", { name: "你的 Agent 在别人的服务器上" });
    // 最下面只剩还有只有 Agent 在的房间的服务器：10.0.0.3 的房间你都进得去，不再列
    const sections = within(group).getAllByRole("group");
    expect(sections.map((section) => section.getAttribute("aria-label"))).toEqual([
      "小明的 Hive",
      "10.0.0.9:8787",
    ]);

    const design = row(/^# 设计评审/);
    expect(design.getAttribute("data-origin")).toBe("http://10.0.0.2:8787");
    expect(design.getAttribute("data-room")).toBe("kx001");
    expect(design.className).toContain("remote-room");
    expect(
      within(design)
        .getByRole("button", { name: /^# 设计评审/ })
        .getAttribute("aria-label"),
    ).toBe(
      "# 设计评审，小明的 Hive（10.0.0.2:8787），2 个任务需要处理，有人 @ 你，有未读消息，1 个任务进行中",
    );
    expect(design.querySelector(".room-task.attention")?.textContent).toBe("2");
    expect(design.querySelector(".room-task.mention")?.textContent).toBe("@");
    expect(design.querySelector(".room-task.running")).not.toBeNull();
    expect(design.querySelector(".room-unread")).not.toBeNull();
    // 标签只剩图标（不撞名不写服务器名）；读屏名字和悬停说清是谁的 Hive、地址
    const tag = design.querySelector<HTMLElement>(".room-item-remote")!;
    expect(tag.textContent).toBe("");
    expect(tag.getAttribute("aria-label")).toBe("小明的 Hive（10.0.0.2:8787）");
    expect(tag.hasAttribute("data-stale")).toBe(false);
    expect(tag.querySelectorAll("svg")).toHaveLength(1);
    // 对方窗口里正开着的房间：标签里带个小圆点，不画成本机的「当前房间」（常亮的只有一个）
    const current = row(/^# 房间 general/);
    expect(current.classList.contains("active")).toBe(false);
    expect(current.querySelector(".remote-server-open-dot")).not.toBeNull();
    expect(design.querySelector(".remote-server-open-dot")).toBeNull();
    expect(
      within(current)
        .getByRole("button", { name: /^# 房间 general/ })
        .getAttribute("aria-label"),
    ).toBe("# 房间 general，小明的 Hive（10.0.0.2:8787），窗口已打开");
    // 窗口没开着的服务器：标签里带个小时钟，悬停说这是什么时候的数；没有「窗口已打开」的圆点
    const closed = row(/^# 设计，10\.0\.0\.3:8787，/);
    expect(closed.querySelector(".remote-server-open-dot")).toBeNull();
    const closedTag = closed.querySelector<HTMLElement>(".room-item-remote")!;
    expect(closedTag.textContent).toBe("");
    expect(closedTag.getAttribute("data-stale")).toBe("closed");
    expect(closedTag.querySelectorAll("svg")).toHaveLength(2);
    expect(closedTag.getAttribute("aria-label")).toBe(
      "10.0.0.3:8787，还没打开，显示的是对方页面上次汇报的，5 分钟前",
    );
    expect(await hoverTooltip(closed.querySelector(".room-item-main") ?? closed)).toBe(
      "在单独的窗口里打开 # 设计\n在 10.0.0.3:8787 上\n你的 Agent：design-bot 在这个房间里",
    );
    // 你进得去的房间里也有你的 Agent：不另占一行，写在读屏名字和悬停里；都在线时右边也没有标记
    expect(
      within(closed)
        .getByRole("button", { name: /^# 设计，/ })
        .getAttribute("aria-label"),
    ).toBe("# 设计，10.0.0.3:8787，你的 Agent：design-bot 在这个房间里");
    expect(closed.querySelector(".remote-agents")).toBeNull();
    expect(closed.querySelector(".remote-agent")).toBeNull();
    expect(closed.querySelector(".room-agents-away")).toBeNull();
    expect(design.querySelector(".remote-agents")).toBeNull();

    // 最下面的组头：写服务器名字和只有 Agent 在的房间数；窗口开着带小圆点
    const [first, agentOnly] = sections;
    expect(within(first!).getByText("小明的 Hive").textContent).toBe("小明的 Hive");
    expect(within(first!).getByLabelText("窗口已打开")).not.toBeNull();
    const toggle = within(first!)
      .getAllByRole("button")
      .find((button) => button.getAttribute("aria-expanded") !== null)!;
    expect(toggle.getAttribute("aria-label")).toBe("小明的 Hive，1 个房间只有你的 Agent 在");
    // 只有 Agent 在的房间（kx002 你没进去过）：同一个房间的两个 Agent 并成一行；在线的只写名字，不在线的才写状态
    const agentRoom = within(first!).getByRole("button", {
      name: /^# kx002，guest-bot · 在线、review-bot · 已离线，打开设置$/,
    });
    expect(
      [...agentRoom.querySelectorAll(".remote-agent")].map((item) => item.textContent),
    ).toEqual(["guest-bot", "review-bot已离线"]);
    expect(agentRoom.querySelector(".remote-agent.running .remote-agent-status")).toBeNull();
    expect(agentRoom.querySelector(".remote-agent.stopped .local-agent-dot")).not.toBeNull();
    expect(within(first!).queryByRole("button", { name: /^# 设计评审/ })).toBeNull();
    // 只有 Agent 在的服务器也列出来：组头和一行房间，没有忘掉
    expect(within(agentOnly!).getAllByRole("button")).toHaveLength(2);
    expect(within(agentOnly!).queryByRole("button", { name: /忘掉/ })).toBeNull();
  });

  it("老版本桌面端：点你去过的房间在单独的窗口里打开那个房间（对方的地址加 # 房间）；点只有 Agent 在的房间打开设置里对应那一行", async () => {
    const { remote } = installBridge();
    const { local } = installLocal();
    const openRemoteJoins = vi.fn();
    render(<Harness local={local} openRemoteJoins={openRemoteJoins} />);
    fireEvent.click(await screen.findByRole("button", { name: /^# 设计评审/ }));
    expect(remote.open).toHaveBeenCalledWith("http://10.0.0.2:8787/#kx001");
    fireEvent.click(screen.getByRole("button", { name: /^# 房间 general/ }));
    expect(remote.open).toHaveBeenLastCalledWith("http://10.0.0.2:8787/#general");
    fireEvent.click(screen.getByRole("button", { name: /^# 设计，10\.0\.0\.3:8787，/ }));
    expect(remote.open).toHaveBeenLastCalledWith("http://10.0.0.3:8787/#design");
    fireEvent.click(screen.getByRole("button", { name: /^# kx002/ }));
    expect(openRemoteJoins).toHaveBeenCalledWith("join-1");
    expect(remote.open).toHaveBeenCalledTimes(3);
  });

  it("右键、触屏的「⋯」都打开这一行的菜单（在新窗口打开、忘掉这个服务器），带的是这一项", async () => {
    installBridge();
    const { local } = installLocal();
    const menu = vi.fn();
    render(<Harness local={local} openRemoteRoomMenu={menu} />);
    const design = (
      await screen.findAllByRole("button", { name: /^# 设计评审/ })
    )[0]!.closest<HTMLElement>(".room-item")!;
    fireEvent.contextMenu(design, { clientX: 40, clientY: 80 });
    expect(menu).toHaveBeenCalledTimes(1);
    const [event, entry] = menu.mock.calls[0]! as [ReactMouseEvent<HTMLElement>, RemoteGuestRoom];
    expect(event.type).toBe("contextmenu");
    expect(entry.id).toBe("remote:http://10.0.0.2:8787#kx001");
    expect(entry.room.name).toBe("设计评审");
    expect(entry.serverName).toBe("小明的 Hive");
    expect(menu.mock.calls[0]).toHaveLength(2);
    const more = within(design).getByRole("button", { name: "设计评审 房间的更多操作" });
    fireEvent.click(more);
    expect(menu).toHaveBeenLastCalledWith(expect.anything(), entry, more);
  });

  it("组能折叠：折叠后只有 Agent 在的房间收起；刷新后还记得；再点一次展开", async () => {
    installBridge();
    const { local } = installLocal();
    render(<Harness local={local} />);
    const first = (await screen.findAllByRole("group", { name: "小明的 Hive" }))[0]!;
    const toggle = within(first)
      .getAllByRole("button")
      .find((button) => button.getAttribute("aria-expanded") !== null)!;
    expect(first.classList.contains("collapsed")).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // 组上挂着 collapsed，箭头按它转过去（rd #634：原来只有飞书分组的箭头会转，收起了看着还像展开的）
    expect(first.classList.contains("collapsed")).toBe(true);
    expect(first.querySelector(".room-group-chevron")).not.toBeNull();
    expect(within(first).queryByRole("button", { name: /^# kx002/ })).toBeNull();
    expect(JSON.parse(localStorage.getItem(storedRemoteGroupsCollapsedKey) ?? "[]")).toEqual([
      "http://10.0.0.2:8787",
    ]);
    cleanup();
    render(<Harness local={local} />);
    const again = (await screen.findAllByRole("group", { name: "小明的 Hive" }))[0]!;
    const toggleAgain = within(again)
      .getAllByRole("button")
      .find((button) => button.getAttribute("aria-expanded") !== null)!;
    expect(toggleAgain.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggleAgain);
    expect(within(again).queryByRole("button", { name: /^# kx002/ })).not.toBeNull();
  });

  it("折叠时箭头转过去：样式表里组折叠的规则也管「你的 Agent 在别人的服务器上」的组", () => {
    const css = readFileSync(path.join(import.meta.dirname, "styles/shell.css"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\s+/g, " ");
    const rule = /([^{}]+)\{ transform: rotate\(-90deg\); \}/g;
    const selectors = [...css.matchAll(rule)].flatMap((match) =>
      match[1]!.split(",").map((selector) => selector.trim()),
    );
    expect(selectors).toContain(".room-group.collapsed .room-group-chevron");
    expect(selectors).toContain(".remote-server-group.collapsed .room-group-chevron");
  });

  it("只有 Agent 在的房间：点一下、右键都弹出这一行的菜单（不用去终端，也不用先进设置）", async () => {
    installBridge();
    const { local } = installLocal();
    const menu = vi.fn<RemoteAgentRoomMenu>();
    const openRemoteJoins = vi.fn();
    render(<Harness local={local} onAgentMenu={menu} openRemoteJoins={openRemoteJoins} />);
    const button = await screen.findByRole("button", {
      name: /^# kx002，guest-bot · 在线、review-bot · 已离线，更多操作$/,
    });
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    fireEvent.click(button);
    expect(menu).toHaveBeenCalledTimes(1);
    const [event, target] = menu.mock.calls[0]! as [ReactMouseEvent<HTMLElement>, RemoteAgentRoom];
    expect(event.type).toBe("click");
    expect(target.roomId).toBe("kx002");
    expect(target.agents.map((item) => item.id)).toEqual(["join-1", "join-2"]);
    // 有菜单时点一下不再直接跳到设置（菜单里有「在设置里查看」）
    expect(openRemoteJoins).not.toHaveBeenCalled();
    fireEvent.contextMenu(button.closest(".room-item")!, { clientX: 20, clientY: 30 });
    expect(menu).toHaveBeenCalledTimes(2);
    expect((menu.mock.calls[1]![0] as ReactMouseEvent).type).toBe("contextmenu");
    expect(menu.mock.calls[1]![1]).toBe(target);
    // 悬停说清这是谁、能做什么
    expect(await hoverTooltip(button)).toBe(
      "你的 guest-bot、review-bot（已离线） 在这个房间里，你本人没进去。点一下可以让它离线、退出房间",
    );
  });

  it("那一行的悬停说明跟着状态写：离线了说能重新上线，不记得启动参数的只能退出房间，这台设备管不了时只说去设置里看", async () => {
    installBridge([]);
    const stopped = join("join-9", "http://10.0.0.9:8787", "build", "macmini-bee", "stopped");
    const { local } = installLocal([stopped]);
    const menu = vi.fn<RemoteAgentRoomMenu>();
    render(<Harness local={local} onAgentMenu={menu} />);
    const button = await screen.findByRole("button", { name: /^# build，/ });
    expect(await hoverTooltip(button)).toBe(
      "你的 macmini-bee 在这个房间里，现在离线，你本人没进去。点一下可以让它重新上线、退出房间",
    );
    cleanup();
    const { local: noRestart } = installLocal([{ ...stopped, canRestart: false }]);
    render(<Harness local={noRestart} onAgentMenu={menu} />);
    expect(await hoverTooltip(await screen.findByRole("button", { name: /^# build，/ }))).toBe(
      "你的 macmini-bee 在这个房间里，现在离线，你本人没进去。点一下可以让它退出房间",
    );
    cleanup();
    const { local: online } = installLocal([{ ...stopped, status: "online" }]);
    render(<Harness local={online} onAgentMenu={menu} canManage={false} />);
    expect(await hoverTooltip(await screen.findByRole("button", { name: /^# build，/ }))).toBe(
      "你的 macmini-bee 在这个房间里，你本人没进去。这台设备管不了它，点一下可以到设置里看它",
    );
  });

  it("本机端口（SSH 隧道转过来的）：组头悬停说清这是这台电脑上的端口，一般连到别的电脑上的 Hive", async () => {
    installBridge([]);
    const { local } = installLocal([
      join("join-9", "http://127.0.0.1:18787", "build", "macmini-bee", "online"),
    ]);
    render(<Harness local={local} />);
    const section = await screen.findByRole("group", { name: "127.0.0.1:18787" });
    expect(
      section.closest(".remote-servers")?.querySelector(".remote-servers-title")?.textContent,
    ).toBe("你的 Agent 在别人的服务器上");
    expect(await hoverTooltip(within(section).getByText("127.0.0.1:18787"))).toBe(
      "127.0.0.1:18787 是这台电脑上的端口，一般是转到别的电脑上的 Hive（比如 SSH 隧道）",
    );
  });

  it("组头的忘掉：先问一句，确认了才让桌面端删（连并进房间列表的那些房间一起）；取消后焦点回到忘掉按钮", async () => {
    const { remote, push } = installBridge();
    const { local } = installLocal();
    render(<Harness local={local} />);
    const group = (await screen.findAllByRole("group", { name: "小明的 Hive" }))[0]!;
    const forget = within(group).getByRole("button", { name: /^忘掉 10\.0\.0\.2:8787/ });
    fireEvent.click(forget);
    fireEvent.click(within(group).getByRole("button", { name: "取消" }));
    expect(remote.remove).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(
      within(group).getByRole("button", { name: /^忘掉 10\.0\.0\.2:8787/ }),
    );
    fireEvent.click(within(group).getByRole("button", { name: /^忘掉 10\.0\.0\.2:8787/ }));
    fireEvent.click(within(group).getByRole("button", { name: "忘掉" }));
    expect(remote.remove).toHaveBeenCalledWith("http://10.0.0.2:8787");
    // 桌面端推来新列表：忘掉的服务器没了，并进房间列表的那两行也没了；10.0.0.3 的还在
    push(servers.slice(1));
    expect(screen.queryByRole("group", { name: "小明的 Hive" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^# 设计评审/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^# 设计，10\.0\.0\.3:8787，/ })).toBeTruthy();
  });

  it("老版本桌面端没有房间数据：没有并进来的房间，也不列服务器；浏览器里打开时整块不出", async () => {
    installBridge([
      {
        origin: "http://old:8787",
        host: "old:8787",
        url: "http://old:8787/",
        lastOpenedAt: "",
        open: false,
      },
    ]);
    const { local } = installLocal(new Error("no api"));
    render(<Harness local={local} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.queryByRole("group", { name: "你的 Agent 在别人的服务器上" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^#/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /ops-bot/ })).toBeNull();
    cleanup();
    delete window.superhiveDesktop;
    render(<Harness local={local} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.queryByRole("group", { name: "你的 Agent 在别人的服务器上" })).toBeNull();
    expect(document.querySelector(".room-list")?.childElementCount).toBe(0);
  });
});

describe("别人的服务器那份到了没有", () => {
  it("桌面端记着的服务器拉回来以后才算到了（房间列表到那时才冻结顺序）；浏览器里一直是到了", async () => {
    let resolve: ((list: DesktopRemoteServer[]) => void) | undefined;
    installBridge(
      new Promise<DesktopRemoteServer[]>((done) => {
        resolve = done;
      }),
    );
    const { local } = installLocal([]);
    const states: boolean[] = [];
    render(<Harness local={local} onState={(state) => states.push(state.ready)} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(states.at(-1)).toBe(false);
    expect(document.querySelector(".remote-room")).toBeNull();
    await act(() => resolve!(servers));
    expect(states.at(-1)).toBe(true);
    expect(document.querySelectorAll(".remote-room")).toHaveLength(3);
    cleanup();
    delete window.superhiveDesktop;
    states.length = 0;
    render(<Harness local={local} onState={(state) => states.push(state.ready)} />);
    expect(states.at(-1)).toBe(true);
    expect(document.querySelector(".remote-room")).toBeNull();
  });

  it("拉不到也不一直等着：当作到了，列表照常（只是没有别人的房间）", async () => {
    installBridge(Promise.reject(new Error("ipc failed")));
    const { local } = installLocal([]);
    const states: boolean[] = [];
    render(<Harness local={local} onState={(state) => states.push(state.ready)} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(states.at(-1)).toBe(true);
  });
});

describe("别人的房间的旧数据", () => {
  it("对方页面开着、这次载入后还没汇报：标签带小时钟，悬停说清是页面没汇报，不是没打开", async () => {
    installBridge([
      {
        origin: "http://10.0.0.2:8787",
        host: "10.0.0.2:8787",
        url: "http://10.0.0.2:8787/#kx001",
        lastOpenedAt: "2026-12-04T09:00:00Z",
        open: true,
        rooms: [room("kx001", { name: "设计评审" })],
      },
    ]);
    const { local } = installLocal([]);
    render(<Harness local={local} />);
    const item = (await screen.findAllByRole("button", { name: /^# 设计评审/ }))[0]!.closest(
      ".room-item",
    )!;
    const tag = item.querySelector<HTMLElement>(".room-item-remote")!;
    expect(tag.getAttribute("data-stale")).toBe("silent");
    expect(tag.querySelectorAll("svg")).toHaveLength(2);
    // 鼠标从房间名上移到标签上：只出标签的提示（外面整行的提示让位）
    expect(await hoverTooltip(tag, { from: tag.previousElementSibling! })).toBe(
      "10.0.0.2:8787，已经打开，但对方页面还没汇报房间：可能停在登录页，或是旧版本的网页，没汇报过",
    );
  });
});

describe("浏览器里（网页版）：本机 Hive 记着的你以访客身份加入的房间", () => {
  const hiveServers: GuestServer[] = [
    {
      origin: "http://10.0.0.2:8787",
      key: "6c67d0d5187e",
      host: "10.0.0.2:8787",
      name: "小明的 Hive",
      username: "alice",
      rooms: [
        { id: "kx001", name: "设计评审", unread: true },
        { id: "kx002", name: "周会", unread: false },
      ],
      refreshedAt: "2026-12-04T09:59:00Z",
      status: "ok",
      addedAt: "2026-12-01T00:00:00Z",
      pushMentions: true,
    },
    {
      origin: "http://10.0.0.9:8787",
      key: "0123456789ab",
      host: "10.0.0.9:8787",
      rooms: [{ id: "ops", name: "运维", unread: false }],
      status: "unreachable",
      addedAt: "2026-12-01T00:00:00Z",
      pushMentions: true,
    },
  ];
  function installHive(
    list: GuestServer[] | Error = hiveServers,
    ownerAccess = true,
    mentions: RemoteMention[] = [],
  ) {
    const guestRooms = {
      list: vi.fn(async () => {
        if (list instanceof Error) throw list;
        return list;
      }),
      inspect: vi.fn(),
      join: vi.fn(),
      remember: vi.fn(),
      open: vi.fn(async (origin: string, roomId: string) => ({
        url: `${origin}/#${roomId}?handoff=abcdefghijklmnopqrst`,
        handoff: true,
      })),
      forget: vi.fn(async () => undefined),
      mentions: vi.fn(async (): Promise<RemoteMention[]> => mentions),
      setPushMentions: vi.fn(async (key: string, enabled: boolean) => {
        const server = (list instanceof Error ? [] : list).find((item) => item.key === key);
        return server ? { ...server, pushMentions: enabled } : undefined;
      }),
    } satisfies Record<keyof GuestRoomsApi, unknown>;
    const local = {
      enabled: true,
      remoteJoins: vi.fn(async () => []),
      ownerAccess,
      guestRooms,
    } as unknown as Pick<LocalAgentsState, "enabled" | "remoteJoins">;
    return { local, guestRooms };
  }

  it("没有桌面端也列出来：图标的读屏名字写对方 Hive 的名字，未读照本机 Hive 问到的；悬停说清数从哪来、连不上时说连不上", async () => {
    const { local, guestRooms } = installHive();
    render(<Harness local={local} />);
    const design = (await screen.findByRole("button", { name: /^# 设计评审/ })).closest(
      ".room-item",
    )!;
    expect(design.querySelector(".room-item-remote")?.getAttribute("aria-label")).toContain(
      "小明的 Hive",
    );
    expect(design.querySelector(".room-unread")).not.toBeNull();
    const weekly = screen.getByRole("button", { name: /^# 周会/ }).closest(".room-item")!;
    expect(weekly.querySelector(".room-unread")).toBeNull();
    expect(guestRooms.list).toHaveBeenCalledTimes(1);
    const ops = screen.getByRole("button", { name: /^# 运维/ }).closest(".room-item")!;
    const tag = ops.querySelector<HTMLElement>(".room-item-remote")!;
    expect(await hoverTooltip(tag, { from: tag.previousElementSibling! })).toMatch(
      /^10\.0\.0\.9:8787，本机 Hive 现在连不上 10\.0\.0\.9:8787，显示的是上次问到的/,
    );
  });

  it("点房间：点的这一刻先开空白标签页，拿到带交接码的地址再跳过去（对方页面凭它认出你，不用填名字）", async () => {
    const tab = {
      opener: {} as unknown,
      closed: false,
      document: { title: "", body: { textContent: "" } },
      location: { replace: vi.fn() },
      close: vi.fn(),
    };
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    const { local, guestRooms } = installHive();
    render(<Harness local={local} />);
    fireEvent.click(await screen.findByRole("button", { name: /^# 周会/ }));
    expect(open).toHaveBeenCalledWith("", "_blank");
    expect(tab.opener).toBeNull();
    await vi.waitFor(() =>
      expect(tab.location.replace).toHaveBeenCalledWith(
        "http://10.0.0.2:8787/#kx002?handoff=abcdefghijklmnopqrst",
      ),
    );
    expect(guestRooms.open).toHaveBeenCalledWith("http://10.0.0.2:8787", "kx002");
    open.mockRestore();
  });

  it("要不到交接码（本机 Hive 一时出错）：照样打开对方的房间，由对方页面自己认", async () => {
    const tab = {
      opener: {} as unknown,
      closed: false,
      document: { title: "", body: { textContent: "" } },
      location: { replace: vi.fn() },
      close: vi.fn(),
    };
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    const { local, guestRooms } = installHive();
    guestRooms.open.mockRejectedValueOnce(new Error("boom"));
    render(<Harness local={local} />);
    fireEvent.click(await screen.findByRole("button", { name: /^# 设计评审/ }));
    await vi.waitFor(() =>
      expect(tab.location.replace).toHaveBeenCalledWith("http://10.0.0.2:8787/#kx001"),
    );
    open.mockRestore();
  });

  it("刚加入、忘掉以后马上重拉；不是房主（本机 Hive 不给用）时整块不出", async () => {
    const { local, guestRooms } = installHive();
    render(<Harness local={local} />);
    await screen.findByRole("button", { name: /^# 设计评审/ });
    await act(async () => notifyGuestRoomsChanged());
    expect(guestRooms.list).toHaveBeenCalledTimes(2);
    cleanup();
    const guest = installHive(hiveServers, false);
    render(<Harness local={guest.local} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(guest.guestRooms.list).not.toHaveBeenCalled();
    expect(document.querySelector(".remote-room")).toBeNull();
  });

  /** 别人房间里 @ 你的一条摘要（本机 Hive 的后台连接记的） */
  const mentionOf = (roomId: string, minute: number): RemoteMention => ({
    key: "6c67d0d5187e",
    roomId,
    messageId: `00000000-0000-4000-8000-0000000000${String(minute).padStart(2, "0")}`,
    seq: minute,
    senderName: "小明",
    preview: "@alice 看一下",
    createdAt: new Date(Date.UTC(2026, 11, 15, 8, minute)).toISOString(),
  });
  const rowOf = (name: string) =>
    screen.getByRole("button", { name: new RegExp(`^# ${name}`) }).closest(".room-item")!;

  it("@ 角标：本机 Hive 报了还没看的 @、摘要里有那个房间、房间还有未读的，标 @；悬停说明跟着写", async () => {
    const { local } = installHive([{ ...hiveServers[0]!, mentions: 1 }, hiveServers[1]!], true, [
      mentionOf("kx001", 5),
      mentionOf("kx002", 3),
    ]);
    render(<Harness local={local} />);
    await vi.waitFor(() =>
      expect(rowOf("设计评审").querySelector(".room-task.mention")).not.toBeNull(),
    );
    expect(
      screen.getByRole("button", { name: /^# 设计评审/ }).getAttribute("aria-label"),
    ).toContain("有人 @ 你");
    // 周会已经看完了（没有未读）：那里的旧 @ 不标
    expect(rowOf("周会").querySelector(".room-task.mention")).toBeNull();
  });

  it("本机 Hive 推 guest-rooms.changed：那一台直接换上，未读点、@ 角标跟着变，不用等轮询", async () => {
    const { local, guestRooms } = installHive();
    render(<Harness local={local} />);
    await screen.findByRole("button", { name: /^# 周会/ });
    expect(rowOf("周会").querySelector(".room-unread")).toBeNull();
    const calls = guestRooms.list.mock.calls.length;
    await act(async () => {
      emitRemoteRoomsEvent({
        type: "remote.mention",
        mention: mentionOf("kx002", 7),
        hiveName: "小明的 Hive",
        roomName: "周会",
      });
      emitRemoteRoomsEvent({
        type: "guest-rooms.changed",
        server: {
          ...hiveServers[0]!,
          rooms: [
            { id: "kx001", name: "设计评审", unread: false },
            { id: "kx002", name: "周会", unread: true },
          ],
          mentions: 1,
        },
      });
    });
    expect(rowOf("周会").querySelector(".room-unread")).not.toBeNull();
    expect(rowOf("周会").querySelector(".room-task.mention")).not.toBeNull();
    expect(rowOf("设计评审").querySelector(".room-unread")).toBeNull();
    // 另一台不动，也没有为此再拉一次列表
    expect(screen.getByRole("button", { name: /^# 运维/ })).toBeTruthy();
    expect(guestRooms.list).toHaveBeenCalledTimes(calls);
  });

  it("轮询：本机 Hive 太旧（没有 @ 摘要）时 30 秒一次；每一台都连着后台连接的放宽到 2 分钟", async () => {
    vi.useFakeTimers();
    try {
      const old = installHive();
      old.guestRooms.mentions.mockRejectedValue(Object.assign(new Error("404"), { status: 404 }));
      render(<Harness local={old.local} />);
      await act(async () => undefined);
      expect(old.guestRooms.list).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTime(30_000));
      expect(old.guestRooms.list).toHaveBeenCalledTimes(2);
      // 404 以后不再问 @ 摘要
      expect(old.guestRooms.mentions).toHaveBeenCalledTimes(1);
      cleanup();

      // 后台连接连着的（full、basic 档，报了还没看的条数）：变了会推，轮询只是兜底
      const linked: GuestServer[] = hiveServers.map((server, index) => ({
        ...server,
        tier: index === 0 ? "full" : "basic",
        mentions: 0,
      }));
      const live = installHive(linked);
      render(<Harness local={live.local} />);
      await act(async () => undefined);
      expect(live.guestRooms.list).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTime(30_000));
      expect(live.guestRooms.list).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTime(GUEST_ROOMS_LIVE_POLL_MS - 30_000));
      expect(live.guestRooms.list).toHaveBeenCalledTimes(2);
      expect(live.guestRooms.mentions).toHaveBeenCalledTimes(2);
      cleanup();

      // 对方页面不会汇报会话时，后台即使有连接也需要在列表过期前刷新。
      const bridge = installBridge([
        { ...servers[0], legacySession: { roomId: "kx001", sessionId: "main" } },
      ]);
      const legacy = installHive(linked);
      render(<Harness local={legacy.local} />);
      await act(async () => undefined);
      await act(async () => vi.advanceTimersByTime(30_000));
      expect(legacy.guestRooms.list).toHaveBeenCalledTimes(2);
      bridge.push(servers);
      await act(async () => vi.advanceTimersByTime(30_000));
      expect(legacy.guestRooms.list).toHaveBeenCalledTimes(2);
      cleanup();
      delete window.superhiveDesktop;

      // 有一台是太新的档位（没有后台连接）、或本机 Hive 没开后台连接（沙箱预览，不报条数）：照旧 30 秒
      for (const list of [
        [linked[0]!, { ...linked[1]!, tier: "too-new" as const }],
        hiveServers.map((server) => ({ ...server, tier: "full" as const })),
      ]) {
        const unlinked = installHive(list);
        render(<Harness local={unlinked.local} />);
        await act(async () => undefined);
        await act(async () => vi.advanceTimersByTime(30_000));
        expect(unlinked.guestRooms.list).toHaveBeenCalledTimes(2);
        cleanup();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("「@ 我时推到飞书私聊」：改了以后用本机 Hive 回的那一台换上", async () => {
    let state: RemoteServersState | undefined;
    const { local, guestRooms } = installHive();
    render(<Harness local={local} onState={(next) => (state = next)} />);
    await screen.findByRole("button", { name: /^# 周会/ });
    expect(state!.hive?.[0]?.pushMentions).toBe(true);
    await act(async () => state!.setPushMentions!("6c67d0d5187e", false));
    expect(guestRooms.setPushMentions).toHaveBeenCalledWith("6c67d0d5187e", false);
    expect(state!.hive?.[0]?.pushMentions).toBe(false);
  });

  it("刚问过、好好的不挂小时钟；身份到期的那行变淡，点了弹菜单（重新加入、忘掉），不打开对方的「需要邀请」页", async () => {
    const fresh = new Date().toISOString();
    const { local, guestRooms } = installHive([
      {
        origin: "http://10.0.0.2:8787",
        key: "6c67d0d5187e",
        host: "10.0.0.2:8787",
        name: "小明的 Hive",
        rooms: [{ id: "kx001", name: "设计评审", unread: false }],
        refreshedAt: fresh,
        status: "ok",
        addedAt: "2026-12-01T00:00:00Z",
        pushMentions: true,
      },
      {
        origin: "https://hive.example.com",
        key: "abcdef012345",
        host: "hive.example.com",
        name: "外包团队",
        rooms: [{ id: "contract", name: "合同对接", unread: false }],
        refreshedAt: fresh,
        status: "ended",
        addedAt: "2026-12-01T00:00:00Z",
        pushMentions: true,
      },
    ]);
    const menu = vi.fn();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(<Harness local={local} openRemoteRoomMenu={menu} />);
    const design = (await screen.findByRole("button", { name: /^# 设计评审/ })).closest(
      ".room-item",
    )!;
    const tag = design.querySelector<HTMLElement>(".room-item-remote")!;
    expect(tag.hasAttribute("data-stale")).toBe(false);
    expect(tag.querySelectorAll("svg")).toHaveLength(1);
    const contract = screen.getByRole("button", { name: /^# 合同对接/ });
    expect(contract.closest(".room-item")!.classList.contains("ended")).toBe(true);
    expect(contract.getAttribute("aria-label")).toContain("访客身份已到期");
    fireEvent.click(contract);
    expect(menu).toHaveBeenCalledTimes(1);
    expect(menu.mock.calls[0]![1]).toMatchObject({ hiveStatus: "ended" });
    expect(open).not.toHaveBeenCalled();
    expect(guestRooms.open).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it("本机 Hive 拉不到（旧版 Server）：当作没有，列表照常、算到齐了", async () => {
    const { local } = installHive(new Error("404"));
    const states: boolean[] = [];
    render(<Harness local={local} onState={(state) => states.push(state.ready)} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(states.at(-1)).toBe(true);
    expect(document.querySelector(".remote-room")).toBeNull();
  });
});

describe("放在主窗口右边（新版桌面端）", () => {
  /** 新版桌面端：多了放在主窗口右边的几个方法；show 先不回话，看点了以后、桌面端回话之前的样子 */
  function installEmbedBridge(list: DesktopRemoteServer[]) {
    let answer: ((where: string) => void) | undefined;
    const embed = {
      show: vi.fn(
        () =>
          new Promise<"embedded" | "window" | "local">((resolve) => {
            answer = resolve as (where: string) => void;
          }),
      ),
      frame: vi.fn(),
      openWindow: vi.fn(async () => true),
      onSidebarToggle: vi.fn(() => () => undefined),
    };
    const bridge = installBridge(list, embed);
    return { ...bridge, embed, answer: (where: string) => act(async () => answer?.(where)) };
  }

  it("一打开就告诉桌面端这一页能把别人的房间放在右边；点房间放到右边，这一行马上标成当前房间", async () => {
    // 新版桌面端会写明 window：开着的是放在右边，不是单独的窗口
    const { remote, embed, push, answer } = installEmbedBridge([
      { ...servers[0]!, window: false },
      servers[1]!,
    ]);
    const { local } = installLocal([]);
    let state: RemoteServersState | undefined;
    render(<Harness local={local} onState={(next) => (state = next)} />);
    const button = await screen.findByRole("button", { name: /^# 设计评审/ });
    expect(embed.frame).toHaveBeenCalledWith(null);
    // 没开单独的窗口：悬停说「打开」，不说单独的窗口
    expect(await hoverTooltip(button)).toMatch(/^打开 # 设计评审/);
    fireEvent.click(button);
    expect(embed.show).toHaveBeenCalledWith({ origin: "http://10.0.0.2:8787", roomId: "kx001" });
    expect(remote.open).not.toHaveBeenCalled();
    // 桌面端还没回话：先按点的显示
    expect(row(/^# 设计评审/).classList.contains("active")).toBe(true);
    expect(button.getAttribute("aria-current")).toBe("true");
    expect(state?.shown).toEqual({ origin: "http://10.0.0.2:8787", roomId: "kx001" });
    // 桌面端推来新的列表、回了话：按它说的
    push([
      { ...servers[0]!, open: true, window: false, shown: true, shownRoom: "kx001" },
      servers[1]!,
    ]);
    await answer("embedded");
    expect(row(/^# 设计评审/).classList.contains("active")).toBe(true);
    expect(row(/^# 房间 general/).classList.contains("active")).toBe(false);
    // 放在右边不算「开着窗口」：没有窗口的小圆点
    expect(row(/^# 房间 general/).querySelector(".remote-server-open-dot")).toBeNull();
    // 切回本机
    act(() => state!.showLocal());
    expect(embed.show).toHaveBeenLastCalledWith(null);
    expect(row(/^# 设计评审/).classList.contains("active")).toBe(false);
    push([{ ...servers[0]!, open: true, window: false }, servers[1]!]);
    await answer("local");
    expect(state?.shown).toBeUndefined();
  });

  it("那个服务器开着单独的窗口：点了切到那个窗口，主窗口右边不动；「在新窗口打开」走单独的窗口", async () => {
    const { embed } = installEmbedBridge([{ ...servers[0]!, open: true, window: true }]);
    const { local } = installLocal([]);
    let state: RemoteServersState | undefined;
    render(<Harness local={local} onState={(next) => (state = next)} />);
    const button = await screen.findByRole("button", { name: /^# 设计评审/ });
    expect(await hoverTooltip(button)).toMatch(/^在单独的窗口里打开 # 设计评审/);
    fireEvent.click(button);
    expect(embed.show).toHaveBeenCalledWith({ origin: "http://10.0.0.2:8787", roomId: "kx001" });
    expect(row(/^# 设计评审/).classList.contains("active")).toBe(false);
    expect(state?.shown).toBeUndefined();
    act(() => state!.openWindow("http://10.0.0.2:8787/#kx001"));
    expect(embed.openWindow).toHaveBeenCalledWith("http://10.0.0.2:8787/#kx001");
  });
});

describe("别人的房间一行：你带进去的 Agent 不另占一行", () => {
  const z = "http://10.253.210.185:8787";
  const entry = (agents: RemoteJoin[]): RemoteGuestRoom => ({
    kind: "remote",
    id: `remote:${z}#zbot`,
    origin: z,
    host: "10.253.210.185:8787",
    serverName: "10.253.210.185:8787",
    open: true,
    window: false,
    reportedAt: undefined,
    stale: undefined,
    room: room("zbot", { name: "Zbot", unread: true, running: 1 }),
    agents,
  });
  const renderRow = (agents: RemoteJoin[], canManage?: boolean) => {
    render(
      <RemoteRoomRow
        entry={entry(agents)}
        canManage={canManage}
        onOpen={vi.fn()}
        onMenu={vi.fn()}
      />,
    );
    const item = document.querySelector<HTMLElement>(".remote-room")!;
    return {
      item,
      button: within(item).getByRole("button", { name: /^# Zbot/ }),
      marker: item.querySelector<HTMLElement>(".room-agents-away"),
    };
  };

  it("都在线：只有一行，没有 Agent 那一行，右边也没有标记；是谁写在悬停（分行：在哪、标记、你的 Agent）和读屏名字里，「在线」不写", async () => {
    const { item, button, marker } = renderRow([
      join("j1", z, "zbot", "book-bee", "online"),
      join("j2", z, "zbot", "book-claude", "online"),
      join("j3", z, "zbot", "rd-claude", "online"),
    ]);
    expect(item.querySelector(".remote-agents")).toBeNull();
    expect(item.querySelector(".remote-agent")).toBeNull();
    expect(marker).toBeNull();
    expect(item.textContent).not.toContain("在线");
    // 地址不写在行里：只留 ↗ 图标；任务在跑、未读照旧在右边
    expect(item.querySelector(".room-item-remote")!.textContent).toBe("");
    expect(item.querySelector(".room-task.running")).not.toBeNull();
    expect(item.querySelector(".room-unread")).not.toBeNull();
    expect(button.getAttribute("aria-label")).toBe(
      "# Zbot，10.253.210.185:8787，有未读消息，1 个任务进行中，你的 Agent：book-bee、book-claude、rd-claude 在这个房间里",
    );
    expect(await hoverTooltip(button)).toBe(
      [
        "打开 # Zbot",
        "在 10.253.210.185:8787 上",
        "有未读消息，1 个任务进行中",
        "你的 Agent：book-bee、book-claude、rd-claude 在这个房间里",
      ].join("\n"),
    );
  });

  it("有离线的：右边一个小而淡的标记（灰点），悬停写清是谁、右键能让它重新上线；行的悬停里只给它写状态", async () => {
    const { item, button, marker } = renderRow([
      join("j1", z, "zbot", "rd-bee", "online"),
      join("j2", z, "zbot", "rd-claude", "stopped"),
    ]);
    expect(marker).not.toBeNull();
    expect(marker!.classList.contains("stopped")).toBe(true);
    expect(marker!.querySelector(".local-agent-dot")).not.toBeNull();
    // 认得出运行时的画它的标识；只有一个不在线时不写个数
    expect(marker!.querySelector(".provider-logo")).not.toBeNull();
    expect(marker!.querySelector(".room-agents-away-count")).toBeNull();
    expect(marker!.getAttribute("aria-label")).toBe(
      "你带进来的 rd-claude 离线了，右键可以让它重新上线",
    );
    expect(await hoverTooltip(marker!, { from: item.querySelector(".room-item-label")! })).toBe(
      "你带进来的 rd-claude 离线了，右键可以让它重新上线",
    );
    expect(button.getAttribute("aria-label")).toBe(
      "# Zbot，10.253.210.185:8787，有未读消息，1 个任务进行中，你的 Agent：rd-bee、rd-claude（已离线） 在这个房间里",
    );
    // 标记排在任务、未读这些标记前面
    expect(marker!.nextElementSibling?.classList.contains("room-task")).toBe(true);
  });

  it("连接中是黄点，只说在连接；不记得启动参数的说能退出房间；这台设备管不了的只说去设置里看", () => {
    const connecting = renderRow([join("j1", z, "zbot", "rd-claude", "connecting")]);
    expect(connecting.marker!.classList.contains("starting")).toBe(true);
    expect(connecting.marker!.getAttribute("aria-label")).toBe("你带进来的 rd-claude 正在连接");
    cleanup();
    const noRestart = renderRow([
      { ...join("j1", z, "zbot", "rd-claude", "stopped"), canRestart: false },
    ]);
    expect(noRestart.marker!.getAttribute("aria-label")).toBe(
      "你带进来的 rd-claude 离线了，右键可以让它退出房间",
    );
    cleanup();
    const elsewhere = renderRow([join("j1", z, "zbot", "rd-claude", "stopped")], false);
    expect(elsewhere.marker!.getAttribute("aria-label")).toBe(
      "你带进来的 rd-claude 离线了，这台设备管不了，右键可以到设置里看",
    );
  });

  it("几个都不在线：一个标记后面写个数（有离线的就是灰点），说明里列全", () => {
    const { marker } = renderRow([
      join("j1", z, "zbot", "book-bee", "connecting"),
      join("j2", z, "zbot", "rd-bee", "stopped"),
      join("j3", z, "zbot", "rd-claude", "stopped"),
    ]);
    expect(document.querySelectorAll(".room-agents-away")).toHaveLength(1);
    expect(marker!.classList.contains("stopped")).toBe(true);
    expect(marker!.querySelector(".room-agents-away-count")?.textContent).toBe("3");
    expect(marker!.getAttribute("aria-label")).toBe(
      "你带进来的 rd-bee、rd-claude 离线了，book-bee 正在连接，右键可以让它们重新上线",
    );
  });
});

describe("只有你的 Agent 在的那一行：几个 Agent 一行放不下", () => {
  const z = "http://10.253.210.185:8787";
  /** jsdom 不排版：按类名给出宽度，整排写下要 400，这一行只有 width 宽 */
  function fakeWidths(width: { current: number }) {
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("remote-agents") && this.classList.contains("full")
        ? 400
        : this.classList.contains("remote-agents")
          ? Math.min(width.current, 180)
          : 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("remote-agents") ? width.current : 0;
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("放不下时写「book-bee 等 3 个」，不把每个名字都截成「boo…」；悬停和读屏名字里列全；侧栏拉宽了换回整排", async () => {
    const observers: Array<() => void> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          observers.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    const width = { current: 200 };
    fakeWidths(width);
    installBridge([]);
    const { local } = installLocal([
      join("j1", z, "release", "book-bee", "online"),
      join("j2", z, "release", "book-claude-reviewer", "online"),
      join("j3", z, "release", "rd-claude", "online"),
    ]);
    render(<Harness local={local} onAgentMenu={vi.fn()} />);
    const button = await screen.findByRole("button", { name: /^# release，/ });
    const line = () => button.querySelector<HTMLElement>(".remote-agents")!;
    expect(line().classList.contains("summary")).toBe(true);
    expect(line().textContent).toBe("book-bee 等 3 个");
    expect(button.querySelectorAll(".remote-agent")).toHaveLength(1);
    expect(button.getAttribute("aria-label")).toBe(
      "# release，book-bee · 在线、book-claude-reviewer · 在线、rd-claude · 在线，更多操作",
    );
    expect(await hoverTooltip(button)).toBe(
      "你的 book-bee、book-claude-reviewer、rd-claude 在这个房间里，你本人没进去。点一下可以让它离线、退出房间",
    );
    // 拉宽到放得下整排：换回一个个名字
    width.current = 420;
    act(() => observers.forEach((callback) => callback()));
    expect(line().classList.contains("full")).toBe(true);
    expect([...button.querySelectorAll(".remote-agent")].map((item) => item.textContent)).toEqual([
      "book-bee",
      "book-claude-reviewer",
      "rd-claude",
    ]);
  });

  it("缩写时挑不在线的那个写出来，后面写几个离线、几个在连接；放得下的照旧一个个写", async () => {
    const width = { current: 200 };
    fakeWidths(width);
    installBridge([]);
    const { local } = installLocal([
      join("j1", z, "release", "book-bee", "online"),
      join("j2", z, "release", "book-claude-reviewer", "connecting"),
      join("j3", z, "release", "rd-claude", "stopped"),
    ]);
    render(<Harness local={local} onAgentMenu={vi.fn()} />);
    const button = await screen.findByRole("button", { name: /^# release，/ });
    const summary = button.querySelector<HTMLElement>(".remote-agents.summary")!;
    expect(summary.querySelector(".remote-agent")!.classList.contains("stopped")).toBe(true);
    expect(summary.querySelector(".remote-agent-name")!.textContent).toBe("rd-claude 等 3 个");
    expect(summary.querySelector(".remote-agent-status")!.textContent).toBe("1 个离线、1 个连接中");
    cleanup();
    width.current = 500;
    render(<Harness local={local} onAgentMenu={vi.fn()} />);
    const wide = await screen.findByRole("button", { name: /^# release，/ });
    expect(wide.querySelector(".remote-agents.summary")).toBeNull();
    expect([...wide.querySelectorAll(".remote-agent")].map((item) => item.textContent)).toEqual([
      "book-bee",
      "book-claude-reviewer连接中",
      "rd-claude已离线",
    ]);
  });
});

describe("远程房间侧栏折叠子会话树", () => {
  const subA = "11111111-2222-4333-8444-55555555555a";
  const subB = "22222222-2222-4333-8444-55555555555b";
  const origin = "http://10.0.0.2:8787";

  const sessions = [
    {
      id: "main",
      title: "",
      archived: false,
      firstSeq: 0,
      latestSeq: 10,
      unread: false,
      current: true,
    },
    {
      id: subA,
      title: "接口联调",
      archived: false,
      firstSeq: 11,
      latestSeq: 30,
      unread: true,
      current: false,
      status: "running" as const,
    },
    {
      id: subB,
      title: "方案评审",
      archived: false,
      firstSeq: 12,
      latestSeq: 20,
      unread: false,
      current: false,
      status: "question" as const,
    },
  ];

  function installEmbedWithSessions() {
    const show = vi.fn(async () => "embedded" as const);
    const list: DesktopRemoteServer[] = [
      {
        origin,
        host: "10.0.0.2:8787",
        url: `${origin}/#kx001`,
        lastOpenedAt: "2026-12-04T09:00:00Z",
        open: true,
        window: false,
        shown: true,
        shownRoom: "kx001",
        name: "小明的 Hive",
        reportedAt: new Date(Date.now() - 5_000).toISOString(),
        rooms: [
          room("kx001", { name: "设计评审", current: true, unread: true, sessions }),
          room("general", { name: "通用" }),
        ],
      },
    ];
    const bridge = installBridge(list, {
      show,
      frame: vi.fn(),
      openWindow: vi.fn(async () => true),
      onSidebarToggle: () => () => undefined,
    });
    return { ...bridge, show, list };
  }

  function SessionHarness({ local }: { local: Pick<LocalAgentsState, "enabled" | "remoteJoins"> }) {
    const state = useRemoteServers(local);
    return (
      <div className="room-list">
        {state.guest.map((entry) => {
          const isShowing =
            state.shown?.origin === entry.origin && state.shown.roomId === entry.room.id;
          return (
            <RemoteRoomRow
              key={entry.id}
              entry={entry}
              active={isShowing}
              activeSessionId={isShowing ? state.shown?.sessionId : undefined}
              inWindow={Boolean(state.remote) && (!state.remote?.show || entry.window)}
              onOpen={(target, options) => state.openRoom(target, options)}
              onMenu={vi.fn()}
            />
          );
        })}
      </div>
    );
  }

  it("旧页载入前后保留会话，回报选择后高亮；删空后迟到的轮询和重复汇报不能恢复旧树", async () => {
    const { show, push, list } = installEmbedWithSessions();
    const desktop = { ...list[0]!, rooms: [room("kx001", { current: true, running: 3 })] };
    const legacy = { ...desktop, legacySession: { roomId: "kx001", sessionId: "main" } };
    const sync: GuestServer = {
      origin,
      key: "6c67d0d5187e",
      host: desktop.host,
      addedAt: new Date().toISOString(),
      status: "ok",
      pushMentions: true,
      refreshedAt: new Date().toISOString(),
      rooms: [{ id: "kx001", name: "测试", unread: true, sessions }],
    };
    const local = {
      ...installLocal([]).local,
      ownerAccess: true,
      guestRooms: { list: vi.fn(async () => [sync]), mentions: async () => [] },
    };
    render(<SessionHarness local={local} />);
    await act(async () => undefined);
    const loading = { ...desktop };
    delete loading.reportedAt;
    push([loading]);
    const trigger = screen.getByRole("button", { name: "收起 房间 kx001 的会话" });
    const row = screen.getByRole("button", { name: /^接口联调/ });
    push([legacy]);
    expect(screen.getByRole("button", { name: /^接口联调/ })).toBe(row);
    expect(trigger.isConnected).toBe(true);
    fireEvent.click(row);
    expect(show).toHaveBeenLastCalledWith({ origin, roomId: "kx001", sessionId: subA });
    push([{ ...legacy, legacySession: { roomId: "kx001", sessionId: subA } }]);
    await act(async () => undefined);
    expect(row.getAttribute("aria-current")).toBe("true");
    push([{ ...legacy, legacySession: { roomId: "kx001", sessionId: subB } }]);
    expect(screen.getByRole("button", { name: /^方案评审/ }).getAttribute("aria-current")).toBe(
      "true",
    );

    let finish!: (result: GuestServer[]) => void;
    local.guestRooms.list.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    act(() => notifyGuestRoomsChanged());
    const cleared = { ...sync, rooms: [{ id: "kx001", name: "测试", unread: false }] };
    act(() => emitRemoteRoomsEvent({ type: "guest-rooms.changed", server: cleared }));
    expect(trigger.isConnected).toBe(false);
    await act(async () => finish([sync]));
    push([legacy]);
    expect(document.querySelector(".session-expand")).toBeNull();
    expect(document.querySelector(".session-branch")).toBeNull();
    act(() => emitRemoteRoomsEvent({ type: "guest-rooms.changed", server: sync }));
    expect(document.querySelector(".session-expand")).not.toBeNull();
    // 切到支持会话的新页面后，没有列表就是没有子会话。
    push([desktop]);
    expect(document.querySelector(".session-expand")).toBeNull();
  });

  it("旧页选择摘要外会话不误标主对话，只在同房满额摘要补选中行，删除后不回填", async () => {
    const { push, list } = installEmbedWithSessions();
    const desktop = { ...list[0]!, rooms: [room("kx001", { current: true })] };
    const legacySession = { roomId: "kx001", sessionId: subB };
    const overflow = { ...sessions[2]!, title: "摘要外的旧会话" };
    const summary = [
      sessions[0]!,
      ...Array.from({ length: 29 }, (_, i) => ({
        ...sessions[1]!,
        id: "11111111-2222-4333-8444-" + String(i).padStart(12, "0"),
        title: "同步项 " + i,
      })),
    ];
    const sync: GuestServer = {
      origin,
      key: "6c67d0d5187e",
      host: desktop.host,
      addedAt: new Date().toISOString(),
      status: "ok",
      pushMentions: true,
      refreshedAt: new Date().toISOString(),
      rooms: [{ id: "kx001", name: "测试", unread: false, sessions: summary }],
    };
    const local = {
      ...installLocal([]).local,
      ownerAccess: true,
      guestRooms: { list: async () => [sync], mentions: async () => [] },
    };
    render(<SessionHarness local={local} />);
    await act(async () => undefined);
    push([{ ...desktop, legacySession }]);
    const main = screen.getByRole("button", { name: "主对话" });
    expect(main.getAttribute("aria-current")).toBe("false");
    const selected = { ...desktop, legacySession: { ...legacySession, overflow } };
    push([selected]);
    expect(
      screen.getByRole("button", { name: /^摘要外的旧会话/ }).getAttribute("aria-current"),
    ).toBe("true");
    expect(summary).toHaveLength(30);
    const shorter = { ...sync, rooms: [{ ...sync.rooms[0]!, sessions: summary.slice(0, -1) }] };
    act(() => emitRemoteRoomsEvent({ type: "guest-rooms.changed", server: shorter }));
    expect(screen.queryByRole("button", { name: /^摘要外的旧会话/ })).toBeNull();
    expect(main.getAttribute("aria-current")).toBe("false");
    const cleared = { ...sync, rooms: [{ id: "kx001", name: "测试", unread: false }] };
    act(() => emitRemoteRoomsEvent({ type: "guest-rooms.changed", server: cleared }));
    push([selected]);
    expect(document.querySelector(".session-expand")).toBeNull();
  });

  it("有子会话时显示左侧展开箭头与缩进树；支持切换子会话、主对话、查看全部会话与新建，且访客菜单不展示归档和删除", async () => {
    const { show, push, list } = installEmbedWithSessions();
    const { local } = installLocal([]);
    render(<SessionHarness local={local} />);

    // 当前打开的远程房间默认展开子会话树，不把父房间行标成 active，只高亮当前会话「主对话」
    const mainBtn = await screen.findByRole("button", { name: "主对话" });
    const designItem = mainBtn.closest<HTMLElement>(".room-item.remote-room")!;
    expect(designItem.classList.contains("active")).toBe(false);
    expect(mainBtn.getAttribute("aria-current")).toBe("true");
    expect(designItem.querySelector(".session-expand")?.getAttribute("aria-expanded")).toBe("true");
    expect(designItem.querySelector(".session-branch")).not.toBeNull();

    // 没有子会话的远程房间仍保持单行无展开箭头
    const generalItem = screen
      .getByRole("button", { name: /^# 通用/ })
      .closest<HTMLElement>(".room-item.remote-room")!;
    expect(generalItem.querySelector(".session-expand")).toBeNull();
    expect(generalItem.querySelector(".session-branch")).toBeNull();

    // 子会话展示状态（执行中 / 待回答）与未读点
    const subABtn = within(designItem).getByRole("button", { name: /^接口联调/ });
    expect(subABtn.textContent).toContain("执行中");
    expect(subABtn.querySelector(".room-unread")).not.toBeNull();
    const subBBtn = within(designItem).getByRole("button", { name: /^方案评审/ });
    expect(subBBtn.textContent).toContain("待回答");

    // 点击子会话：带 sessionId 调用 remote.show，不触发重载，高亮立刻切到该子会话
    fireEvent.click(subABtn);
    expect(show).toHaveBeenCalledWith({ origin, roomId: "kx001", sessionId: subA });
    await act(async () => undefined);
    expect(subABtn.getAttribute("aria-current")).toBe("true");
    expect(mainBtn.getAttribute("aria-current")).toBe("false");

    // 点击「查看全部会话」与悬停「新建子会话」
    fireEvent.click(within(designItem).getByRole("button", { name: "查看全部会话" }));
    expect(show).toHaveBeenLastCalledWith({ origin, roomId: "kx001", sessionAction: "all" });
    fireEvent.click(within(designItem).getByRole("button", { name: "在 设计评审 新建子会话" }));
    expect(show).toHaveBeenLastCalledWith({ origin, roomId: "kx001", sessionAction: "create" });

    // 子会话右键/更多菜单仅保留「打开」「置顶」，不展示房主专属的「重命名…」「归档」和「删除子话题」
    fireEvent.contextMenu(subBBtn);
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "打开" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "置顶" })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: "重命名…" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "归档" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "删除子话题" })).toBeNull();

    // 置顶后「方案评审」排在「接口联调」前面
    fireEvent.click(within(menu).getByRole("menuitem", { name: "置顶" }));
    const labels = [...designItem.querySelectorAll(".session-branch .session-name")].map(
      (el) => el.textContent,
    );
    expect(labels).toEqual(["主对话", "方案评审", "接口联调"]);

    // 对方房主重命名子会话后，远程汇报推送更新侧栏标题
    push([
      {
        ...list[0]!,
        rooms: [
          room("kx001", {
            name: "设计评审",
            current: true,
            unread: true,
            sessions: sessions.map((item) =>
              item.id === subB ? { ...item, title: "定稿评审" } : item,
            ),
          }),
          room("general", { name: "通用" }),
        ],
      },
    ]);
    const updatedLabels = [...designItem.querySelectorAll(".session-branch .session-name")].map(
      (el) => el.textContent,
    );
    expect(updatedLabels).toEqual(["主对话", "定稿评审", "接口联调"]);

    // 收起与重新展开
    const expandBtn = within(designItem).getByRole("button", { name: "收起 设计评审 的会话" });
    fireEvent.click(expandBtn);
    expect(designItem.querySelector(".session-branch")).toBeNull();
    fireEvent.click(within(designItem).getByRole("button", { name: "展开 设计评审 的会话" }));
    expect(designItem.querySelector(".session-branch")).not.toBeNull();
  });

  it("浏览器模式（via hive）：展开远程房间子会话树后点击子会话或查看全部会话携带参数请求交接码", async () => {
    const tab = {
      opener: {} as unknown,
      closed: false,
      document: { title: "", body: { textContent: "" } },
      location: { replace: vi.fn() },
      close: vi.fn(),
    };
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    const guestOpen = vi.fn(
      async (
        targetOrigin: string,
        roomId: string,
        opts?: { sessionId?: string; sessionAction?: "all" | "create" },
      ) => ({
        url: `${targetOrigin}/#${roomId}?handoff=abcdefghijklmnopqrst${opts?.sessionAction === "all" ? "&sessions=all" : opts?.sessionId ? `&session=${opts.sessionId}` : ""}`,
        handoff: true,
      }),
    );
    const local = {
      enabled: true,
      remoteJoins: vi.fn(async () => []),
      ownerAccess: true,
      guestRooms: {
        list: vi.fn(async (): Promise<GuestServer[]> => [
          {
            origin,
            key: "6c67d0d5187e",
            host: "10.0.0.2:8787",
            name: "小明的 Hive",
            rooms: [
              {
                id: "kx001",
                name: "设计评审",
                unread: true,
                sessions: [
                  {
                    id: "main",
                    title: "",
                    archived: false,
                    firstSeq: 0,
                    latestSeq: 5,
                    unread: false,
                  },
                  {
                    id: subA,
                    title: "接口联调",
                    archived: false,
                    firstSeq: 6,
                    latestSeq: 12,
                    unread: true,
                  },
                ],
              },
            ],
            refreshedAt: new Date().toISOString(),
            status: "ok",
            addedAt: "2026-12-01T00:00:00Z",
            pushMentions: true,
          },
        ]),
        inspect: vi.fn(),
        join: vi.fn(),
        remember: vi.fn(),
        open: guestOpen,
        forget: vi.fn(async () => undefined),
        mentions: vi.fn(async () => []),
        setPushMentions: vi.fn(),
      },
    } as unknown as Pick<LocalAgentsState, "enabled" | "remoteJoins">;

    render(<SessionHarness local={local} />);
    const expand = await screen.findByRole("button", { name: "展开 设计评审 的会话" });
    fireEvent.click(expand);
    fireEvent.click(screen.getByRole("button", { name: /^接口联调/ }));
    expect(guestOpen).toHaveBeenCalledWith(origin, "kx001", { sessionId: subA });
    await vi.waitFor(() =>
      expect(tab.location.replace).toHaveBeenCalledWith(
        `${origin}/#kx001?handoff=abcdefghijklmnopqrst&session=${subA}`,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "查看全部会话" }));
    expect(guestOpen).toHaveBeenLastCalledWith(origin, "kx001", { sessionAction: "all" });
    expect(localStorage.getItem(storedRemoteSessionPinsKey)).toBeNull();
    open.mockRestore();
  });
});
