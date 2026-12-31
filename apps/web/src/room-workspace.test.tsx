// @vitest-environment jsdom

import { useRef, useState } from "react";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, MetaResponse, Participant, RoomSummary } from "@superhive/protocol";
import type { LocalAgentsState } from "./local-agents";
import {
  LOCAL_SOURCE_ID,
  RoomWorkspace,
  useRoomWorkspace,
  type RoomSource,
  type RoomWorkspaceOptions,
} from "./room-workspace";
import { useRoomConnection, type RoomConnectionScope } from "./use-room-connection";
import { useRoomData } from "./use-room-data";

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
  close() {
    this.readyState = 3;
    this.emit("close", new Event("close"));
  }
  receive(event: object) {
    this.emit("message", new MessageEvent("message", { data: JSON.stringify(event) }));
  }
}

const LOCAL_BASE = "http://hive.test";
const REMOTE_BASE = "http://hive.test/remote/abc123def456";
const REMOTE_ID = "remote:abc123def456";

const metaFor = (wsUrl: string) =>
  ({
    name: "SuperHive",
    roomId: "general",
    httpUrl: "http://hive.test",
    wsUrl,
    mcpUrl: "http://hive.test/mcp",
  }) as MetaResponse;

const makeLocalSource = (authToken: string): RoomSource => ({
  id: LOCAL_SOURCE_ID,
  base: LOCAL_BASE,
  authToken,
  meta: metaFor("ws://hive.test/ws"),
  self: { username: "Alice", isOwner: true },
});
/** 别人的房间：经本机 Hive 的 /remote/:key 转接，访客令牌只在本机 Hive 手里，网页拿的是本机给的令牌 */
const makeRemoteSource = (authToken: string): RoomSource => ({
  id: REMOTE_ID,
  base: REMOTE_BASE,
  authToken,
  // 对方公布的地址（另一台机器）：连接走同源的 base + /ws，不直连对方
  meta: metaFor("ws://peer.example:8787/ws"),
  self: { username: "Alice", isOwner: false },
  readOnly: true,
});
// 和 App 里一样，来源（连同 meta）在身份不变时是同一个对象：meta 换了对象，连接会重连
const LOCAL = makeLocalSource("local-token");
const REMOTE = makeRemoteSource("remote-token");

const person = (roomId: string, username = "Alice"): Participant => ({
  id: `${roomId}-${username}`,
  roomId,
  username,
  type: "human",
  status: "online",
  joinedAt: "2026-12-15T00:00:00Z",
  lastSeenAt: "2026-12-15T00:00:00Z",
});
const message = (roomId: string, seq: number, content: string): ChatMessage => ({
  id: `${roomId}-${seq}-${content}`,
  roomId,
  seq,
  senderId: `${roomId}-Bob`,
  senderName: "Bob",
  senderType: "human",
  content,
  mentions: [],
  traceId: `${roomId}-${seq}`,
  hopCount: 0,
  createdAt: "2026-12-15T00:00:00Z",
});
const snapshot = (roomId: string, messages: ChatMessage[]) => ({
  type: "room.snapshot",
  self: person(roomId),
  participants: [person(roomId), person(roomId, "Bob")],
  messages,
  latestSeq: messages.at(-1)?.seq ?? 0,
  invocations: [],
  whiteboard: [],
  approvals: [],
  features: ["room.switch"],
});

const noOp = () => undefined;
const fakeLocal = {
  enabled: false,
  canManage: false,
  agents: [],
  removedAgents: [],
  keepAwake: undefined,
} as unknown as LocalAgentsState;
const emptyMap = new Map();
const spies = {
  setContextMenu: vi.fn(),
  refreshRooms: vi.fn(async () => undefined),
  switchRoom: vi.fn(),
  upsertRoom: vi.fn(),
  removeRoom: vi.fn(),
};
const globalEvents = {
  onInvocation: vi.fn(),
  onSchedule: vi.fn(),
  onWhiteboard: vi.fn(),
  onRoomActivity: vi.fn(),
  onRoomDeleted: vi.fn(),
  onReadState: vi.fn(),
  onSnapshot: vi.fn(),
};

type Harness = {
  workspace: ReturnType<typeof useRoomWorkspace>;
  room: ReturnType<typeof useRoomData>;
};

/**
 * 和 App 一样的接法：useRoomData → useRoomWorkspace → useRoomConnection → <RoomWorkspace>。
 * 来源和房间由外面的 props 给，测试里 rerender 换
 */
function Workspace({
  source,
  roomId,
  out,
  sessions = false,
  options,
}: {
  source: RoomSource;
  roomId: string;
  /** 能切子会话，草稿自动保存 */
  sessions?: boolean;
  out: { current: Harness | undefined };
  options?: Partial<RoomWorkspaceOptions>;
}) {
  // 本机的连接管全局事件；别人的房间另开的只管这个房间
  const scope: RoomConnectionScope = source.id === LOCAL_SOURCE_ID ? "all" : "room";
  const [error, setError] = useState<string>();
  const [sessionId, setSessionId] = useState<string>();
  const [connectionState, setConnectionState] = useState<"connecting" | "online" | "offline">(
    "connecting",
  );
  const room = useRoomData({
    base: source.base,
    authToken: source.authToken,
    currentRoomId: roomId,
    sourceId: source.id,
  });
  const workspace = useRoomWorkspace({
    source,
    room,
    currentRoomId: roomId,
    currentRoom: undefined,
    local: fakeLocal,
    telemetryReady: false,
    activeInvocations: emptyMap,
    invocationMessages: emptyMap,
    ...(sessions && {
      sessionNav: { id: sessionId, select: setSessionId, browse: noOp, create: noOp },
    }),
    autoSaveDraft: sessions,
    composerSendShortcut: "modifier-enter",
    richComposer: false,
    markMessageSent: noOp,
    setError,
    setGotoNotice: noOp,
    closeMobilePanel: noOp,
    setMobilePanel: noOp,
    setMembersCollapsed: noOp,
    ...options,
  });
  useRoomConnection({
    scope,
    meta: source.meta,
    username: source.self.username,
    authToken: source.authToken,
    base: source.base,
    currentRoomId: roomId,
    room,
    refreshRooms: spies.refreshRooms,
    switchRoom: spies.switchRoom,
    upsertRoom: spies.upsertRoom,
    removeRoom: spies.removeRoom,
    onAccessLost: noOp,
    setConnectionState,
    setError,
    setArtifactsEpoch: workspace.setArtifactsEpoch,
    setPendingNewMessages: noOp,
    setRecallCandidateId: noOp,
    setWorktreeNotices: noOp,
    worktreeNoticeVersion: useRef(0),
    setPendingAnswers: noOp,
    notificationPreferencesRef: useRef({
      messageNotifications: "off" as const,
      notificationSound: false,
      presenceNotifications: false,
    }),
    slowOpsRef: useRef(undefined),
    pendingRef: workspace.pendingRef,
    setIncidentAttention: noOp,
    onPluginsChanged: workspace.onPluginsChanged,
    attentionRef: useRef(undefined),
    // 两种都给：本机那条（scope "all"）转交全局事件，别人的房间那条一个都不该调
    globalEventsRef: useRef(globalEvents),
  });
  out.current = { workspace, room };
  return (
    <RoomWorkspace
      workspace={workspace}
      roomsCollapsed={false}
      setRoomsCollapsed={noOp}
      hostRooms={undefined}
      mobilePanel={undefined}
      openMobilePanel={noOp}
      closeMobilePanel={noOp}
      membersCollapsed={false}
      setMembersCollapsed={noOp}
      panelWidths={{ rooms: 240, members: 280, preview: 480 }}
      resizePanel={noOp}
      collapsePanel={noOp}
      membersCloseRef={useRef<HTMLButtonElement>(null)}
      error={error}
      setError={setError}
      showNotificationPrompt={false}
      dismissNotificationPrompt={noOp}
      ensureNotificationPermission={async () => false}
      worktreeNotices={emptyMap}
      setWorktreeNotices={noOp}
      setGotoNotice={noOp}
      connectionState={connectionState}
      loadingStatus={undefined}
      timeFormat="24h"
      composerSendShortcut="modifier-enter"
      fingerTyping={false}
      richComposer={false}
      openSendSettings={noOp}
      setSettingsTab={noOp}
      setSettingsOpen={noOp}
      accessNow={Date.now()}
      agentDialogOpen={false}
      openAgentDialog={noOp}
      setInviteDialogOpen={noOp}
      openGuestAgentDialog={noOp}
      openProgressOverview={undefined}
      local={fakeLocal}
      desktopTerminal={undefined}
      localAgentNames={new Set()}
      localAgentFor={() => undefined}
      agentSettingsButton={() => null}
      isRemovedMember={() => false}
      memberRecoveryActions={() => null}
      openAgentTerminal={async () => undefined}
      openProxySettings={noOp}
      setRetryModelFor={noOp}
      openRoomDialog={noOp}
      openSenderMenu={noOp}
      openMemberMenu={noOp}
      setContextMenu={spies.setContextMenu}
      attention={{ seenTargets: [], markSeenOnScreen: noOp }}
    />
  );
}

