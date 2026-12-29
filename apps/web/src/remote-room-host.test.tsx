// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Participant } from "@superhive/protocol";
import type { LocalAgentsState } from "./local-agents";
import { RemoteRoomHost, type RemoteRoomHostProps } from "./remote-room-host";
import { forgetRemoteSources } from "./remote-room-source";
import type { RemoteRoute } from "./rooms";

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  private listeners = new Map<string, Array<(event: Event) => void>>();
  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  addEventListener(type: string, callback: (event: Event) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), callback]);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  emit(type: string, event: Event) {
    for (const callback of this.listeners.get(type) ?? []) callback(event);
  }
  open() {
    this.readyState = 1;
    this.emit("open", new Event("open"));
  }
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", new CloseEvent("close", { code }));
  }
  receive(event: object) {
    this.emit("message", new MessageEvent("message", { data: JSON.stringify(event) }));
  }
}

const LOCAL = "http://hive.test";
const KEY = "abc123def456";
const REMOTE_BASE = `${LOCAL}/remote/${KEY}`;
const OWNER = "owner-secret";

const person = (roomId: string, username: string): Participant => ({
  id: `00000000-0000-4000-8000-${username === "rd" ? "000000000001" : "000000000002"}`,
  roomId,
  username,
  type: "human",
  status: "online",
  joinedAt: "2026-12-15T00:00:00Z",
  lastSeenAt: "2026-12-15T00:00:00Z",
});
let nextId = 1;
const message = (roomId: string, seq: number, content: string, extra: object = {}): ChatMessage =>
  ({
    id: `00000000-0000-4000-9000-${String(nextId++).padStart(12, "0")}`,
    roomId,
    seq,
    senderId: "00000000-0000-4000-8000-000000000002",
    senderName: "小明",
    senderType: "human",
    content,
    mentions: [],
    traceId: `${roomId}-${seq}`,
    hopCount: 0,
    createdAt: "2026-12-15T02:20:00Z",
    ...extra,
  }) as ChatMessage;
const snapshot = (roomId: string, messages: ChatMessage[]) => ({
  type: "room.snapshot",
  self: person(roomId, "rd"),
  participants: [person(roomId, "rd"), person(roomId, "小明")],
  messages,
  latestSeq: messages.at(-1)?.seq ?? 0,
  invocations: [],
  whiteboard: [],
  approvals: [],
  features: ["room.switch"],
});

const noop = () => undefined;
const fakeLocal = {
  enabled: true,
  canManage: true,
  agents: [],
  removedAgents: [],
  keepAwake: { status: "active" },
} as unknown as LocalAgentsState;

/** 本机 Hive 的 /remote/编号/…：source、meta、access 照块 B 的接口回 */
function remoteApi(url: string): Response {
  if (url === `${REMOTE_BASE}/source`)
    return Response.json({
      key: KEY,
      origin: "http://10.0.0.9:8787",
      hiveName: "小明",
      username: "rd",
      tier: "full",
      features: ["read"],
    });
  if (url === `${REMOTE_BASE}/api/meta`)
    return Response.json({
      name: "小明",
      roomId: "general",
      httpUrl: REMOTE_BASE,
      wsUrl: `ws://hive.test/remote/${KEY}/ws`,
      mcpUrl: `${REMOTE_BASE}/mcp`,
    });
  if (url === `${REMOTE_BASE}/api/access`)
    return Response.json({
      role: "guest",
      kind: "human",
      sessionId: "00000000-0000-4000-8000-0000000000aa",
      roomId: "general",
      username: "rd",
      expiresAt: "2026-12-31T10:00:00Z",
      allowAgents: true,
      allowInvite: true,
      showTrace: true,
    });
  if (url.includes("/messages")) return Response.json({ messages: [], latestSeq: 0 });
  if (url.endsWith("/api/read-state")) return Response.json({ rooms: {} });
  return Response.json({ error: "not found" }, { status: 404 });
}

