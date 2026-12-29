// @vitest-environment jsdom

import { useRef, useState } from "react";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, MetaResponse, Participant } from "@superhive/protocol";
import type { LocalAgentsState } from "./local-agents";
import {
  LOCAL_SOURCE_ID,
  RoomWorkspace,
  useRoomWorkspace,
  type RoomSource,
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
  refreshRooms: vi.fn(async () => undefined),
  switchRoom: vi.fn(),
  upsertRoom: vi.fn(),
  setRooms: vi.fn(),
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
}: {
  source: RoomSource;
  roomId: string;
  out: { current: Harness | undefined };
}) {
  // 本机的连接管全局事件；别人的房间另开的只管这个房间
  const scope: RoomConnectionScope = source.id === LOCAL_SOURCE_ID ? "all" : "room";
  const [error, setError] = useState<string>();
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
    autoSaveDraft: false,
    composerSendShortcut: "modifier-enter",
    richComposer: false,
    markMessageSent: noOp,
    setError,
    setGotoNotice: noOp,
    closeMobilePanel: noOp,
    setMobilePanel: noOp,
    setMembersCollapsed: noOp,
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
    setRooms: spies.setRooms,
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
      setContextMenu={noOp}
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

describe("RoomWorkspace", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    FakeSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    // jsdom 没有 scrollTo：切回缓存的房间时要恢复滚动位置
    Element.prototype.scrollTo = noOp;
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
    delete (Element.prototype as Partial<Element>).scrollTo;
  });

  function mount(source: RoomSource, roomId = "general") {
    const out: { current: Harness | undefined } = { current: undefined };
    const view = render(<Workspace source={source} roomId={roomId} out={out} />);
    return {
      ...view,
      out,
      /** 换来源或房间：像 App 那样先 enterRoom（记下当前的、换上要去的缓存），再换 props */
      enter(next: RoomSource, nextRoomId: string) {
        act(() => {
          out.current!.workspace.enterRoom(nextRoomId, next.id);
          view.rerender(<Workspace source={next} roomId={nextRoomId} out={out} />);
        });
      },
      /** 只换 props，不先 enterRoom */
      rerenderWith(next: RoomSource, nextRoomId: string) {
        act(() => view.rerender(<Workspace source={next} roomId={nextRoomId} out={out} />));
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
    Element.prototype.scrollIntoView = noOp;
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
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it("按需打开 3D 房间，保留原对话 DOM，定位消息或切换来源时卸载场景", async () => {
    Element.prototype.scrollIntoView = noOp;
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
      act(() => out.current!.workspace.jump.jumpToMessage(first.id));
      expect(log.hasAttribute("inert")).toBe(false);
      expect(log.style.height).toBe("");
      expect(log.style.width).toBe("");
      expect(container.querySelector(".message-list")).toBe(log);
      expect(container.querySelector(".agent-room")).toBeNull();
      act(() => toggle.click());
      expect(container.querySelector(".agent-room")).toBeTruthy();
      enter(REMOTE, "general");
      expect(container.querySelector(".agent-room")).toBeNull();
      expect(out.current!.workspace.roomViewOpen).toBe(false);
    } finally {
      canvas.mockRestore();
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it("点击进入 3D 时先并行预载角色图集，房间挂载后直接复用，不再重复请求", async () => {
    Element.prototype.scrollIntoView = noOp;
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
      delete (Element.prototype as Partial<Element>).scrollIntoView;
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
    Element.prototype.scrollIntoView = noOp;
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
        const root = container.querySelector(".message-list")!.shadowRoot!;
        const article = root.querySelector(`article[data-message-id="${first.id}"]`)!;
        expect(article.classList.contains("highlighted")).toBe(true);
        expect(root.activeElement).toBe(article);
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
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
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
      act(() => seat.focus());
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
    Element.prototype.scrollIntoView = noOp;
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
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it("访客查看工位时被收回过程权限，已打开的屏幕也立即隐藏过程", async () => {
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const sessionId = "00000000-0000-4000-8000-000000000001";
      const guest: RoomSource = {
        ...LOCAL,
        self: {
          username: "Alice",
          isOwner: false,
          guest: {
            role: "guest",
            kind: "human",
            sessionId,
            roomId: "general",
            username: "Alice",
            token: "guest",
            expiresAt: null,
            allowAgents: true,
            showTrace: true,
          },
        },
      };
      const { container, findByText } = mount(guest);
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
      act(() => container.querySelector<HTMLButtonElement>(".office-screen")!.click());
      const dialog = within(document.querySelector<HTMLElement>(".app-dialog")!);
      expect(dialog.getByText("运行中的步骤")).toBeTruthy();
      act(() =>
        socket.receive({
          type: "presence.changed",
          participant: {
            ...person("general"),
            access: { kind: "guest", sessionId, expiresAt: null, showTrace: false },
          },
        }),
      );
      expect(dialog.queryByText("运行中的步骤")).toBeNull();
      expect(dialog.getByText("（暂无输出）")).toBeTruthy();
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
          `${base}/api/rooms/general/messages?afterSeq=1&limit=500`,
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
    expect(spies.setRooms).not.toHaveBeenCalled();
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
    expect(spies.setRooms).toHaveBeenCalled();
    expect(globalEvents.onRoomDeleted).toHaveBeenCalledWith("design");
  });
});