/** 对话流画在 shadow DOM 里 */
function timeline() {
  return within(document.querySelector(".message-list")!.shadowRoot as unknown as HTMLElement);
}

function authorizationOf(init: RequestInit | undefined) {
  return new Headers(init?.headers).get("Authorization");
}

/** 让挂起的 fetch、effect 跑完 */
async function settle() {
  for (let index = 0; index < 5; index += 1) await act(async () => undefined);
}

// 长历史的几个用例要反复渲染整页，机器忙时单个可能超过默认 5 秒
vi.setConfig({ testTimeout: 60_000 });

describe("RoomWorkspace", () => {
  it("录音时会话在别处被归档、切到别人的房间：输入框不见了，语音马上停", () => {
    const sessionNav = { id: "s1", select: noOp, browse: noOp, create: noOp };
    const room = (archived: boolean) =>
      ({
        id: "general",
        name: "general",
        sessions: [{ id: "s1", title: "校对", archived }],
      }) as unknown as RoomSummary;
    const out: { current: Harness | undefined } = { current: undefined };
    const show = (options: Partial<RoomWorkspaceOptions>) => (
      <Workspace source={LOCAL} roomId="general" out={out} options={{ sessionNav, ...options }} />
    );
    const view = render(show({ currentRoom: room(false) }));
    const cancel = vi.spyOn(out.current!.workspace.composer.voice, "cancel");
    const mic = () => view.queryByRole("button", { name: "语音输入" });
    expect(mic()).not.toBeNull();
    view.rerender(show({ currentRoom: room(true) }));
    expect(mic()).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
    view.rerender(show({ currentRoom: room(false) }));
    expect(cancel).toHaveBeenCalledTimes(1);
    // 本机这块只是藏起来，输入框还在
    view.rerender(show({ currentRoom: room(false), active: false }));
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  let fetchMock: ReturnType<typeof vi.fn>;
  // jsdom 没有这两个。整个文件只装一次：哪条用例超时了，它没跑完的部分不会把后面用例的拆掉
  beforeAll(() => {
    Element.prototype.scrollTo = noOp;
    Element.prototype.scrollIntoView = noOp;
  });
  afterAll(() => {
    delete (Element.prototype as Partial<Element>).scrollTo;
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });
  beforeEach(() => {
    FakeSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/\/plugins$/.test(url)) return Response.json({ plugins: [] });
      if (url.includes("/messages")) return Response.json({ messages: [], latestSeq: 0 });
      if (url.includes("/attachments?"))
        return Response.json({
          artifacts: [],
          counts: { all: 0, image: 0, document: 0, code: 0, other: 0 },
        });
      if (url.includes("/whiteboard")) return Response.json({ entries: [] });
      // 其余的（待办、代码面板等）当作这台 Server 没有：界面照常显示，只是这块是空的
      return Response.json({ error: "not found" }, { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    localStorage.clear();
  });

  function mount(source: RoomSource, roomId = "general", sessions = false) {
    const out: { current: Harness | undefined } = { current: undefined };
    const page = (next: RoomSource, nextRoomId: string) => (
      <Workspace source={next} roomId={nextRoomId} out={out} sessions={sessions} />
    );
    const view = render(page(source, roomId));
    return {
      ...view,
      out,
      /** 换来源或房间：像 App 那样先 enterRoom（记下当前的、换上要去的缓存），再换 props */
      enter(next: RoomSource, nextRoomId: string) {
        act(() => {
          out.current!.workspace.enterRoom(nextRoomId, next.id);
          view.rerender(page(next, nextRoomId));
        });
      },
      /** 只换 props，不先 enterRoom */
      rerenderWith(next: RoomSource, nextRoomId: string) {
        act(() => view.rerender(page(next, nextRoomId)));
      },
    };
  }

  /** 最新那条连接：连上，收到这个房间的快照 */
  function connect(roomId: string, messages: ChatMessage[]) {
    const socket = FakeSocket.instances.at(-1)!;
    act(() => {
      socket.open();
      socket.receive(snapshot(roomId, messages));
    });
    return socket;
  }

  it("在 3D 房间来信时，保留正在阅读的历史首行，返回后仍读得到原句", async () => {
    const { out, container } = mount(LOCAL);
    const history = Array.from({ length: 65 }, (_, i) =>
      message("general", i + 1, "历史消息 " + i),
    );
    const socket = connect("general", history);
    const log = container.querySelector<HTMLElement>(".message-list")!;
    Object.defineProperties(log, { scrollHeight: { value: 1760 }, clientHeight: { value: 640 } });
    log.scrollTop = 600;
    act(() => {
      log.dispatchEvent(new Event("scroll"));
    });
    const first = () => out.current!.workspace.messageWindow.timeline[0]?.message.id;
    const anchor = first();
    expect(anchor).toBeTruthy();
    expect(anchor).not.toBe(history[0]?.id);
    act(() => out.current!.workspace.setRoomViewOpen(true));
    for (let i = 66; i < 69; i++) {
      act(() =>
        socket.receive({
          type: "message.created",
          message: message("general", i, "来信"),
        }),
      );
    }
    act(() => out.current!.workspace.setRoomViewOpen(false));
    expect(first()).toBe(anchor);
    expect(out.current!.workspace.messageWindow.timeline.at(-1)?.message.seq).toBe(68);
  });

  it("工作室只借用抽屉，不覆盖普通对话选中的进展页", async () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const { out, container, findByText } = mount(LOCAL);
      connect("general", []);
      const workspace = () => out.current!.workspace;
      act(() => {
        workspace().setSidePanelTab("whiteboard");
        workspace().setProgressPage("todos");
      });
      const toggle = container.querySelector<HTMLButtonElement>(".room-view-toggle")!;
      act(() => toggle.click());
      await findByText("房间里还没有 Agent");
      expect(container.querySelector(".chat-panel[data-studio]")).toBeTruthy();
      expect(workspace().sidePanelTab).toBe("members");
      act(() => {
        workspace().setSidePanelTab("whiteboard");
        workspace().setProgressPage("board");
      });
      expect(workspace().progressPage).toBe("board");
      act(() => container.querySelector<HTMLButtonElement>(".members-drawer-toggle")!.click());
      expect(workspace().sidePanelTab).toBe("members");
      act(() => toggle.click());
      expect(container.querySelector(".chat-panel[data-studio]")).toBeNull();
      expect(workspace().sidePanelTab).toBe("whiteboard");
      expect(workspace().progressPage).toBe("todos");
    } finally {
      canvas.mockRestore();
    }
  });

  it("3D 定位保留原场景和对话阅读窗口，顶部切换才回对话，不跨来源沿用", async () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const { out, container, enter, findByText } = mount(LOCAL);
      const first = message("general", 1, "留在同一个阅读窗口");
      connect("general", [first]);
      const log = container.querySelector<HTMLElement>(".message-list")!;
      log.getBoundingClientRect = () => new DOMRect(0, 0, 800, 640.5);
      const toggle = container.querySelector<HTMLButtonElement>(".room-view-toggle")!;
      expect(container.querySelector(".agent-room")).toBeNull();
      expect(out.current!.workspace.AgentRoom).toBeUndefined();
      act(() => toggle.click());
      await findByText("房间里还没有 Agent");
      expect(log.hasAttribute("inert")).toBe(true);
      expect(log.style.height).toBe("640.5px");
      expect(log.style.width).toBe("800px");
      expect(log.getAttribute("aria-live")).toBe("off");
      const scene = container.querySelector(".agent-room");
      act(() => out.current!.workspace.jump.jumpToMessage(first.id));
      const detail = document.querySelector<HTMLElement>(".studio-message-dialog")!;
      expect(detail.textContent).toContain(first.content);
      expect(log.hasAttribute("inert")).toBe(true);
      expect(container.querySelector(".agent-room")).toBe(scene);
      fireEvent.keyDown(detail, { key: "Escape" });
      expect(document.querySelector(".studio-message-dialog")).toBeNull();
      expect(container.querySelector(".agent-room")).toBe(scene);
      act(() => toggle.click());
      expect(log.hasAttribute("inert")).toBe(false);
      expect(log.style.height).toBe("");
      expect(log.style.width).toBe("");
      expect(container.querySelector(".message-list")).toBe(log);
      expect(container.querySelector(".agent-room")).toBeNull();
      act(() => toggle.click());
      expect(container.querySelector(".agent-room")).toBeTruthy();
      enter(LOCAL, "garden");
      expect(out.current!.workspace.roomViewOpen).toBe(true);
      expect(container.querySelector(".agent-room")).not.toBe(scene);
      enter(REMOTE, "general");
      expect(container.querySelector(".agent-room")).toBeNull();
      expect(out.current!.workspace.roomViewOpen).toBe(false);
    } finally {
      canvas.mockRestore();
    }
  });

  it("点击进入 3D 时先并行预载角色图集，房间挂载后直接复用，不再重复请求", async () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const created: HTMLImageElement[] = [];
    vi.stubGlobal(
      "Image",
      class {
        constructor() {
          const image = document.createElement("img");
          created.push(image);
          return image;
        }
      },
    );
    try {
      const { container } = mount(LOCAL);
      connect("general", [message("general", 1, "预载")]);
      const toggle = container.querySelector<HTMLButtonElement>(".room-view-toggle")!;
      const actors = () => created.filter((image) => /actors/.test(image.src));
      expect(actors()).toHaveLength(0);
      act(() => toggle.click());
      // 房间模块还在下载，图集请求已经发出。
      expect(actors()).toHaveLength(1);
      await waitFor(() => expect(container.querySelector(".agent-room")).toBeTruthy());
      // 房间只另取背景图，角色图集沿用预载的那一张。
      expect(actors()).toHaveLength(1);
      expect(created).toHaveLength(2);
      expect(
        created.some((image) => /actors/.test(image.src) && /day|night|hall/.test(image.src)),
      ).toBe(false);
    } finally {
      canvas.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { gap: 0, mode: "已加载" },
    { gap: 40, mode: "已加载" },
    { gap: 120, mode: "补拉成功" },
    { gap: 120, mode: "请求失败" },
    { gap: 120, mode: "消息失效" },
    { gap: 120, mode: "取消定位" },
    { gap: 120, mode: "关闭面板" },
  ])("从 3D 输出定位原文保留焦点和草稿（$mode，相隔 $gap 条）", async ({ gap, mode }) => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const { out, container, findByText } = mount(LOCAL);
      const first = {
        ...message("general", 1, "待核对的原文"),
        id: "00000000-0000-4000-8000-000000000001",
      };
      const bot = { ...person("general", "Helper"), type: "agent", status: "busy" };
      const answer: ChatMessage = {
        ...message("general", gap + 2, `[回到原文](#message/${first.id}/1)`),
        senderId: bot.id,
        senderName: bot.username,
        senderType: "agent",
      };
      const history = Array.from({ length: gap }, (_, i) =>
        message("general", i + 2, "中间消息 " + i),
      );
      const socket = connect("general", [first, ...history, answer].slice(-100));
      act(() => {
        socket.receive({ type: "presence.changed", participant: bot });
        out.current!.workspace.composer.setDraft("保留这份草稿");
      });
      act(() => container.querySelector<HTMLButtonElement>(".room-view-toggle")!.click());
      await findByText("工作中", { selector: ".office-state" });
      act(() => container.querySelector<HTMLButtonElement>(".office-screen")!.click());
      const dialog = within(document.querySelector<HTMLElement>(".office-output")!);
      const link = await dialog.findByRole("button", { name: "回到原文" });
      let finish!: (response: Response) => void;
      if (mode !== "已加载") {
        fetchMock.mockReturnValueOnce(
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
        );
      }
      link.focus();
      fireEvent.click(link);
      if (mode !== "已加载") {
        expect(document.activeElement).toBe(link);
        expect(dialog.getByText("正在加载更早的消息…")).toBeTruthy();
        fireEvent.keyDown(link, { key: "Tab" });
        const cancel = dialog.getByRole("button", { name: "取消" });
        expect(document.activeElement).toBe(cancel);
        if (mode === "取消定位") fireEvent.click(cancel);
        if (mode === "关闭面板") fireEvent.keyDown(cancel, { key: "Escape" });
        finish(
          mode === "请求失败"
            ? new Response(null, { status: 503 })
            : Response.json({
                messages: mode === "消息失效" ? [] : [first, ...history],
                latestSeq: answer.seq,
              }),
        );
      }
      await settle();
      if (mode === "已加载" || mode === "补拉成功") {
        const detail = document.querySelector<HTMLElement>(".studio-message-dialog")!;
        expect(document.querySelector(".office-output")).toBeNull();
        expect(
          detail.querySelector(`article[data-message-id="${first.id}"]`)?.textContent,
        ).toContain(first.content);
        expect(document.activeElement).toBe(detail);
        expect(container.querySelector(".message-list")!.hasAttribute("inert")).toBe(true);
        expect(out.current!.workspace.roomViewOpen).toBe(true);
        expect(out.current!.workspace.jump.pendingJumpId).toBeUndefined();
        fireEvent.keyDown(detail, { key: "Escape" });
        expect(document.querySelector(".studio-message-dialog")).toBeNull();
        expect(container.querySelector(".agent-room")).toBeTruthy();
      } else {
        expect(out.current!.workspace.roomViewOpen).toBe(true);
        if (mode === "关闭面板") {
          expect(document.querySelector(".office-output")).toBeNull();
        } else {
          expect(document.querySelector(".office-output")?.contains(document.activeElement)).toBe(
            true,
          );
          if (mode === "取消定位") {
            expect(dialog.queryByRole("status")).toBeNull();
            expect(document.activeElement).toBe(link);
          } else
            expect(dialog.getByRole("alert").textContent).toContain(
              mode === "请求失败" ? "503" : "不在了",
            );
        }
      }
      expect(container.querySelector("textarea")?.value).toBe("保留这份草稿");
      expect(socket.sent.some((event) => event.type === "message.send")).toBe(false);
    } finally {
      canvas.mockRestore();
    }
  });

  it("分享只操作当前 3D 房间的选区，筛选后全选不包含隐藏消息，切换房间清空选择", async () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const { out, container, enter, findByText } = mount(LOCAL);
      const messages = Array.from({ length: 12 }, (_, n) =>
        message("general", n + 1, (n < 2 ? "计划" : "日常") + n),
      );
      connect("general", messages);
      fireEvent.click(container.querySelector(".room-view-toggle")!);
      await findByText("房间里还没有 Agent");
      const studio = container.querySelector(".agent-room");
      const button = container.querySelector<HTMLButtonElement>(".share-fab")!;
      button.focus();
      fireEvent.click(button);
      const panel = document.querySelector<HTMLElement>(".studio-message-dialog")!;
      const picker = within(panel);
      expect(picker.getAllByRole("checkbox")).toHaveLength(12);
      fireEvent.click(picker.getAllByRole("checkbox")[0]!);
      fireEvent.change(picker.getByRole("searchbox"), { target: { value: "计划" } });
      expect(picker.getAllByRole("checkbox")).toHaveLength(2);
      fireEvent.click(picker.getByText("全选"));
      expect(out.current!.workspace.share.selectedMessages.map((m) => m.seq)).toEqual([1, 2, 12]);
      fireEvent.click(picker.getByText("清空"));
      expect(out.current!.workspace.share.selectedMessages.map((m) => m.seq)).toEqual([12]);
      fireEvent.keyDown(panel, { key: "Escape" });
      expect(document.querySelector(".studio-share-list")).toBeNull();
      expect(container.querySelector(".agent-room")).toBe(studio);
      expect(document.activeElement).toBe(button);
      fireEvent.click(button);
      fireEvent.click(
        within(document.querySelector<HTMLElement>(".studio-message-dialog")!).getByText("全选"),
      );
      enter(LOCAL, "garden");
      expect(out.current!.workspace.share.selectedMessageIds.size).toBe(0);
      expect(document.querySelector(".studio-share-list")).toBeNull();
      expect(out.current!.workspace.roomViewOpen).toBe(true);
    } finally {
      canvas.mockRestore();
    }
  });

  it("3D 房间等待历史定位期间进入分享会取消旧定位，详情不叠在分享上，关闭后重新定位正常", async () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const { out, container, findByText } = mount(LOCAL);
      const first = message("general", 1, "最早的第 1 条消息");
      const all = [
        first,
        ...Array.from({ length: 120 }, (_, i) => message("general", i + 2, `历史消息 ${i + 2}`)),
      ];
      const socket = connect("general", all.slice(-50));
      act(() => out.current!.workspace.composer.setDraft("保留未发草稿"));
      fireEvent.click(container.querySelector(".room-view-toggle")!);
      await findByText("房间里还没有 Agent");

      let resolveHistory!: (response: Response) => void;
      const defaultFetch = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((input, init) => {
        if (String(input).includes("/messages?afterSeq=0")) {
          return new Promise<Response>((resolve) => {
            resolveHistory = resolve;
          });
        }
        return defaultFetch(input, init);
      });

      // 模拟搜索第 1 条触发历史补拉，响应尚未回来
      let firstLocate!: Promise<void>;
      act(() => {
        firstLocate = out.current!.workspace.locateMessage({
          messageId: first.id,
          messageSeq: first.seq,
        });
      });
      await vi.waitFor(() => expect(resolveHistory).toBeTypeOf("function"));

      // 在历史补拉等待期间打开分享并勾选第 121 条
      fireEvent.click(container.querySelector(".share-fab")!);
      const sharePanel = document.querySelector<HTMLElement>(".studio-message-dialog")!;
      expect(sharePanel.querySelector(".studio-share-list")).toBeTruthy();
      const firstCheckbox = within(sharePanel).getAllByRole("checkbox")[0]!;
      fireEvent.click(firstCheckbox);
      expect(out.current!.workspace.share.selectedMessages.map((m) => m.seq)).toEqual([121]);

      // 放行迟到的历史响应：不能弹出第 1 条消息详情叠在分享上
      await act(async () => {
        resolveHistory(Response.json({ messages: all.slice(0, 71), latestSeq: 121 }));
        await firstLocate;
      });
      await settle();
      expect(document.querySelectorAll(".studio-message-dialog")).toHaveLength(1);
      expect(document.querySelector(".studio-message-body")).toBeNull();
      expect(out.current!.workspace.jump.studioMessage).toBeUndefined();
      expect(out.current!.workspace.share.shareMode).toBe(true);
      expect(out.current!.workspace.share.selectedMessages.map((m) => m.seq)).toEqual([121]);
      expect(container.querySelector("textarea")?.value).toBe("保留未发草稿");
      expect(socket.sent.some((event) => event.type === "message.send")).toBe(false);

      // 反向互斥：分享开着时若有新的消息定位生效，先退出分享再打开详情，不叠双层
      act(() => out.current!.workspace.jump.jumpToMessage(all[120]!.id));
      expect(out.current!.workspace.share.shareMode).toBe(false);
      expect(document.querySelector(".studio-share-list")).toBeNull();
      expect(document.querySelectorAll(".studio-message-dialog")).toHaveLength(1);
      expect(document.querySelector(".studio-message-body")?.textContent).toContain("历史消息 121");

      // 关闭详情后再重新定位第 1 条，正常加载并打开
      fireEvent.keyDown(document.querySelector(".studio-message-dialog")!, { key: "Escape" });
      expect(document.querySelector(".studio-message-dialog")).toBeNull();
      fetchMock.mockImplementation((input, init) => {
        if (String(input).includes("/messages?afterSeq=0")) {
          return Promise.resolve(Response.json({ messages: all.slice(0, 71), latestSeq: 121 }));
        }
        return defaultFetch(input, init);
      });
      await act(async () => {
        await out.current!.workspace.locateMessage({
          messageId: first.id,
          messageSeq: first.seq,
        });
      });
      await settle();
      expect(document.querySelectorAll(".studio-message-dialog")).toHaveLength(1);
      expect(document.querySelector(".studio-message-body")?.textContent).toContain(first.content);
      expect(container.querySelector("textarea")?.value).toBe("保留未发草稿");
      expect(socket.sent.some((event) => event.type === "message.send")).toBe(false);
    } finally {
      canvas.mockRestore();
    }
  });

  const guestSessionId = "00000000-0000-4000-8000-000000000001";
  const guest: RoomSource = {
    ...LOCAL,
    self: {
      username: "Alice",
      isOwner: false,
      guest: {
        role: "guest",
        kind: "human",
        sessionId: guestSessionId,
        roomId: "general",
        username: "Alice",
        token: "guest",
        expiresAt: null,
        allowAgents: true,
        showTrace: true,
      },
    },
  };

  describe("3D 房间处理提问和权限申请", () => {
    beforeEach(() => {
      const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
      return () => {
        canvas.mockRestore();
      };
    });

    async function openRequest(kind: "单选" | "多选" | "放行" | "文字" | "运行中填空") {
      const { out, container, findByText } = mount(LOCAL);
      const bot = { ...person("general", "Helper"), type: "agent", status: "busy" };
      const first = message("general", 1, "@Helper 设计展览地图");
      const request = kind === "放行" || kind === "运行中填空";
      const options = kind === "放行" ? ["允许", "拒绝"] : ["入口", "休息区", "出口"];
      const question: ChatMessage = {
        ...message("general", 2, kind === "放行" ? "允许修改地图吗？" : "需要标注哪里？"),
        id: "00000000-0000-4000-8000-000000000002",
        kind: "question",
        parentMessageId: first.id,
        senderId: bot.id,
        senderName: bot.username,
        senderType: "agent",
        question:
          kind === "文字" || kind === "运行中填空"
            ? undefined
            : {
                multiple: kind === "多选",
                options: options.map((label, index) => ({ key: "ABC"[index]!, label })),
              },
        approval: request
          ? {
              requestId: "00000000-0000-4000-8000-000000000003",
              tool: "map",
              ask: kind === "运行中填空" ? "text" : undefined,
            }
          : undefined,
      };
      const socket = connect("general", [first]);
      act(() => {
        socket.receive({ type: "presence.changed", participant: bot });
        socket.receive({ type: "message.created", message: question });
        socket.receive({
          type: "invocation.updated",
          invocation: {
            id: "task",
            roomId: "general",
            messageId: first.id,
            agentId: bot.id,
            agentName: bot.username,
            requesterName: "Alice",
            requesterType: "human",
            attempts: 1,
            createdAt: first.createdAt,
            updatedAt: first.createdAt,
            status: request ? "running" : "waiting_human",
            ...(!request && { questionMessageId: question.id, questionSeq: question.seq }),
          },
        });
        out.current!.workspace.composer.setDraft("未发送的草稿");
      });
      const sent = () =>
        socket.sent.filter((e) => e.type === "message.send" || e.type === "question.answer");
      fireEvent.click(container.querySelector(".room-view-toggle")!);
      const bell = await findByText("1 个待处理");
      const scene = container.querySelector(".agent-room");
      expect(scene).toBeTruthy();
      fireEvent.click(bell);
      const pending = within(document.querySelector<HTMLElement>(".office-requests")!);
      fireEvent.click(
        pending.getByRole("button", {
          name: kind === "放行" ? "Helper · 待放行" : "Helper · 待回答",
        }),
      );
      await settle();
      const dialog = document.querySelector<HTMLElement>(".studio-message-dialog")!;
      expect(dialog.textContent).toContain(question.content);
      expect(document.activeElement).toBe(dialog);
      fireEvent.keyDown(dialog, { key: "Enter" });
      expect(sent()).toEqual([]);
      const editor = container.querySelector<HTMLTextAreaElement>(".composer textarea")!;
      const inRoom = () => {
        expect(container.querySelector(".agent-room")).toBe(scene);
        expect(container.querySelector(".message-list")!.hasAttribute("inert")).toBe(true);
        expect(editor.value).toBe("未发送的草稿");
      };
      inRoom();
      return { socket, question, dialog, sent, inRoom, editor };
    }

    it.each([
      ["单选", "出口", "C"],
      ["放行", "允许", "A"],
      ["放行", "拒绝", "B"],
    ] as const)("%s 点选「%s」只提交一次，关闭后保留场景和草稿", async (kind, label, key) => {
      const { dialog, question, sent, inRoom } = await openRequest(kind);
      if (kind === "放行") expect(within(dialog).queryByText("其它回答")).toBeNull();
      const choice = within(dialog).getByText(label).closest("button")!;
      fireEvent.click(choice);
      expect(choice.disabled).toBe(true);
      fireEvent.click(choice);
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(dialog.isConnected).toBe(false);
      inRoom();
      expect(sent()).toEqual([
        expect.objectContaining({
          type: "question.answer",
          questionMessageId: question.id,
          selected: [key],
        }),
      ]);
    });

    it("多选勾选时不提交，确认后按选项顺序交回原问题", async () => {
      const { dialog, question, sent, inRoom } = await openRequest("多选");
      const form = within(dialog);
      fireEvent.click(form.getByText("出口"));
      fireEvent.click(form.getByText("入口"));
      expect(sent()).toEqual([]);
      fireEvent.click(form.getByRole("button", { name: "提交回答" }));
      expect(sent()).toEqual([
        expect.objectContaining({
          type: "question.answer",
          questionMessageId: question.id,
          selected: ["A", "C"],
        }),
      ]);
      inRoom();
    });

    it.each(["text", "choice", "approve"] as const)(
      "访客只能处理自己带入的 Agent 申请（%s）",
      async (kind) => {
        const { container, out, findByText } = mount(guest);
        const socket = connect("general", []);
        const agent = { ...person("general", "Helper"), type: "agent", status: "busy" };
        const q: ChatMessage = {
          ...message("general", 2, "这份地图如何标注？"),
          id: "00000000-0000-4000-8000-000000000004",
          kind: "question",
          senderId: agent.id,
          senderName: agent.username,
          senderType: "agent",
          question:
            kind === "text"
              ? undefined
              : {
                  multiple: false,
                  options: [
                    { key: "A", label: "是" },
                    { key: "B", label: "否" },
                  ],
                },
          approval: {
            requestId: "request",
            tool: "test",
            ask: kind === "approve" ? undefined : kind,
          },
        };
        function sponsor(sponsorName: string) {
          act(() =>
            socket.receive({
              type: "presence.changed",
              participant: {
                ...agent,
                access: {
                  kind: "guest",
                  sessionId: "00000000-0000-4000-8000-000000000002",
                  expiresAt: null,
                  sponsorName,
                },
              },
            }),
          );
        }
        sponsor("Bob");
        act(() => socket.receive({ type: "message.created", message: q }));
        fireEvent.click(container.querySelector(".room-view-toggle")!);
        await findByText("工作中", { selector: ".office-state" });
        act(() => out.current!.workspace.jump.jumpToMessage(q.id));
        const dialog = document.querySelector<HTMLElement>(".studio-message-dialog")!;
        expect(dialog.textContent).toContain(q.content);
        const active = () =>
          dialog.querySelectorAll("button.question-option:enabled, button.question-answer").length;
        expect(active()).toBe(0);
        expect(out.current!.workspace.actionableApprovals.has(q.id)).toBe(false);
        sponsor("alice");
        expect(out.current!.workspace.actionableApprovals.has(q.id)).toBe(true);
        expect(active()).toBe(kind === "text" ? 1 : 2);
        sponsor("Bob");
        expect(active()).toBe(0);
        expect(out.current!.workspace.actionableApprovals.has(q.id)).toBe(false);
      },
    );

    it("提交途中服务端拒绝迟到的回答，留在工作室找回文字，不会转作普通消息", async () => {
      const { socket, question, dialog, sent, editor } = await openRequest("运行中填空");
      fireEvent.click(within(dialog).getByRole("button", { name: "回答 Helper 的提问" }));
      fireEvent.input(editor, { target: { value: "迟到的文字" } });
      const send = document.querySelector<HTMLButtonElement>(".composer-send")!;
      fireEvent.click(send);
      expect(sent()).toHaveLength(1);
      act(() => {
        socket.receive({
          type: "approval.updated",
          messageId: question.id,
          roomId: question.roomId,
          state: "expired",
        });
        socket.receive({
          type: "error",
          code: "QUESTION_CLOSED",
          message: "提问已结束",
          clientMessageId: sent()[0]!.clientMessageId,
        });
      });
      const notice = document.querySelector<HTMLElement>(".composer-answering")!;
      expect(notice.textContent).toContain("提问已结束");
      fireEvent.click(within(notice).getByRole("button", { name: "放回输入框" }));
      expect(editor.value).toBe("迟到的文字");
      expect(send.disabled).toBe(true);
      expect(document.querySelector(".agent-room")).toBeTruthy();
      expect(sent()).toHaveLength(1);
    });

    it.each(["answered", "cancelled", "withdrawn"] as const)(
      "输入文字后问题失效（%s），不再提交或改发公开消息，保留草稿",
      async (state) => {
        const { dialog, question, sent, editor, socket } = await openRequest(
          state === "withdrawn" ? "文字" : "运行中填空",
        );
        fireEvent.click(within(dialog).getByRole("button", { name: "回答 Helper 的提问" }));
        fireEvent.input(editor, { target: { value: "保留这段文字" } });
        const send = document.querySelector<HTMLButtonElement>(".composer-send")!;
        expect(send.disabled).toBe(false);
        act(() =>
          socket.receive(
            state === "withdrawn"
              ? {
                  type: "message.updated",
                  message: { ...question, withdrawn: { reason: "已改期", at: question.createdAt } },
                }
              : {
                  type: "approval.updated",
                  roomId: question.roomId,
                  messageId: question.id,
                  state: state === "answered" ? "allowed" : "expired",
                },
          ),
        );
        expect(send.disabled).toBe(true);
        expect(document.querySelector(".composer-answering")?.textContent).toContain("未发送");
        fireEvent.click(send);
        fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
        fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
        expect(editor.value).toBe("保留这段文字");
        expect(sent()).toEqual([]);
        fireEvent.click(within(document.body).getByRole("button", { name: "转为普通草稿" }));
        expect(document.activeElement).toBe(editor);
        expect(send.disabled).toBe(false);
        expect(editor.value).toBe("保留这段文字");
        expect(sent()).toEqual([]);
        fireEvent.click(send);
        expect(sent()).toHaveLength(1);
        expect(sent()[0]).not.toHaveProperty("replyToMessageId");
      },
    );

    it.each(["文字", "运行中填空"] as const)(
      "%s 问题交给当前编辑器，主动发送才回复原问题",
      async (kind) => {
        const { dialog, question, sent, inRoom, editor } = await openRequest(kind);
        fireEvent.click(within(dialog).getByRole("button", { name: "回答 Helper 的提问" }));
        expect(dialog.isConnected).toBe(false);
        inRoom();
        expect(sent()).toEqual([]);
        fireEvent.input(editor, { target: { value: "加上无障碍路线" } });
        fireEvent.click(document.querySelector(".composer-send")!);
        expect(sent()).toEqual([
          expect.objectContaining({
            type: "message.send",
            replyToMessageId: question.id,
            content: "加上无障碍路线",
          }),
        ]);
        expect(document.querySelector(".agent-room")).toBeTruthy();
      },
    );

    it.each(["单选", "放行"] as const)(
      "%s 弹窗打开时提问被收回或申请过期，旧选项立即失效",
      async (kind) => {
        const { socket, question, dialog, inRoom, sent } = await openRequest(kind);
        const choice = dialog.querySelector<HTMLButtonElement>(".question-option")!;
        act(() => {
          choice.focus();
          socket.receive(
            kind === "放行"
              ? {
                  type: "approval.updated",
                  roomId: question.roomId,
                  messageId: question.id,
                  state: "expired",
                }
              : {
                  type: "message.updated",
                  message: { ...question, withdrawn: { reason: "改期", at: question.createdAt } },
                },
          );
        });
        expect(choice.disabled).toBe(true);
        expect(document.activeElement).toBe(dialog);
        fireEvent.click(choice);
        fireEvent.keyDown(dialog, { key: "Escape" });
        expect(sent()).toEqual([]);
        inRoom();
      },
    );
  });

  it("3D 房间只收起空输入栏，展开或起草时恢复工具栏，切回对话保留编辑器和未发草稿", async () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const { out, container, findByText } = mount(LOCAL);
      connect("general", []);
      const toggle = container.querySelector<HTMLButtonElement>(".room-view-toggle")!;
      const bar = container.querySelector<HTMLElement>(".composer")!;
      const editor = bar.querySelector("textarea")!;
      expect(bar.dataset.studio).toBeUndefined();
      act(() => toggle.click());
      await findByText("房间里还没有 Agent");
      expect(bar.dataset.studio).toBe("compact");
      act(() => out.current!.workspace.composer.setComposerExpanded(true));
      expect(bar.dataset.studio).toBe("editing");
      act(() => out.current!.workspace.composer.setComposerExpanded(false));
      expect(bar.dataset.studio).toBe("compact");
      act(() => out.current!.workspace.composer.setDraft("**保留这份草稿**"));
      expect(bar.dataset.studio).toBe("editing");
      act(() => toggle.click());
      expect(bar.dataset.studio).toBeUndefined();
      expect(container.querySelector(".composer textarea")).toBe(editor);
      expect(editor.value).toBe("**保留这份草稿**");
      act(() => toggle.click());
      expect(bar.dataset.studio).toBe("editing");
      expect(editor.value).toBe("**保留这份草稿**");
    } finally {
      canvas.mockRestore();
    }
  });

  it("3D 工位获焦时暂收长稿，返回编辑时恢复原稿，退出后停止同步悬浮高度", async () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const listeners = new Set<() => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private notify: ResizeObserverCallback) {}
        private resize = () => this.notify([], this);
        observe(target: Element) {
          if (target.matches(".composer")) listeners.add(this.resize);
        }
        unobserve() {
          listeners.delete(this.resize);
        }
        disconnect() {
          listeners.delete(this.resize);
        }
      },
    );
    try {
      const { out, container, findByText } = mount(LOCAL);
      const socket = connect("general", []);
      const bar = container.querySelector<HTMLElement>(".composer")!;
      const height = () => bar.parentElement!.style.getPropertyValue("--studio-composer-height");
      const draft = "保留这份长稿\n".repeat(28);
      const bot = { ...person("general", "Helper"), type: "agent", status: "busy" };
      act(() => {
        socket.receive({ type: "presence.changed", participant: bot });
        out.current!.workspace.composer.setDraft(draft);
        out.current!.workspace.setRoomViewOpen(true);
      });
      await findByText("工作中", { selector: ".office-state" });
      Object.defineProperty(bar, "offsetHeight", { value: 368 });
      act(() => listeners.forEach((resize) => resize()));
      expect(height()).toBe("368px");
      const seat = container.querySelector<HTMLButtonElement>(".office-screen")!;
      const editor = bar.querySelector("textarea")!;
      act(() => seat.focus());
      expect(bar.hasAttribute("data-floor-focus")).toBe(true);
      act(() => editor.focus());
      expect(bar.hasAttribute("data-floor-focus")).toBe(false);
      expect(editor.value).toBe(draft);
      // 停靠时只有键盘选中的工位真被长稿盖住才收。鼠标点哪都保持原样，免得按下到松开之间按钮挪走。
      const room = container.querySelector<HTMLElement>(".agent-room")!;
      room.dataset.dock = "open";
      const dock = document.createElement("div");
      dock.className = "office-dock";
      dock.innerHTML = '<aside class="studio-chat"><button>收起</button></aside>';
      room.append(dock);
      const collapsed = () => bar.hasAttribute("data-floor-focus");
      let top = 500;
      dock.firstElementChild!.getBoundingClientRect = () => new DOMRect(14, top, 460, 700 - top);
      seat.getBoundingClientRect = () => new DOMRect(300, 350, 120, 120);
      const keyboard = vi.spyOn(seat, "matches").mockReturnValue(true);
      act(() => seat.focus());
      expect(collapsed()).toBe(false);
      act(() => editor.focus());
      top = 300;
      act(() => seat.focus());
      expect(collapsed()).toBe(true);
      act(() => dock.querySelector("button")!.focus());
      expect(collapsed()).toBe(true);
      act(() => editor.focus());
      expect(collapsed()).toBe(false);
      act(() => dock.querySelector("button")!.focus());
      expect(collapsed()).toBe(false);
      keyboard.mockReturnValue(false);
      act(() => seat.focus());
      expect(collapsed()).toBe(false);
      keyboard.mockRestore();
      dock.remove();
      delete room.dataset.dock;
      act(() => out.current!.workspace.setRoomViewOpen(false));
      expect(bar.hasAttribute("data-floor-focus")).toBe(false);
      expect(listeners.size).toBe(0);
      expect(height()).toBe("");
      expect(socket.sent.some((event) => event.type === "message.send")).toBe(false);
    } finally {
      canvas.mockRestore();
    }
  });

  it("3D 房间一次插入提及词，按 Esc 收起候选并保留文本，即使此时选区才更新", async () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const { container, findByText } = mount(LOCAL);
      const socket = connect("general", []);
      act(() => container.querySelector<HTMLButtonElement>(".room-view-toggle")!.click());
      await findByText("房间里还没有 Agent");
      act(() =>
        socket.receive({ type: "presence.changed", participant: person("general", "Ben") }),
      );
      const editor = container.querySelector<HTMLTextAreaElement>(".composer textarea")!;
      editor.focus();
      fireEvent.input(editor, { target: { value: "@Be" } });
      expect(container.querySelector(".mention-menu")).not.toBeNull();
      fireEvent.keyDown(editor, { key: "Escape" });
      expect(container.querySelector(".mention-menu")).toBeNull();
      expect(editor.value).toBe("@Be");
      expect(document.activeElement).toBe(editor);
    } finally {
      canvas.mockRestore();
    }
  });

  it.each(["工位", "消息详情"])("访客查看%s时被收回过程权限，立即隐藏过程", async (panel) => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const { container, findByText, out } = mount(guest);
      const first = message("general", 1, "执行任务");
      const socket = connect("general", [first]);
      const bot = { ...person("general", "Helper"), type: "agent", status: "busy" };
      const invocation = {
        id: "task",
        agentId: bot.id,
        agentName: bot.username,
        roomId: "general",
        messageId: first.id,
        status: "running",
        requesterName: "Alice",
        requesterType: "human",
        attempts: 1,
        createdAt: first.createdAt,
        updatedAt: first.createdAt,
      };
      act(() => {
        socket.receive({ type: "presence.changed", participant: bot });
        socket.receive({ type: "invocation.updated", invocation });
        socket.receive({
          type: "invocation.trace",
          invocationId: invocation.id,
          roomId: "general",
          steps: [{ id: "step", kind: "text", text: "运行中的步骤", startedAt: first.createdAt }],
        });
      });
      act(() => container.querySelector<HTMLButtonElement>(".room-view-toggle")!.click());
      await findByText("工作中", { selector: ".office-state" });
      const reply: ChatMessage = {
        ...message("general", 2, "任务已完成"),
        senderId: bot.id,
        senderName: bot.username,
        senderType: "agent",
      };
      const openReply = () => {
        act(() => out.current!.workspace.jump.jumpToMessage(reply.id));
        return document.querySelector<HTMLElement>(".studio-message-dialog")!;
      };
      if (panel === "消息详情") {
        act(() => {
          socket.receive({ type: "message.created", message: reply });
          socket.receive({
            type: "invocation.updated",
            invocation: { ...invocation, status: "completed", replyMessageId: reply.id },
          });
        });
        const detail = openReply();
        fireEvent.click(detail.querySelector(".trace-recap-toggle")!);
      } else {
        act(() => container.querySelector<HTMLButtonElement>(".office-screen")!.click());
      }
      const dialog = within(document.querySelector<HTMLElement>(".app-dialog")!);
      expect(dialog.getByText("运行中的步骤")).toBeTruthy();
      act(() =>
        socket.receive({
          type: "presence.changed",
          participant: {
            ...person("general"),
            access: { kind: "guest", sessionId: guestSessionId, expiresAt: null, showTrace: false },
          },
        }),
      );
      expect(dialog.queryByText("运行中的步骤")).toBeNull();
      expect(spies.setContextMenu).toHaveBeenCalledWith(undefined);
      if (panel === "工位") {
        expect(dialog.getByText("（暂无输出）")).toBeTruthy();
      } else {
        expect(dialog.getByText(reply.content)).toBeTruthy();
        expect(document.querySelector(".studio-message-dialog .trace-recap")).toBeNull();
        fireEvent.keyDown(document.querySelector(".studio-message-dialog")!, { key: "Escape" });
        expect(document.querySelector(".studio-message-dialog")).toBeNull();
        const reopened = openReply();
        expect(reopened.textContent).toContain(reply.content);
        expect(reopened.querySelector(".trace-recap")).toBeNull();
      }
    } finally {
      canvas.mockRestore();
    }
  });

  it("访客被收回提及 Agent 权限时，同步关闭已打开的消息菜单", async () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const { container, findByText, out } = mount(guest);
      const bot = { ...person("general", "Helper"), type: "agent", status: "online" };
      const reply: ChatMessage = {
        ...message("general", 1, "汇报完成"),
        senderId: bot.id,
        senderName: bot.username,
        senderType: "agent",
      };
      const socket = connect("general", [reply]);
      act(() => socket.receive({ type: "presence.changed", participant: bot }));
      act(() => container.querySelector<HTMLButtonElement>(".room-view-toggle")!.click());
      await findByText("当前没有 Agent 在工作");
      act(() => out.current!.workspace.jump.jumpToMessage(reply.id));
      const detail = document.querySelector<HTMLElement>(".studio-message-dialog")!;
      fireEvent.click(within(detail).getByRole("button", { name: "更多操作" }));
      expect(spies.setContextMenu).toHaveBeenCalled();
      spies.setContextMenu.mockClear();
      act(() =>
        socket.receive({
          type: "presence.changed",
          participant: {
            ...person("general"),
            access: {
              kind: "guest",
              sessionId: guestSessionId,
              expiresAt: null,
              allowAgents: false,
              showTrace: true,
            },
          },
        }),
      );
      expect(spies.setContextMenu).toHaveBeenCalledWith(undefined);
    } finally {
      canvas.mockRestore();
    }
  });

  it.each([
    ["本机", LOCAL, LOCAL_BASE, "local-token", "ws://hive.test/ws"],
    ["别人的", REMOTE, REMOTE_BASE, "remote-token", "ws://hive.test/remote/abc123def456/ws"],
  ])(
    "%s来源：接口、连接、发消息都走这个来源的地址和令牌",
    async (_label, source, base, token, wsUrl) => {
      const { out } = mount(source);
      const socket = FakeSocket.instances[0]!;
      expect(socket.url).toBe(wsUrl);
      act(() => {
        socket.open();
        socket.receive(snapshot("general", [message("general", 5, "来自这个来源")]));
      });
      expect(socket.sent[0]).toMatchObject({
        type: "participant.join",
        roomId: "general",
        token,
      });
      expect(await timeline().findByText("来自这个来源")).toBeTruthy();

      // 按需取的：白板历史、定位消息、记待办
      const workspace = out.current!.workspace;
      await act(async () => {
        await workspace.loadWhiteboardHistory().catch(() => undefined);
        // 比已载入的更早的消息：去这个来源补取
        await workspace.locateMessage({ messageSeq: 2 });
        await workspace.todosApi
          .add({ title: "看一下", notes: "", assigneeId: null, sourceMessageId: null })
          .catch(() => undefined);
      });
      // 输入框发出的消息走这个来源的连接
      act(() => out.current!.workspace.composer.setDraft("你好"));
      act(() => out.current!.workspace.composer.sendMessage());
      expect(socket.sent.at(-1)).toMatchObject({ type: "message.send", content: "你好" });
      await settle();
      const urls = () => fetchMock.mock.calls.map(([input]) => String(input));
      // 产物数（等一批消息到齐再查，有 300ms 的合并）
      await vi.waitFor(() =>
        expect(urls()).toContain(`${base}/api/rooms/general/attachments?type=all&limit=1`),
      );
      expect(urls()).toEqual(
        expect.arrayContaining([
          `${base}/api/rooms/general/plugins`,
          `${base}/api/rooms/general/whiteboard?view=all`,
          `${base}/api/rooms/general/messages?afterSeq=1&limit=100`,
          `${base}/api/rooms/general/todos`,
        ]),
      );
      for (const [input, init] of fetchMock.mock.calls as Array<
        [RequestInfo | URL, RequestInit?]
      >) {
        const url = String(input);
        expect(url.startsWith(`${base}/api/`), url).toBe(true);
        if (source.id === REMOTE_ID) expect(url.startsWith(`${REMOTE_BASE}/`), url).toBe(true);
        else expect(url.includes("/remote/"), url).toBe(false);
        expect(authorizationOf(init), url).toBe(`Bearer ${token}`);
      }
    },
  );

  it("本机和别人的房间来回切：各自的缓存都在，切回来不等快照马上显示", () => {
    const view = mount(LOCAL);
    const contents = () => view.out.current!.room.messages.map((item) => item.content);
    connect("general", [message("general", 1, "本机的 general")]);
    expect(contents()).toEqual(["本机的 general"]);

    // 去别人那边的 general：没来过，等它的快照；本机的不能露出来
    view.enter(REMOTE, "general");
    expect(view.out.current!.room.messagesLoaded).toBe(false);
    expect(contents()).toEqual([]);
    expect(FakeSocket.instances.at(-1)!.url).toBe("ws://hive.test/remote/abc123def456/ws");
    connect("general", [message("general", 1, "别人的 general")]);
    expect(contents()).toEqual(["别人的 general"]);

    // 切回本机：缓存还在，新连接的快照到之前就显示
    view.enter(LOCAL, "general");
    expect(view.out.current!.room.messagesLoaded).toBe(true);
    expect(contents()).toEqual(["本机的 general"]);
    expect(timeline().getByText("本机的 general")).toBeTruthy();
    expect(timeline().queryByText("别人的 general")).toBeNull();
    connect("general", [message("general", 1, "本机的 general")]);

    // 再去别人那边：它的缓存也还在
    view.enter(REMOTE, "general");
    expect(view.out.current!.room.messagesLoaded).toBe(true);
    expect(contents()).toEqual(["别人的 general"]);
  });

  /** 打开一个有 1000 条消息的房间，只带最近 100 条，旧的按请求给 */
  function openLongRoom(view: ReturnType<typeof mount>) {
    const history = Array.from({ length: 1000 }, (_, index) =>
      message("general", index + 1, `第 ${index + 1} 条`),
    );
    /** 服务器上现在的消息；wait 是响应要等的，failing 是取不到 */
    const server = {
      rows: history,
      wait: undefined as Promise<void> | undefined,
      failing: false,
    };
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://hive.test");
      if (!url.pathname.endsWith("/general/messages"))
        return Response.json({ error: "not found" }, { status: 404 });
      await server.wait;
      if (server.failing) return Response.json({}, { status: 503 });
      const limit = Number(url.searchParams.get("limit"));
      const before = url.searchParams.get("beforeSeq");
      // 除了 general 的主对话，别的会话都是空的
      const all = (url.searchParams.get("sessionId") ?? "main") === "main" ? server.rows : [];
      const rows = before
        ? all.filter((item) => item.seq < Number(before)).slice(-limit)
        : all.filter((item) => item.seq > Number(url.searchParams.get("afterSeq"))).slice(0, limit);
      const [first, last] = [server.rows[0]!.seq, server.rows.at(-1)!.seq];
      return Response.json({ messages: rows, latestSeq: last, firstSeq: first });
    });
    const recent = { ...snapshot("general", history.slice(-100)), firstSeq: 1 };
    const socket = FakeSocket.instances.at(-1)!;
    act(() => {
      socket.open();
      socket.receive(recent);
    });
    const shown = () =>
      view.out.current!.workspace.messageWindow.timeline.map((entry) => entry.message.seq);
    const locate = (seq: number) =>
      act(async () =>
        view.out.current!.workspace.locateMessage({
          messageId: history[seq - 1]!.id,
          messageSeq: seq,
        }),
      );
    return { history, server, recent, socket, shown, locate };
  }

  it("跳到很久以前后切去别的房间再回来，还停在那一段；回到最新只挂最近几十条", async () => {
    const view = mount(LOCAL);
    const { recent, socket, shown, locate } = openLongRoom(view);
    const usual = shown();
    expect(usual.at(-1)).toBe(1000);
    await locate(300);
    await vi.waitFor(() => expect(timeline().getByText("第 300 条")).toBeTruthy());
    const reading = shown();
    expect(reading).toHaveLength(70);
    expect(view.out.current!.room.messages).toHaveLength(250);
    expect(reading).toContain(300);

    view.enter(LOCAL, "design");
    act(() => socket.receive(snapshot("design", [message("design", 1, "别的房间")])));
    expect(timeline().queryByText("第 300 条")).toBeNull();
    expect(timeline().getByText("别的房间")).toBeTruthy();

    view.enter(LOCAL, "general");
    expect(shown()).toEqual(reading);
    await act(async () => socket.receive(recent));
    expect(shown()).toEqual(reading);
    expect(timeline().getByText("第 300 条")).toBeTruthy();
    // 重连后只留正在看的附近和最近的，没有把断档一路补满
    expect(view.out.current!.room.messages).toHaveLength(239);

    act(() => view.out.current!.workspace.scroll.jumpToLatest());
    expect(shown()).toEqual(usual);
  });

  it("断线期间撤回、清理掉的：重连后先核对，核对完才能导出，导出的不带原文", async () => {
    const view = mount(LOCAL);
    const { history, locate, server, socket } = openLongRoom(view);
    const { getByRole, queryByText } = view;
    const share = () => view.out.current!.workspace.share;
    act(() => share().setShareMode(true));
    for (const seq of [300, 600]) {
      await locate(seq);
      act(() => share().toggleMessageSelected(history[seq - 1]!.id));
    }
    act(() => share().toggleMessageSelected(history[600]!.id));
    const download = () => getByRole("button", { name: "下载 .md" }) as HTMLButtonElement;
    expect(download().disabled).toBe(false);

    // 一断线就不知道有没有撤回，连上、收到快照之前都不能导出；退出照常能点
    const locked = "连上并核对后才能导出";
    act(() => socket.close());
    expect(download().disabled).toBe(true);
    expect(queryByText(locked)).toBeTruthy();
    expect((getByRole("button", { name: "退出" }) as HTMLButtonElement).disabled).toBe(false);
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
    const next = FakeSocket.instances[1]!;
    act(() => next.open());
    expect(download().disabled).toBe(true);

    const recalled = { ...history[599]!, content: "", deletedAt: "2026-12-30T00:00:00Z" };
    server.rows = server.rows
      .filter((item) => item.seq > 350)
      .map((item) => (item.seq === 600 ? recalled : item));
    let answer = () => {};
    server.wait = new Promise<void>((resolve) => (answer = resolve));
    act(() => next.receive({ ...snapshot("general", server.rows.slice(-100)), firstSeq: 351 }));
    expect(share().selectedMessages.map((item) => item.seq)).toEqual([600, 601]);
    expect(download().disabled).toBe(true);
    expect(queryByText(locked)).toBeNull();
    expect(queryByText("正在核对，核对完才能导出")).toBeTruthy();
    answer();
    await vi.waitFor(() => expect(download().disabled).toBe(false));
    expect(queryByText("正在核对，核对完才能导出")).toBeNull();
    expect(share().selectedMessages.map((item) => item.content)).toEqual(["第 601 条"]);
  });

  it("切去别的房间再回来，收到快照之前不能导出缓存里的旧内容", async () => {
    const view = mount(LOCAL);
    const { history, recent, socket } = openLongRoom(view);
    const share = () => view.out.current!.workspace.share;
    act(() => {
      share().setShareMode(true);
      share().toggleMessageSelected(history[989]!.id);
    });
    const download = () => view.getByRole("button", { name: "下载 .md" }) as HTMLButtonElement;
    expect(download().disabled).toBe(false);
    view.enter(LOCAL, "design");
    act(() => socket.receive(snapshot("design", [message("design", 1, "别的房间")])));
    view.enter(LOCAL, "general");
    expect(share().selectedMessages).toHaveLength(1);
    expect(download().disabled).toBe(true);
    await act(async () => socket.receive(recent));
    await vi.waitFor(() => expect(download().disabled).toBe(false));
  });

  it("草稿要回答的是很久以前的提问，切去别的会话时断线重连：切回来还能接着发", async () => {
    const view = mount(LOCAL, "general", true);
    const { history, recent, socket, locate } = openLongRoom(view);
    const workspace = () => view.out.current!.workspace;
    const question: ChatMessage = {
      ...history[302]!,
      kind: "question",
      approval: { requestId: "request", tool: "map", ask: "text" },
    };
    history[302] = question;
    const reconnect = () =>
      act(async () => socket.receive({ ...recent, approvals: [question.id] }));
    await reconnect();
    await locate(300);
    act(() => workspace().composer.answerQuestion(question));
    act(() => workspace().composer.setDraft("补充说明"));
    // 换到别处看，提问不在眼前那一段了
    await locate(700);
    act(() => workspace().switchSession("a"));
    expect(workspace().composer.draft).toBe("");
    await reconnect();
    act(() => workspace().switchSession());
    expect(workspace().composer.draft).toBe("补充说明");
    expect(workspace().composer.answering?.id).toBe(question.id);
    expect(workspace().composer.canSend).toBe(true);
  });

  it("往上翻着时切去别的会话，期间清理了、漏了消息：切回来还停在原来那一段", async () => {
    const view = mount(LOCAL, "general", true);
    const { history, server, socket, shown, locate } = openLongRoom(view);
    const workspace = () => view.out.current!.workspace;
    await locate(300);
    const reading = shown();
    act(() => {
      workspace().scroll.nearBottomRef.current = false;
    });
    act(() => workspace().switchSession("a"));
    expect(shown()).toEqual([]);
    // 清到这一段首行的后面
    const cutoff = reading[8]!;
    const notice = { ...message("general", cutoff, "已删除旧消息"), id: "notice" };
    act(() =>
      socket.receive({
        type: "messages.pruned",
        roomId: "general",
        seqs: history.slice(0, cutoff).map((item) => item.seq),
        notice: { ...notice, kind: "notice" },
        firstSeq: cutoff,
      }),
    );
    act(() => workspace().switchSession());
    expect(shown().slice(0, 62)).toEqual(reading.slice(8));
    expect(shown()).toContain(300);

    // 在最近的消息里往上翻着也一样：后面多出断档，看到的还是原来那几条
    act(() => workspace().scroll.jumpToLatest());
    const latest = shown();
    act(() => {
      workspace().scroll.nearBottomRef.current = false;
    });
    act(() => workspace().switchSession("a"));
    server.rows = Array.from({ length: 1170 }, (_, index) =>
      message("general", index + 1, `第 ${index + 1} 条`),
    );
    server.failing = true;
    act(() => socket.receive({ ...snapshot("general", server.rows.slice(-100)), firstSeq: 1 }));
    act(() => workspace().switchSession());
    expect(shown()).toEqual(latest);
    expect(workspace().messageWindow.detachedAt).toBe(1000);
  });

  it("正在看旧消息时，屏幕外的首行被清理：还停在这一段", async () => {
    const view = mount(LOCAL);
    const { socket, shown, locate } = openLongRoom(view);
    await locate(300);
    const reading = shown();
    const cutoff = reading[8]!;
    const prune = (through: number, id: string) =>
      act(() =>
        socket.receive({
          type: "messages.pruned",
          roomId: "general",
          seqs: Array.from({ length: through }, (_, index) => index + 1),
          notice: { ...message("general", through, "已删除旧消息"), id, kind: "notice" },
          firstSeq: through,
        }),
      );
    prune(cutoff, "notice");
    expect(shown().slice(0, 62)).toEqual(reading.slice(8));
    // 正好删到首行、首行就是那行提示，再删一次也一样
    prune(cutoff + 3, "next");
    expect(shown()[0]).toBe(cutoff + 3);
    expect(shown()).toContain(300);
  });

  it("往上翻着时重连，中间漏了几十条：停在原处，补上后接着往下看，没补上就留着断档", async () => {
    const view = mount(LOCAL);
    const { shown, server, socket } = openLongRoom(view);
    const workspace = () => view.out.current!.workspace;
    const reading = shown();
    act(() => {
      workspace().scroll.nearBottomRef.current = false;
    });
    server.rows = Array.from({ length: 1170 }, (_, index) =>
      message("general", index + 1, `第 ${index + 1} 条`),
    );
    server.failing = true;
    act(() => socket.receive({ ...snapshot("general", server.rows.slice(-100)), firstSeq: 1 }));
    await settle();
    expect(shown()).toEqual(reading);
    expect(workspace().messageWindow.detachedAt).toBe(1000);
    server.failing = false;
    await act(async () => workspace().earlierMessages.newer!.load());
    expect(workspace().messageWindow.detachedAt).toBe(undefined);
    expect(shown().slice(0, 26)).toEqual([...reading, 1001]);
  });

  it("分享时在两段旧消息之间来回跳：选中的都留着，取过的不再取", async () => {
    const view = mount(LOCAL);
    const { history, shown, locate } = openLongRoom(view);
    const share = () => view.out.current!.workspace.share;
    const selected = () => share().selectedMessages.map((item) => item.seq);
    act(() => share().setShareMode(true));
    await locate(300);
    expect(shown()).toContain(300);
    act(() => share().toggleMessageSelected(history[299]!.id));
    await locate(600);
    expect(shown()).toContain(600);
    expect(shown()).not.toContain(300);
    act(() => share().toggleMessageSelected(history[599]!.id));
    expect(selected()).toEqual([300, 600]);
    const requested = () =>
      fetchMock.mock.calls
        .map(([input]) => String(input))
        .filter((url) => url.includes("/general/messages"));
    const before = requested();
    expect(before.length).toBeGreaterThan(0);
    await locate(300);
    expect(shown()).toContain(300);
    expect(selected()).toEqual([300, 600]);
    // 之前取回的那段还在，跳回去不用重新取
    expect(requested()).toEqual(before);
  });

  it("只换 props、没先 enterRoom 也一样：换来源时按来源取缓存", () => {
    const view = mount(LOCAL);
    const contents = () => view.out.current!.room.messages.map((item) => item.content);
    connect("general", [message("general", 1, "本机的 general")]);
    view.rerenderWith(REMOTE, "general");
    expect(contents()).toEqual([]);
    connect("general", [message("general", 1, "别人的 general")]);
    view.rerenderWith(LOCAL, "general");
    expect(view.out.current!.room.messagesLoaded).toBe(true);
    expect(contents()).toEqual(["本机的 general"]);
  });

  it("同一个来源里换房间：同一条连接切过去，切回来马上显示", () => {
    const view = mount(REMOTE);
    const contents = () => view.out.current!.room.messages.map((item) => item.content);
    const socket = connect("general", [message("general", 1, "general 的")]);
    view.enter(REMOTE, "design");
    expect(FakeSocket.instances).toHaveLength(1);
    expect(socket.sent.at(-1)).toEqual({ type: "room.switch", roomId: "design" });
    act(() => socket.receive(snapshot("design", [message("design", 1, "design 的")])));
    expect(contents()).toEqual(["design 的"]);
    view.enter(REMOTE, "general");
    expect(view.out.current!.room.messagesLoaded).toBe(true);
    expect(contents()).toEqual(["general 的"]);
  });

  it("某个来源换了令牌：只丢它名下的缓存，别的来源的留着", () => {
    const view = mount(LOCAL);
    const contents = () => view.out.current!.room.messages.map((item) => item.content);
    connect("general", [message("general", 1, "本机的 general")]);
    view.enter(REMOTE, "general");
    connect("general", [message("general", 1, "别人的 general")]);

    // 本机换了身份（重新登录）：本机的缓存作废，等新身份的快照
    view.enter(makeLocalSource("local-token-2"), "general");
    expect(view.out.current!.room.messagesLoaded).toBe(false);
    expect(contents()).toEqual([]);
    const socket = FakeSocket.instances.at(-1)!;
    act(() => socket.open());
    expect(socket.sent[0]).toMatchObject({ type: "participant.join", token: "local-token-2" });
    act(() => socket.receive(snapshot("general", [message("general", 2, "新身份的 general")])));

    // 别人那边的没受影响
    view.enter(REMOTE, "general");
    expect(view.out.current!.room.messagesLoaded).toBe(true);
    expect(contents()).toEqual(["别人的 general"]);
  });

  it("别人的房间那条连接只管这个房间：全局事件不碰、不刷房间列表", () => {
    const view = mount(REMOTE);
    const contents = () => view.out.current!.room.messages.map((item) => item.content);
    const socket = connect("general", [message("general", 1, "别人的 general")]);
    expect(spies.refreshRooms).not.toHaveBeenCalled();
    expect(globalEvents.onSnapshot).not.toHaveBeenCalled();
    act(() => {
      socket.receive({ type: "rooms.changed" });
      socket.receive({
        type: "room.activity",
        roomId: "design",
        latestSeq: 9,
        at: "2026-12-15T00:00:00Z",
      });
      socket.receive({ type: "read-state.changed", rooms: { general: 1 } });
      socket.receive({
        type: "mention",
        roomId: "design",
        messageId: "m-9",
        seq: 9,
        senderName: "Bob",
        content: "@Alice 看一下",
      });
      socket.receive({ type: "room.deleted", roomId: "design", fallbackRoomId: "general" });
      socket.receive({ type: "message.created", message: message("general", 2, "新的一条") });
    });
    expect(spies.refreshRooms).not.toHaveBeenCalled();
    expect(spies.removeRoom).not.toHaveBeenCalled();
    expect(spies.upsertRoom).not.toHaveBeenCalled();
    expect(spies.switchRoom).not.toHaveBeenCalled();
    for (const callback of Object.values(globalEvents)) expect(callback).not.toHaveBeenCalled();
    // 当前房间的照常合并
    expect(contents()).toEqual(["别人的 general", "新的一条"]);
  });

  it("本机那条连接照旧管全局事件", () => {
    mount(LOCAL);
    const socket = connect("general", [message("general", 1, "本机的 general")]);
    expect(spies.refreshRooms).toHaveBeenCalled();
    expect(globalEvents.onSnapshot).toHaveBeenCalled();
    act(() =>
      socket.receive({ type: "room.deleted", roomId: "design", fallbackRoomId: "general" }),
    );
    expect(spies.removeRoom).toHaveBeenCalled();
    expect(globalEvents.onRoomDeleted).toHaveBeenCalledWith("design");
  });
});