function host(overrides: Partial<RemoteRoomHostProps> = {}): RemoteRoomHostProps {
  return {
    route: { key: KEY, roomId: "general" },
    active: true,
    localBase: LOCAL,
    token: OWNER,
    serverName: "小明",
    roomName: "general",
    openOnPeer: vi.fn(),
    rejoin: vi.fn(),
    options: {
      local: fakeLocal,
      telemetryReady: false,
      activeInvocations: new Map(),
      invocationMessages: new Map(),
      autoSaveDraft: false,
      composerSendShortcut: "modifier-enter",
      richComposer: false,
      markMessageSent: noop,
      setGotoNotice: noop,
      closeMobilePanel: noop,
      setMobilePanel: noop,
      setMembersCollapsed: noop,
    },
    view: {
      roomsCollapsed: false,
      setRoomsCollapsed: noop,
      hostRooms: undefined,
      mobilePanel: undefined,
      openMobilePanel: noop,
      closeMobilePanel: noop,
      membersCollapsed: false,
      setMembersCollapsed: noop,
      panelWidths: { rooms: 240, members: 280, preview: 480 },
      resizePanel: noop,
      collapsePanel: noop,
      membersCloseRef: { current: null },
      dismissNotificationPrompt: noop,
      ensureNotificationPermission: async () => false,
      setGotoNotice: noop,
      timeFormat: "24h",
      composerSendShortcut: "modifier-enter",
      fingerTyping: false,
      richComposer: false,
      openSendSettings: noop,
      setSettingsTab: noop,
      setSettingsOpen: noop,
      accessNow: Date.now(),
      agentDialogOpen: false,
      openAgentDialog: noop,
      setInviteDialogOpen: noop,
      openGuestAgentDialog: noop,
      local: fakeLocal,
      desktopTerminal: { open: false, toggle: noop } as never,
      localAgentNames: new Set(),
      localAgentFor: () => undefined,
      agentSettingsButton: () => null,
      isRemovedMember: () => false,
      memberRecoveryActions: () => null,
      openAgentTerminal: async () => undefined,
      openProxySettings: noop,
      setRetryModelFor: noop,
      openRoomDialog: noop,
      setContextMenu: noop,
      attention: { seenTargets: [], markSeenOnScreen: noop },
    },
    ...overrides,
  };
}

function timeline() {
  return within(document.querySelector(".message-list")!.shadowRoot as unknown as HTMLElement);
}

/** 等来源三样回来、连接建起来 */
async function settle() {
  for (let index = 0; index < 6; index += 1) await act(async () => undefined);
}

describe("用本机界面看别人的房间", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    FakeSocket.instances = [];
    forgetRemoteSources();
    vi.stubGlobal("WebSocket", FakeSocket);
    fetchMock = vi.fn(async (input: RequestInfo | URL) => remoteApi(String(input)));
    vi.stubGlobal("fetch", fetchMock);
    Element.prototype.scrollTo = noop;
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
    delete (Element.prototype as Partial<Element>).scrollTo;
  });

  async function open(props: Partial<RemoteRoomHostProps> = {}, messages?: ChatMessage[]) {
    const view = render(<RemoteRoomHost {...host(props)} />);
    await settle();
    const socket = FakeSocket.instances.at(-1)!;
    act(() => {
      socket.open();
      socket.receive(
        snapshot(props.route?.roomId ?? "general", messages ?? [message("general", 1, "早")]),
      );
    });
    return { ...view, socket };
  }

  it("经本机 Hive 的 /remote/编号 取来源、连实时，带房主凭据，以你在那边的名字加入", async () => {
    const { socket } = await open();
    expect(socket.url).toBe(`ws://hive.test/remote/${KEY}/ws`);
    expect(socket.sent[0]).toMatchObject({
      type: "participant.join",
      username: "rd",
      roomId: "general",
      token: OWNER,
    });
    expect(await timeline().findByText("早")).toBeTruthy();
    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>;
    for (const [input, init] of calls) {
      expect(String(input).startsWith(`${REMOTE_BASE}/`), String(input)).toBe(true);
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${OWNER}`);
    }
    // 本机特有的接口（插件、产物数、代码面板）不去问：本机转接也不放行
    expect(calls.map(([input]) => String(input))).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/\/plugins$|attachments\?type=all/)]),
    );
  });

  it("只能看：输入框换成说明和「在对方页面打开」，本机特有的东西都不出现，标题旁写是谁的 Hive", async () => {
    const props = host();
    await open(props);
    expect(document.querySelector(".composer textarea, .composer [contenteditable]")).toBeNull();
    expect(screen.getByText("这一版只能看。要说话，点『在对方页面打开』")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "在对方页面打开" }));
    expect(props.openOnPeer).toHaveBeenCalledWith({
      origin: "http://10.0.0.9:8787",
      roomId: "general",
    });
    expect(screen.getByText("小明 的 Hive · 访客")).toBeTruthy();
    for (const name of ["新话题", "终端", "邀请成员", "接入 Agent", "带入我的 Agent"])
      expect(screen.queryByRole("button", { name }), name).toBeNull();
    expect(screen.queryByRole("button", { name: /^产物/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /分享/ })).toBeNull();
    expect(screen.queryByText("☾ 保持在线")).toBeNull();
    // 消息上没有引用、@；复制照常
    expect(timeline().queryByRole("button", { name: /引用回复/ })).toBeNull();
    expect(timeline().queryByRole("button", { name: /在输入框中提及/ })).toBeNull();
    expect(timeline().getAllByRole("button", { name: "复制消息原文" }).length).toBeGreaterThan(0);
  });

  it("对方的内容：外链图片点了才加载，HTML 不渲染，不认识的消息种类只说要新版", async () => {
    await open({}, [
      message(
        "general",
        1,
        '看图 ![截图](https://evil.example/x.png) <img src="https://evil.example/y.png"><script>alert(1)</script>',
      ),
      message("general", 2, "新东西", { kind: "hologram" }),
    ]);
    const list = timeline();
    expect(
      document.querySelector(".message-list")!.shadowRoot!.querySelector("img[src*='evil']"),
    ).toBeNull();
    expect(document.querySelector(".message-list")!.shadowRoot!.querySelector("script")).toBeNull();
    const placeholder = list.getByRole("button", { name: "外链图片 · 点一下加载：截图" });
    fireEvent.click(placeholder);
    expect(
      document
        .querySelector(".message-list")!
        .shadowRoot!.querySelector("img[src='https://evil.example/x.png']"),
    ).toBeTruthy();
    expect(list.getByText("这条消息要新版 SuperHive 才能看")).toBeTruthy();
    expect(list.queryByText("新东西")).toBeNull();
  });

  it("连不上：顶上黄条写到几点为止的消息、给「重试」，已经拉到的照常能看；点重试重新连", async () => {
    const { socket } = await open();
    act(() => {
      socket.receive({ type: "error", code: "REMOTE_UNREACHABLE", message: "连不上" });
      socket.close(4502);
    });
    const banner = await screen.findByRole("status");
    expect(banner.textContent).toMatch(/连不上 小明 的 Hive，下面是 \d\d:\d\d 以前的消息/);
    expect(timeline().getByText("早")).toBeTruthy();
    const before = FakeSocket.instances.length;
    fireEvent.click(within(banner).getByRole("button", { name: "重试" }));
    await settle();
    expect(FakeSocket.instances.length).toBe(before + 1);
  });

  it("连不上以后重试的那一下（还在 connecting）黄条不收起，接上了才收起，不闪", async () => {
    const { socket } = await open();
    act(() => {
      socket.receive({ type: "error", code: "REMOTE_UNREACHABLE", message: "连不上" });
      socket.close(4502);
    });
    const banner = await screen.findByRole("status");
    const before = FakeSocket.instances.length;
    fireEvent.click(within(banner).getByRole("button", { name: "重试" }));
    await settle();
    const retry = FakeSocket.instances.at(-1)!;
    expect(FakeSocket.instances.length).toBe(before + 1);
    // 新连接还没连上：以前这里黄条先收起，失败了再出来，看着闪一下
    expect(screen.getByRole("status").textContent).toMatch(/连不上 小明 的 Hive/);
    act(() => {
      retry.open();
      retry.receive(snapshot("general", [message("general", 1, "早")]));
    });
    await waitFor(() => expect(screen.queryByText(/连不上 小明 的 Hive/)).toBeNull());
  });

  it("本机这台连接太多被暂停（4409）：不自动重连，点一下继续", async () => {
    const { socket } = await open();
    act(() => socket.close(4409));
    await settle();
    const count = FakeSocket.instances.length;
    expect(screen.getByText("已暂停实时更新")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "点一下继续" }));
    await settle();
    expect(FakeSocket.instances.length).toBe(count + 1);
  });

  it("被移出这个房间：写「你已经不在这个房间了」，说明和按钮都收起", async () => {
    const { socket } = await open();
    act(() =>
      socket.receive({ type: "room.access-ended", roomId: "general", fallbackRoomId: "design" }),
    );
    await settle();
    expect(screen.getByText("你已经不在这个房间了")).toBeTruthy();
    expect(screen.queryByText("这一版只能看。要说话，点『在对方页面打开』")).toBeNull();
    // 就地写，不说「已切换到 # design」（没换房间）
    expect(screen.queryByText(/已切换到/)).toBeNull();
  });

  it("房间被对方删了、归档了：也是就地写「你已经不在这个房间了」，不说「已切换到」", async () => {
    const { socket } = await open();
    act(() =>
      socket.receive({ type: "room.deleted", roomId: "general", fallbackRoomId: "design" }),
    );
    await settle();
    expect(screen.getByText("你已经不在这个房间了")).toBeTruthy();
    expect(screen.queryByText(/已切换/)).toBeNull();
  });

  it("身份结束（4401）：不重连，给「用新的邀请链接重新加入…」", async () => {
    const props = host();
    const { socket } = await open(props);
    act(() => socket.close(4401));
    await settle();
    const count = FakeSocket.instances.length;
    expect(screen.getByText("你在 小明 的访客身份已经结束")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "用新的邀请链接重新加入…" }));
    expect(props.rejoin).toHaveBeenCalled();
    await settle();
    expect(FakeSocket.instances.length).toBe(count);
  });

  it("身份结束后用新的邀请链接重新加入了（侧栏那台从 ended 变回 ok）：黄条收起，重新连上", async () => {
    const props = host({ hiveStatus: "ok" });
    const { socket, rerender } = await open(props);
    act(() => socket.close(4401));
    rerender(<RemoteRoomHost {...props} hiveStatus="ended" />);
    await settle();
    expect(screen.getByText("你在 小明 的访客身份已经结束")).toBeTruthy();
    const count = FakeSocket.instances.length;
    rerender(<RemoteRoomHost {...props} hiveStatus="ok" />);
    await settle();
    expect(screen.queryByText("你在 小明 的访客身份已经结束")).toBeNull();
    expect(FakeSocket.instances.length).toBe(count + 1);
  });

  it("切到别的房间再切回来、收起再打开：打开过的马上显示，不等快照；不显示时断开实时连接", async () => {
    const props = host();
    const view = await open(props);
    const route = (roomId: string): RemoteRoute => ({ key: KEY, roomId });
    view.rerender(<RemoteRoomHost {...props} route={route("design")} />);
    await settle();
    const socket = view.socket;
    act(() => socket.receive(snapshot("design", [message("design", 1, "设计")])));
    expect(timeline().getByText("设计")).toBeTruthy();
    view.rerender(<RemoteRoomHost {...props} route={route("general")} />);
    expect(timeline().getByText("早")).toBeTruthy();
    // 收起（切回本机房间）：连接关掉，什么都不画
    view.rerender(<RemoteRoomHost {...props} route={route("general")} active={false} />);
    await settle();
    expect(socket.readyState).toBe(3);
    expect(document.querySelector(".remote-native-room")).toBeNull();
    view.rerender(<RemoteRoomHost {...props} route={route("general")} active />);
    expect(timeline().getByText("早")).toBeTruthy();
  });

  it("提醒、飞书卡片点进来的（带 messageId）：消息到了以后跳到那一条；切走再切回来不再跳", async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const messages = Array.from({ length: 40 }, (_, index) =>
      message("general", index + 1, `第 ${index + 1} 条`),
    );
    const target = messages[2]!;
    const route: RemoteRoute = { key: KEY, roomId: "general", messageId: target.id };
    const props = host({ route });
    const view = await open(props, messages);
    const article = () =>
      document
        .querySelector(".message-list")!
        .shadowRoot!.querySelector<HTMLElement>(`[data-message-id="${target.id}"]`);
    // 默认只画最近 25 条：第 3 条要先把窗口放大才挂得上
    await waitFor(() => expect(article()?.classList.contains("highlighted")).toBe(true));
    expect(scrolled).toHaveBeenCalledTimes(1);
    view.rerender(<RemoteRoomHost {...props} active={false} />);
    await settle();
    view.rerender(<RemoteRoomHost {...props} active />);
    await settle();
    expect(scrolled).toHaveBeenCalledTimes(1);
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it("3D 房间的远端工位和讨论桌都遵守未知消息类型的展示限制", async () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const start = message("general", 1, "开始讨论");
      const agents = ["Bee", "Pollen"].map((username, i) => ({
        ...person("general", username),
        id: "bee-" + i,
        type: "agent",
      }));
      const unknown = message("general", 2, "新版正文", {
        senderId: agents[0]!.id,
        senderName: "Bee",
        senderType: "agent",
        kind: "hologram",
        traceId: start.traceId,
      });
      const { socket, container } = await open({}, [start, unknown]);
      act(() => {
        for (const agent of agents) {
          socket.receive({ type: "presence.changed", participant: agent });
          socket.receive({
            type: "invocation.updated",
            invocation: {
              id: "task-" + agent.id,
              agentId: agent.id,
              agentName: agent.username,
              roomId: "general",
              messageId: start.id,
              status: "running",
              requesterName: "小明",
              requesterType: "human",
              attempts: 1,
              createdAt: start.createdAt,
              updatedAt: start.createdAt,
            },
          });
        }
      });
      expect(timeline().getByText("这条消息要新版 SuperHive 才能看")).toBeTruthy();
      fireEvent.click(container.querySelector(".room-view-toggle")!);
      const station = await screen.findByRole("button", { name: /查看 Bee 的输出/ });
      expect(container.querySelectorAll(".office-meeting .office-screen")).toHaveLength(2);
      expect(container.querySelector(".office-speech")).toBeNull();
      fireEvent.click(station);
      expect(screen.getByRole("dialog").textContent).not.toContain("新版正文");
      expect(screen.getByText("（暂无输出）")).toBeTruthy();
    } finally {
      canvas.mockRestore();
    }
  });

  it("远端收回执行过程查看权限时，工位隐藏步骤，Esc 仍可关闭并回焦", async () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const roomId = "general";
      const start = message(roomId, 1, "开始执行");
      const agent = { ...person(roomId, "Bee"), id: "bee", type: "agent" };
      const { socket, container } = await open({}, [start]);
      const trace = {
        type: "invocation.trace",
        roomId,
        invocationId: "task",
        steps: [
          {
            id: "step",
            kind: "text",
            text: "第一行\n第二行\n第三行\n第四行",
            startedAt: start.createdAt,
          },
        ],
      };
      act(() => {
        socket.receive({ type: "presence.changed", participant: agent });
        socket.receive({
          type: "invocation.updated",
          invocation: {
            id: trace.invocationId,
            roomId,
            agentId: agent.id,
            agentName: agent.username,
            messageId: start.id,
            status: "running",
            requesterName: "小明",
            requesterType: "human",
            attempts: 1,
            createdAt: start.createdAt,
            updatedAt: start.createdAt,
          },
        });
        socket.receive(trace);
      });
      fireEvent.click(container.querySelector(".room-view-toggle")!);
      const station = await screen.findByRole("button", { name: /查看 Bee 的输出/ });
      station.focus();
      fireEvent.click(station);
      const dialog = screen.getByRole("dialog");
      const expand = within(dialog).getByRole("button", { name: "展开全文" });
      expand.focus();
      expect(document.activeElement).toBe(expand);
      act(() =>
        socket.receive({
          type: "presence.changed",
          participant: {
            ...person(roomId, "rd"),
            access: {
              kind: "guest",
              sessionId: "00000000-0000-4000-8000-0000000000aa",
              expiresAt: null,
              showTrace: false,
            },
          },
        }),
      );
      expect(dialog.textContent).not.toContain("第一行");
      expect(dialog.contains(document.activeElement)).toBe(true);
      act(() => socket.receive(trace));
      expect(dialog.querySelector(".trace-log")).toBeNull();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(station);
    } finally {
      canvas.mockRestore();
    }
  });

  it("切到 3D 房间不把遮住的新消息记已读，返回对话流再更新", async () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const { socket, container } = await open();
      const toggle = container.querySelector<HTMLButtonElement>(".room-view-toggle")!;
      fireEvent.click(toggle);
      await screen.findByText("房间里还没有 Agent");
      const puts = () =>
        (fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>)
          .filter(
            ([url, init]) => String(url).endsWith("/api/read-state") && init?.method === "PUT",
          )
          .map(([, init]) => JSON.parse(String(init?.body)).rooms.general);
      vi.useFakeTimers();
      act(() =>
        socket.receive({ type: "message.created", message: message("general", 2, "新消息") }),
      );
      act(() => vi.advanceTimersByTime(1000));
      expect(puts()).not.toContain(2);
      fireEvent.click(toggle);
      act(() => vi.advanceTimersByTime(1000));
      expect(puts()).toContain(2);
    } finally {
      vi.useRealTimers();
      canvas.mockRestore();
    }
  });

  it("看着的时候把读到的位置写回对方（经本机转接）", async () => {
    await open({}, [message("general", 1, "早"), message("general", 2, "午")]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 900));
    });
    const put = (fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>).find(
      ([, init]) => init?.method === "PUT",
    );
    expect(String(put?.[0])).toBe(`${REMOTE_BASE}/api/read-state`);
    expect(JSON.parse(String(put?.[1]?.body))).toEqual({ rooms: { general: 2 } });
  });
});
