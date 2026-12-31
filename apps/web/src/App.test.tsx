// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Artifact,
  LocalAgent,
  RemovedLocalAgent,
  ChatMessage,
  Invocation,
  Participant,
  PluginSummary,
  RemoteJoin,
  Schedule,
  ServerEvent,
  WhiteboardEntry,
} from "@superhive/protocol";
import { App } from "./App";
import { resetEmbedModeForTest } from "./embed-mode";
import { resetCornerDockForTest } from "./corner-dock";
import { LONG_PRESS_MS } from "./long-press";
import { resetHardwareKeyboardForTest } from "./touch-input";
import { LoginDialog } from "./login-dialog";
import type { GuestAccess } from "./access-gate";
import { setLocalePreference } from "./i18n";
import { hoverTooltip } from "./test-hover";

/**
 * 本机界面的总开关（native-remote-view.ts）：跟正式版一样默认关着；
 * 「用本机界面看别人的房间」里测本机界面本身的几条先打开（第 2 步要再打开它，代码留着照样测）
 */
const nativeRemoteView = vi.hoisted(() => ({ enabled: false }));
vi.mock("./native-remote-view", () => ({
  get NATIVE_REMOTE_VIEW() {
    return nativeRemoteView.enabled;
  },
}));

type RoomSnapshotEvent = Extract<ServerEvent, { type: "room.snapshot" }>;
// 与 zod 输入类型一致：快照里的 invocations / whiteboard / schedules 有默认值，可以省略
type ServerEventInput =
  | Exclude<ServerEvent, RoomSnapshotEvent>
  | (Omit<
      RoomSnapshotEvent,
      "invocations" | "whiteboard" | "schedules" | "approvals" | "features"
    > &
      Partial<
        Pick<
          RoomSnapshotEvent,
          "invocations" | "whiteboard" | "schedules" | "approvals" | "features"
        >
      >);

class FakeWebSocket {
  static readonly OPEN = 1;
  static readonly instances: FakeWebSocket[] = [];

  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(event: Event) => void>>();

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  send(payload: string): void {
    this.sent.push(payload);
  }

  close(): void {
    this.readyState = 3;
    this.emit("close", new Event("close"));
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open", new Event("open"));
  }

  serverEvent(event: ServerEventInput): void {
    this.emit("message", new MessageEvent("message", { data: JSON.stringify(event) }));
  }

  private emit(type: string, event: Event): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

class FakeNotification {
  static permission: NotificationPermission = "default";
  static nextPermission: NotificationPermission = "granted";
  static readonly instances: FakeNotification[] = [];

  static async requestPermission(): Promise<NotificationPermission> {
    FakeNotification.permission = FakeNotification.nextPermission;
    return FakeNotification.permission;
  }

  constructor(
    readonly title: string,
    readonly options?: NotificationOptions,
  ) {
    FakeNotification.instances.push(this);
  }
}

function participant(id: string, username: string, type: Participant["type"]): Participant {
  return {
    id,
    roomId: "general",
    username,
    type,
    status: "online",
    joinedAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
  };
}

/** 「进展」最下面折叠着 Agent 白板原文：展开后返回它的内容区域 */
async function openAgentBoard(
  user: ReturnType<typeof userEvent.setup>,
  panel: HTMLElement,
): Promise<HTMLElement> {
  await user.click(within(panel).getByRole("button", { name: "Agent 白板（原文）" }));
  return panel.querySelector<HTMLElement>(".progress-board-body")!;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const roomSummary = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  createdAt: `2026-07-18T00:00:0${id === "general" ? 0 : 1}.000Z`,
  onlineCount: 0,
  latestSeq: 0,
  ...extra,
});

const crossRoom: {
  mentions: ChatMessage[];
  invocations: Invocation[];
  /** GET /api/invocations 里目标 Agent 在线的那些调用 */
  onlineInvocationIds?: string[];
  invocationMessages: ChatMessage[];
  searchable: ChatMessage[];
  /** GET /api/schedules：所有能看到的房间的定时任务与它们触发的调用 */
  schedules: Schedule[];
  scheduleInvocations: Invocation[];
  scheduleRequests: Array<{ url: string; method: string; body?: unknown }>;
  /** GET /api/read-state 返回的 Server 端已读位置；PUT 的请求体记在 readStateWrites */
  readState: { rooms: Record<string, number>; schedulesSeenAt?: string };
  readStateWrites: unknown[];
} = {
  readState: { rooms: {} },
  readStateWrites: [],
  mentions: [],
  invocations: [],
  invocationMessages: [],
  searchable: [],
  schedules: [],
  scheduleInvocations: [],
  scheduleRequests: [],
};

const whiteboardApi: {
  entries: WhiteboardEntry[];
  requests: Array<{ action: string; entries: Array<{ id: string; updatedAt: string }> }>;
} = { entries: [], requests: [] };

/** 房间产物接口与按 afterSeq 补拉的历史消息 */
/** 读这些附件时回 410：撤回或过期 */
const goneAttachments = new Set<string>();
/** 翻页：往前（beforeSeq）failBefore 次、往后（afterSeq）failAfter 次先回 500；gate 没放行前往前翻一直挂着 */
const messagesApi: { failBefore: number; failAfter: number; gate: Promise<void> } = {
  failBefore: 0,
  failAfter: 0,
  gate: Promise.resolve(),
};
const artifactsApi: { artifacts: Artifact[]; history: ChatMessage[]; requests: string[] } = {
  artifacts: [],
  history: [],
  requests: [],
};

/** 当前房间能用的插件（GET /api/rooms/:id/plugins）和换面板地址的请求 */
const pluginsApi: { plugins: PluginSummary[]; frames: string[] } = { plugins: [], frames: [] };

/** 房主的置顶房间（服务端存的那份）和收到的 PUT /api/room-pins */
const roomPins: { ids: string[]; requests: string[][] } = { ids: [], requests: [] };
const pinnedSummary = (id: string) => {
  const index = roomPins.ids.indexOf(id);
  return roomSummary(id, index < 0 ? {} : { pinned: index });
};

/** 首次使用引导：服务端记的状态（/api/meta 带给房主）和收到的 PUT /api/onboarding */
const onboardingApi: {
  state: "pending" | "done" | undefined;
  /** 下一次 PUT /api/onboarding 失败（测服务端记不成时网页的表现） */
  failNext: boolean;
  requests: { method: string; authorization: string | null; body?: unknown }[];
} = { state: undefined, failNext: false, requests: [] };

/** 本机 Agent 接口的假实现；enabled 为 false 时 /api/local/session 返回 404（非本机） */
const localApi: {
  enabled: boolean;
  agents: LocalAgent[];
  removedAgents: RemovedLocalAgent[];
  requests: Array<{ url: string; method: string; owner: string | null; body?: unknown }>;
  cleanupBatch: { id: string; count: number } | null;
  clearFailure?: string;
  deleteAgentFailure?: string;
  roomAgents?: Participant[];
  /** Server 所在电脑的平台（/api/local/session 的 hostPlatform）；不给时模拟旧版 Server */
  hostPlatform?: string;
  /** 本机 Agent 关着时返回的房主凭证（模拟 --no-local-agents / 沙箱） */
  ownerOnly?: { mode: "local"; ownerToken: string; hostLabel: string };
  /** 房主密码设没设（GET /api/local/owner-password）；PUT 带密码就算设了 */
  ownerPassword: { set: boolean };
  /** 收到的换新会话请求（POST /api/local/agents/:id/new-session 的正文） */
  newSessionRequests: Array<{ roomId: string; sessionId?: string } | null>;
  /** 换新会话接口下一次怎么回：queued=已安排；scoped=是否按单子会话生效；newSessionError 有值时回这个错误 */
  newSessionQueued: boolean;
  newSessionScoped?: boolean;
  newSessionError: string | undefined;
  /** 带到别人房间的 Agent（GET /api/local/remote-joins）；让它离线、重新上线改这里的状态 */
  remoteJoins: RemoteJoin[];
} = {
  remoteJoins: [],
  enabled: false,
  agents: [],
  removedAgents: [],
  requests: [],
  cleanupBatch: null,
  ownerPassword: { set: false },
  newSessionRequests: [],
  newSessionQueued: false,
  newSessionError: undefined,
};

/** 房主管理访客的接口（/api/guests/…）：GET …/rooms 回 rooms，别的都回成功 */
const guestApi: {
  rooms: Array<{ roomId: string; sessionId: string; state: string }>;
  requests: Array<{ url: string; method: string; body?: unknown }>;
} = { rooms: [], requests: [] };

/**
 * 用本机界面看别人的房间：本机 Hive 记着的别人的服务器（GET /api/local/guest-rooms）和它转过去的接口
 * （/remote/:key/…）。requests 记下转发接口收到的地址和凭据
 */
const remoteApi: {
  servers: unknown[];
  messages: ChatMessage[];
  requests: Array<{ url: string; authorization: string | null }>;
} = { servers: [], messages: [], requests: [] };
const REMOTE_KEY = "abc123def456";

function remoteReply(url: string, init?: RequestInit): Response {
  remoteApi.requests.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
  const path = url.replace(/^.*\/remote\/[0-9a-f]{12}/, "").replace(/\?.*$/, "");
  if (path === "/source")
    return jsonResponse({
      key: REMOTE_KEY,
      origin: "http://10.0.0.9:8787",
      hiveName: "小明",
      username: "Alice",
      tier: "basic",
      features: [],
    });
  if (path === "/api/meta")
    return jsonResponse({
      name: "小明",
      roomId: "general",
      httpUrl: `http://localhost:8787/remote/${REMOTE_KEY}`,
      wsUrl: `ws://localhost:8787/remote/${REMOTE_KEY}/ws`,
      mcpUrl: `http://localhost:8787/remote/${REMOTE_KEY}/mcp`,
    });
  if (path === "/api/access")
    return jsonResponse({
      role: "guest",
      kind: "human",
      sessionId: "00000000-0000-4000-8000-0000000000aa",
      roomId: "design",
      username: "Alice",
      expiresAt: null,
      allowAgents: false,
    });
  if (/^\/api\/rooms\/[^/]+\/messages$/.test(path))
    return jsonResponse({
      messages: remoteApi.messages,
      latestSeq: remoteApi.messages.at(-1)?.seq ?? 0,
    });
  if (path === "/api/read-state") return jsonResponse({ rooms: {} });
  return jsonResponse({ error: "not found", code: "REMOTE_NOT_FOUND" }, 404);
}

function localAgent(overrides: Partial<LocalAgent> = {}): LocalAgent {
  return {
    id: "00000000-0000-4000-8000-0000000000e1",
    provider: "opencode",
    name: "Alice-opencode",
    access: "read-only",
    cwd: null,
    model: null,
    status: "starting",
    pid: 4242,
    startedAt: new Date().toISOString(),
    lastExitCode: null,
    lastError: null,
    restarts: 0,
    createdAt: new Date().toISOString(),
    mcpDisabled: [],
    ...overrides,
  } as LocalAgent;
}

// 这组是长流程的整页交互测试，较慢的机器（如 Windows 办公机）上单个用例可能超过默认 5 秒
vi.setConfig({ testTimeout: 60_000 });

describe("App mention autocomplete", () => {
  beforeEach(() => {
    FakeWebSocket.instances.length = 0;
    FakeNotification.instances.length = 0;
    goneAttachments.clear();
    crossRoom.mentions = [];
    crossRoom.invocations = [];
    delete crossRoom.onlineInvocationIds;
    crossRoom.invocationMessages = [];
    crossRoom.searchable = [];
    crossRoom.schedules = [];
    crossRoom.scheduleInvocations = [];
    crossRoom.scheduleRequests = [];
    crossRoom.readState = { rooms: {} };
    crossRoom.readStateWrites = [];
    whiteboardApi.entries = [];
    whiteboardApi.requests = [];
    localApi.enabled = false;
    delete localApi.ownerOnly;
    localApi.agents = [];
    localApi.removedAgents = [];
    delete localApi.hostPlatform;
    localApi.requests = [];
    localApi.clearFailure = undefined;
    delete localApi.deleteAgentFailure;
    delete localApi.roomAgents;
    localApi.cleanupBatch = null;
    localApi.ownerPassword = { set: false };
    guestApi.rooms = [];
    guestApi.requests = [];
    remoteApi.servers = [];
    remoteApi.messages = [];
    remoteApi.requests = [];
    localApi.newSessionRequests = [];
    localApi.newSessionQueued = false;
    delete localApi.newSessionScoped;
    localApi.newSessionError = undefined;
    localApi.remoteJoins = [];
    roomPins.ids = [];
    roomPins.requests = [];
    onboardingApi.state = undefined;
    onboardingApi.failNext = false;
    onboardingApi.requests = [];
    pluginsApi.plugins = [];
    pluginsApi.frames = [];
    artifactsApi.artifacts = [];
    artifactsApi.history = [];
    messagesApi.failBefore = 0;
    messagesApi.failAfter = 0;
    messagesApi.gate = Promise.resolve();
    artifactsApi.requests = [];
    FakeNotification.permission = "default";
    FakeNotification.nextPermission = "granted";
    localStorage.clear();
    window.history.replaceState(null, "", window.location.pathname);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("Notification", FakeNotification);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (/\/remote\/[0-9a-f]{12}\//.test(url)) return remoteReply(url, init);
        if (/\/api\/rooms\/[^/]+\/plugins$/.test(url))
          return jsonResponse({ plugins: pluginsApi.plugins });
        if (/\/api\/rooms\/[^/]+\/plugins\/.+\/frame$/.test(url)) {
          pluginsApi.frames.push(url);
          return jsonResponse({ url: "/api/plugin-frames/tok/panel.html" });
        }
        if (url.includes("/api/meta")) {
          return jsonResponse({
            name: "SuperHive",
            roomId: "general",
            httpUrl: "http://10.0.0.8:8787",
            wsUrl: "ws://10.0.0.8:8787/ws",
            mcpUrl: "http://10.0.0.8:8787/mcp",
            joinToken: "test-token",
            agentCommand:
              "npx --yes superhive@latest join --server http://10.0.0.8:8787 --name my-agent --token test-token",
            ...(onboardingApi.state ? { onboarding: onboardingApi.state } : {}),
          });
        }
        if (url.includes("/api/onboarding")) {
          onboardingApi.requests.push({
            method: init?.method ?? "GET",
            authorization: new Headers(init?.headers).get("Authorization"),
            ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
          });
          if (onboardingApi.failNext) {
            onboardingApi.failNext = false;
            return jsonResponse({ error: "boom" }, 500);
          }
          return jsonResponse({ onboarding: "done" });
        }
        if (url.includes("/invites")) {
          if (init?.method === "POST") {
            return jsonResponse({
              token: "hvi_test",
              invite: {
                id: "00000000-0000-4000-8000-000000000999",
                roomId: "general",
                createdAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
                allowAgents: false,
                uses: 0,
              },
            });
          }
          return jsonResponse({ invites: [] });
        }
        if (url.includes("/api/local/")) {
          if (!localApi.enabled && !localApi.ownerOnly)
            return jsonResponse({ error: "not found" }, 404);
          const method = init?.method ?? "GET";
          const owner = new Headers(init?.headers).get("X-Hive-Owner");
          localApi.requests.push({
            url,
            method,
            owner,
            ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
          });
          if (url.endsWith("/api/local/session")) {
            if (!localApi.enabled) {
              return jsonResponse({
                enabled: false,
                reason: "本机 Agent 已在服务端关闭。",
                owner: localApi.ownerOnly,
              });
            }
            return jsonResponse({
              enabled: true,
              mode: "local",
              ownerToken: "owner-secret",
              hostLabel: "alice-mac",
              ...(localApi.hostPlatform ? { hostPlatform: localApi.hostPlatform } : {}),
            });
          }
          if (owner !== "owner-secret") return jsonResponse({ error: "unauthorized" }, 401);
          if (url.endsWith("/api/local/owner-devices")) return jsonResponse({ devices: [] });
          if (url.endsWith("/api/local/owner-token")) return jsonResponse({ token: "join-secret" });
          if (url.endsWith("/api/local/public-url")) {
            if (!localApi.enabled) return jsonResponse({ error: "not found" }, 404);
          }
          if (url.endsWith("/api/local/guest-rooms"))
            return jsonResponse({ servers: remoteApi.servers });
          if (url.endsWith("/api/local/guest-rooms/open")) {
            const body = JSON.parse(String(init!.body)) as { origin: string; roomId: string };
            return jsonResponse({ url: `${body.origin}/?handoff=h#${body.roomId}`, handoff: true });
          }
          if (url.endsWith("/api/local/owner-password")) {
            if (method === "PUT") {
              const body = JSON.parse(String(init?.body ?? "{}")) as { password?: string };
              localApi.ownerPassword = { set: Boolean(body.password) };
            }
            return jsonResponse(localApi.ownerPassword);
          }
          if (/\/api\/local\/rooms\/[^/]+\/clear$/.test(url))
            return localApi.clearFailure
              ? jsonResponse({ code: "WHITEBOARD_PROTECTED", error: localApi.clearFailure }, 409)
              : jsonResponse({ removed: { messages: 0, invocations: 0, whiteboard: 0 } });
          if (url.includes("/api/local/directories")) {
            const target = new URL(url).searchParams.get("path");
            const launch = "/Users/alice/hive";
            const current = target ?? launch;
            return jsonResponse({
              path: current,
              parent: current === "/" ? null : current.replace(/\/[^/]+$/, "") || "/",
              entries: [
                { name: "apps", path: `${current}/apps` },
                { name: "packages", path: `${current}/packages` },
              ],
              truncated: false,
              defaults: { launch, home: "/Users/alice" },
            });
          }
          if (url.endsWith("/api/local/providers")) {
            return jsonResponse({
              providers: [
                { provider: "codex", command: "codex", installed: false, version: null },
                { provider: "opencode", command: "opencode", installed: true, version: "1.19.4" },
              ],
            });
          }
          if (url.endsWith("/api/local/agents") && method === "POST") {
            const body = JSON.parse(String(init!.body)) as { name: string };
            const agent = localAgent({ name: body.name });
            localApi.agents.push(agent);
            return jsonResponse({ agent }, 201);
          }
          if (url.endsWith("/api/local/remote-joins"))
            return jsonResponse({ joins: localApi.remoteJoins });
          const joinAction = /\/api\/local\/remote-joins\/([^/]+)\/(stop|start)$/.exec(url);
          if (joinAction) {
            const join = localApi.remoteJoins.find((item) => item.id === joinAction[1])!;
            join.status = joinAction[2] === "stop" ? "stopped" : "online";
            return jsonResponse({ join });
          }
          if (url.endsWith("/api/local/agents"))
            return jsonResponse({ agents: localApi.agents, removedAgents: localApi.removedAgents });
          const removal =
            method === "POST" && url.endsWith("/remove-member")
              ? (JSON.parse(String(init?.body)) as { scope: string })
              : undefined;
          if (removal || (method === "DELETE" && /\/api\/local\/agents\/[^/]+$/.test(url))) {
            if (localApi.deleteAgentFailure)
              return jsonResponse({ error: localApi.deleteAgentFailure }, 409);
            const agent = localApi.agents.find((item) =>
              url.endsWith(`/${item.id}${removal ? "/remove-member" : ""}`),
            );
            if (!agent) return jsonResponse({ error: "not found" }, 404);
            if (removal?.scope === "room") return new Response(null, { status: 204 });
            const { name, provider, cwd } = agent;
            localApi.agents = localApi.agents.filter((item) => item !== agent);
            localApi.removedAgents.push({ name, provider, cwd });
            return new Response(null, { status: 204 });
          }
          if (/\/api\/local\/members\/[^/]+\/hide$/.test(url)) return jsonResponse({ ok: true });
          if (/\/api\/local\/agents\/[^/]+\/start$/.test(url))
            return jsonResponse({ agent: localApi.agents[0] });
          if (/\/api\/local\/agents\/[^/]+\/new-session$/.test(url)) {
            localApi.newSessionRequests.push(
              JSON.parse(String(init!.body)) as { roomId: string; sessionId?: string },
            );
            if (localApi.newSessionError)
              return jsonResponse(
                { error: localApi.newSessionError, code: "AGENT_NEW_SESSION_OFFLINE" },
                409,
              );
            return jsonResponse({
              agent: localApi.agents[0],
              queued: localApi.newSessionQueued,
              ...(localApi.newSessionScoped !== undefined
                ? { scoped: localApi.newSessionScoped }
                : {}),
            });
          }
          const remote =
            /\/api\/local\/rooms\/[^/]+\/remote-agents\/([^/?]+)(\/models|\/settings)?/.exec(url);
          if (remote) {
            const name = decodeURIComponent(remote[1]!);
            if (remote[2] === "/models")
              return jsonResponse({
                source: "runtime",
                models: [{ id: "glm-5", isDefault: true }, { id: "glm-5-air" }],
                efforts: ["low", "high"],
              });
            const settings =
              remote[2] === "/settings"
                ? { model: null, effort: null, ...(JSON.parse(String(init!.body)) as object) }
                : { model: null, effort: null };
            return jsonResponse({
              name,
              provider: "omp",
              online: true,
              supported: true,
              version: "0.9.0",
              settings,
            });
          }
          if (/\/api\/local\/rooms\/[^/]+\/attachments\/[^/]+\/open$/.test(url))
            return jsonResponse({ opened: true, name: "plan.md" });
          if (url.includes("/api/local/worktrees/")) {
            const settings = url.split("?")[0]!.replace(/\/settings$/, "") + "/settings";
            const latest = localApi.requests
              .filter((item) => item.url === settings && item.method === "PUT")
              .at(-1);
            const autoCleanup =
              (latest?.body as { autoCleanup?: boolean } | undefined)?.autoCleanup ?? false;
            return jsonResponse({
              worktrees: [],
              autoCleanup,
              cleanupBatch: autoCleanup ? null : localApi.cleanupBatch,
            });
          }
        }
        if (url.includes("/api/mentions")) {
          return jsonResponse({ messages: crossRoom.mentions });
        }
        if (url.includes("/api/invocations")) {
          return jsonResponse({
            invocations: crossRoom.invocations,
            messages: crossRoom.invocationMessages,
            ...(crossRoom.onlineInvocationIds
              ? { onlineInvocationIds: crossRoom.onlineInvocationIds }
              : {}),
          });
        }
        if (url.includes("/api/schedules")) {
          const method = init?.method ?? "GET";
          crossRoom.scheduleRequests.push({
            url,
            method,
            ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
          });
          const cancel = /\/api\/schedules\/([^/]+)\/cancel$/.exec(url);
          if (cancel && method === "POST") {
            const target = crossRoom.schedules.find((item) => item.id === cancel[1])!;
            const schedule = {
              ...target,
              status: "cancelled" as const,
              cancelledBy: "Alice",
              detail: "Alice 取消了",
              updatedAt: new Date(Date.now() + 1_000).toISOString(),
            };
            return jsonResponse({ schedule });
          }
          return jsonResponse({
            schedules: crossRoom.schedules,
            invocations: crossRoom.scheduleInvocations,
            onlineInvocationIds: [],
          });
        }
        if (url.includes("/api/search/members")) {
          return jsonResponse({ members: [{ username: "Bob", type: "human" }] });
        }
        if (url.includes("/api/search")) {
          const params = new URL(url).searchParams;
          const query = params.get("q") ?? "";
          const roomId = params.get("roomId");
          const sender = params.get("sender")?.toLocaleLowerCase();
          const sessionId = params.get("sessionId");
          const beforeSeq = params.get("beforeSeq");
          const limit = Number(params.get("limit") ?? 50);
          const matched = crossRoom.searchable
            .filter((message) => !message.deletedAt)
            .filter((message) => !query || message.content.includes(query))
            .filter((message) => !roomId || message.roomId === roomId)
            .filter((message) => !sender || message.senderName.toLocaleLowerCase() === sender)
            .filter((message) =>
              !sessionId
                ? true
                : sessionId === "main"
                  ? !message.sessionId
                  : message.sessionId === sessionId,
            )
            .filter((message) => beforeSeq === null || message.seq < Number(beforeSeq))
            .sort((a, b) => b.seq - a.seq);
          return jsonResponse({
            messages: matched.slice(0, limit),
            hasMore: matched.length > limit,
          });
        }
        if (/\/api\/rooms\/[^/]+\/messages/.test(url)) {
          const params = new URL(url).searchParams;
          const beforeSeq = params.get("beforeSeq");
          if (beforeSeq !== null) {
            if (messagesApi.failBefore > 0) {
              messagesApi.failBefore -= 1;
              return jsonResponse({ error: "boom" }, 500);
            }
            await messagesApi.gate;
            const history = artifactsApi.history;
            return jsonResponse({
              messages: history
                .filter((message) => message.seq < Number(beforeSeq))
                .slice(-Number(params.get("limit") ?? 200)),
              latestSeq: history.at(-1)?.seq ?? 0,
              firstSeq: history[0]?.seq ?? 0,
            });
          }
          if (messagesApi.failAfter > 0) {
            messagesApi.failAfter -= 1;
            return jsonResponse({ error: "boom" }, 500);
          }
          const afterSeq = Number(params.get("afterSeq") ?? 0);
          const messages = artifactsApi.history
            .filter((message) => message.seq > afterSeq)
            .slice(0, Number(params.get("limit") ?? 500));
          return jsonResponse({ messages, latestSeq: artifactsApi.history.at(-1)?.seq ?? 0 });
        }
        if (/\/api\/rooms\/[^/]+\/attachments\?/.test(url)) {
          artifactsApi.requests.push(url);
          const type = new URL(url).searchParams.get("type");
          const all = artifactsApi.artifacts;
          return jsonResponse({
            artifacts: all.filter((item) =>
              type === "image"
                ? item.kind === "image"
                : type === "file"
                  ? item.kind !== "image"
                  : true,
            ),
            counts: {
              all: all.length,
              image: all.filter((item) => item.kind === "image").length,
              file: all.filter((item) => item.kind !== "image").length,
              document: all.length,
            },
          });
        }
        if (url.includes("/whiteboard")) {
          if (init?.method === "POST") {
            const action = url.endsWith("/archive") ? "archive" : "restore";
            const body = JSON.parse(String(init.body)) as {
              entries: Array<{ id: string; updatedAt: string }>;
            };
            whiteboardApi.requests.push({ action, entries: body.entries });
            const changed = body.entries.map(({ id }) => {
              const previous = whiteboardApi.entries.find((entry) => entry.id === id)!;
              const updatedAt = new Date(Date.parse(previous.updatedAt) + 1).toISOString();
              const entry = { ...previous };
              delete entry.archivedAt;
              return {
                ...entry,
                updatedAt,
                ...(action === "archive" ? { archivedAt: updatedAt } : {}),
              };
            });
            whiteboardApi.entries = whiteboardApi.entries.map(
              (entry) => changed.find((updated) => updated.id === entry.id) ?? entry,
            );
            return jsonResponse({ entries: changed });
          }
          const view = new URL(url).searchParams.get("view") ?? "current";
          return jsonResponse({
            entries: whiteboardApi.entries.filter((entry) =>
              view === "all" ? true : view === "archived" ? entry.archivedAt : !entry.archivedAt,
            ),
          });
        }
        if (localApi.roomAgents && url.endsWith("/api/rooms/general/participants")) {
          return jsonResponse({ participants: localApi.roomAgents });
        }
        if (url.endsWith("/api/rooms/general") && init?.method === "PATCH") {
          localApi.requests.push({
            url,
            method: init.method,
            owner: new Headers(init.headers).get("X-Hive-Owner"),
            body: JSON.parse(String(init.body)),
          });
          if (localApi.deleteAgentFailure)
            return jsonResponse({ error: localApi.deleteAgentFailure }, 409);
          return jsonResponse({ room: roomSummary("general") });
        }
        if (url.includes("/api/rooms") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { id: string; name?: string };
          return jsonResponse({ room: roomSummary(body.id, { name: body.name ?? body.id }) }, 201);
        }
        if (url.includes("/api/read-state")) {
          if (init?.method === "PUT") {
            const body = JSON.parse(String(init.body)) as { rooms?: Record<string, number> };
            crossRoom.readStateWrites.push(body);
            crossRoom.readState.rooms = { ...crossRoom.readState.rooms, ...body.rooms };
            return jsonResponse({ rooms: body.rooms ?? {} });
          }
          return jsonResponse(crossRoom.readState);
        }
        if (url.includes("/api/room-pins")) {
          const body = JSON.parse(String(init!.body)) as { roomIds: string[] };
          roomPins.ids = body.roomIds;
          roomPins.requests.push(body.roomIds);
          return jsonResponse({ roomIds: body.roomIds });
        }
        if (url.includes("/api/guests/")) {
          const method = init?.method ?? "GET";
          guestApi.requests.push({
            url,
            method,
            ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
          });
          if (method === "GET") {
            return jsonResponse({
              username: "carol",
              person: true,
              rooms: guestApi.rooms.map((room) => ({
                ...room,
                expiresAt: null,
                allowAgents: false,
                showTrace: true,
              })),
            });
          }
          return jsonResponse({ session: {} });
        }
        if (url.includes("/api/rooms")) {
          return jsonResponse({ rooms: [pinnedSummary("general"), pinnedSummary("frontend")] });
        }
        // 附件正文：Markdown 标题里带上附件 ID 的末尾，分得清是哪一版
        const attachment = /\/api\/attachments\/([0-9a-f-]+)$/.exec(url);
        if (attachment && goneAttachments.has(attachment[1]!))
          return jsonResponse({ error: "gone" }, 410);
        if (attachment) return new Response(`# 版本 ${attachment[1]!.slice(-4)}`);
        return jsonResponse({ error: "not found" }, 404);
      }),
    );
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: vi.fn(),
    });
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  afterEach(() => {
    cleanup();
    // 右边放过别人的房间时开过的右下角那一页：关掉，下一个用例重新开
    resetCornerDockForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("connects through the reachable dev server instead of an advertised stale LAN address", async () => {
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    // /api/meta advertises 10.0.0.8, but the page reaches the server through localhost.
    expect(socket.url).toBe("ws://localhost:8787/ws");
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );
    expect(document.querySelector(".connection")?.classList.contains("online")).toBe(true);
  });

  async function showPluginSettings(roomId: string, pinned: boolean) {
    const target = roomSummary(roomId);
    const plugin: PluginSummary = {
      id: "kanban",
      name: "任务看板",
      apiVersion: 2,
      version: "1.0.0",
      revision: "r1",
      description: "",
      permissions: [],
      commands: [],
      pinned,
      panels: [
        { id: "main", title: "任务", entry: "main.html" },
        { id: "board", title: "看板", entry: "board.html", placement: "side-tab" },
      ],
    };
    const previousFetch = fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/api/local/plugins"))
          return jsonResponse({
            dir: "/plugins",
            rooms: [target],
            mcpProviders: [],
            plugins: [
              {
                ...plugin,
                approvalVersion: "s1",
                requested: [],
                guests: false,
                state: "enabled",
                mcpServers: [],
                grant: {
                  revision: "r1",
                  grantedAt: "now",
                  version: "1.0.0",
                  permissions: [],
                  rooms: [
                    {
                      roomId,
                      createdAt: target.createdAt,
                      pin: pinned,
                      owner: ["read"],
                      guest: [],
                      agent: [],
                      guestAgent: [],
                    },
                  ],
                },
              },
            ],
          });
        return previousFetch(input, init);
      }),
    );
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.members-collapsed", "true");
    localApi.enabled = true;
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "设置" }));
    const settings = within(screen.getByRole("dialog", { name: "偏好设置" }));
    fireEvent.click(await settings.findByRole("tab", { name: /^插件/ }));
    return { socket, plugin, open: await settings.findByRole("button", { name: "去房间打开" }) };
  }

  it("另一台设备替换插件时设置同步刷新，审批提交卡片上的清单、审批版本和授权时间", async () => {
    const { socket, open } = await showPluginSettings("general", false);
    const previousFetch = fetch;
    const post = vi.fn();
    const replacement = {
      id: "kanban",
      name: "替换后的看板",
      version: "1.0.0",
      revision: "new",
      approvalVersion: "s2",
      state: "needs-approval",
      requested: ["room:read"],
      guests: true,
      mcpServers: [],
      grant: { grantedAt: "previous", version: "1.0.0", permissions: [] },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/api/local/plugins"))
          return jsonResponse({ dir: "/plugins", mcpProviders: [], plugins: [replacement] });
        if (String(input).endsWith("/api/local/plugins/kanban/grant")) {
          post(init?.method, JSON.parse(String(init?.body)));
          return jsonResponse(
            {
              code: "PLUGIN_INVALID",
              error: "插件或授权已更改",
              text: { key: "error.plugin.approvalChanged" },
            },
            409,
          );
        }
        return previousFetch(input, init);
      }),
    );
    await act(async () => socket.serverEvent({ type: "plugins.changed" }));
    const settings = within(screen.getByRole("dialog", { name: "偏好设置" }));
    expect(settings.getByText("替换后的看板")).toBeTruthy();
    expect(open.isConnected).toBe(false);
    await act(async () => {
      fireEvent.click(settings.getByRole("button", { name: "重新批准" }));
    });
    expect(post).toHaveBeenCalledExactlyOnceWith("POST", {
      revision: "new",
      approvalVersion: "s2",
      previous: "previous",
    });
    expect(settings.getByRole("status").textContent).toContain("重新核对权限");
  });

  it("另一台设备卸载后旧列表即使迟到也不能恢复打开入口", async () => {
    const { socket, open } = await showPluginSettings("general", true);
    const previousFetch = fetch;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requests = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/api/local/plugins")) {
          if (++requests > 1) return jsonResponse({ dir: "/plugins", plugins: [] });
          await pending;
        }
        return previousFetch(input, init);
      }),
    );
    act(() => socket.serverEvent({ type: "plugins.changed" }));
    expect(open.matches(":disabled")).toBe(true);
    await act(async () => socket.serverEvent({ type: "plugins.changed" }));
    expect(open.isConnected).toBe(false);
    await act(async () => release());
    expect(screen.queryByRole("button", { name: "去房间打开" })).toBeNull();
    expect(requests).toBe(2);
  });

  it("插件直达跨房间后选中实际固定的面板", async () => {
    const { plugin, open } = await showPluginSettings("frontend", true);
    pluginsApi.plugins = [plugin];
    fireEvent.click(open);
    await waitFor(() => expect(pluginsApi.frames).toHaveLength(1));
    expect(pluginsApi.frames[0]).toContain("/api/rooms/frontend/plugins/kanban/panels/board/frame");
    expect(screen.queryByRole("dialog", { name: "偏好设置" })).toBeNull();
    expect(screen.getByRole("tab", { name: "看板" }).getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".workspace.members-collapsed")).toBeNull();
    // 临时展开不改动用户保存的折叠偏好。
    expect(localStorage.getItem("superhive.members-collapsed")).toBe("true");
  });

  it("插件直达同一房间也刷新授权，打开指定插件并展开窄屏侧栏", async () => {
    const { plugin, open } = await showPluginSettings("general", false);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 1100px)",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    // 没有收到 plugins.changed，也不能从旧列表取默认面板。
    pluginsApi.plugins = [{ ...plugin, id: "first" }, plugin];
    fireEvent.click(open);
    await waitFor(() => expect(pluginsApi.frames).toHaveLength(1));
    expect(pluginsApi.frames[0]).toContain("/api/rooms/general/plugins/kanban/panels/main/frame");
    expect(screen.getByRole("tab", { name: "插件" }).getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".members-panel.mobile-open")).not.toBeNull();
  });

  it("插件直达时若授权已撤销，不能误开另一个插件或在后续刷新中重试", async () => {
    const { plugin, open, socket } = await showPluginSettings("general", true);
    pluginsApi.plugins = [{ ...plugin, id: "other" }];
    fireEvent.click(open);
    await screen.findByText(/这个房间暂时无法打开该插件/);
    pluginsApi.plugins = [plugin];
    await act(async () => socket.serverEvent({ type: "plugins.changed" }));
    expect(pluginsApi.frames).toEqual([]);
  });

  it("插件直达前发现同名房间已重建时留在设置，不申请面板地址", async () => {
    const { plugin, open, socket } = await showPluginSettings("frontend", true);
    pluginsApi.plugins = [plugin];
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: roomSummary("frontend", { createdAt: "2026-12-01T01:00:00.000Z" }),
      }),
    );
    fireEvent.click(open);
    await screen.findByText("房间已变更，请刷新后重新选择。");
    expect(screen.getByRole("dialog", { name: "偏好设置" })).toBeTruthy();
    expect(pluginsApi.frames).toEqual([]);
  });

  it("插件直达等待刷新时改选其他页签，迟到的列表不能抢回焦点", async () => {
    const { plugin, open } = await showPluginSettings("frontend", true);
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const previousFetch = fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith("/api/rooms/frontend/plugins")
          ? pending
          : previousFetch(input, init),
      ),
    );
    fireEvent.click(open);
    await screen.findByText("正在打开插件面板…");
    const progress = screen.getByRole("tab", { name: /进展/ });
    fireEvent.click(progress);
    await act(async () => release(jsonResponse({ plugins: [plugin] })));
    await screen.findByRole("tab", { name: "看板" });
    expect(progress.getAttribute("aria-selected")).toBe("true");
    expect(pluginsApi.frames).toEqual([]);
  });

  it("只有固定面板时「插件」页签也能找到它，不重复加载面板", async () => {
    const { plugin, socket } = await showPluginSettings("general", true);
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "偏好设置" })).getByRole("button", {
        name: "关闭设置",
      }),
    );
    pluginsApi.plugins = [{ ...plugin, panels: [plugin.panels[1]!] }];
    act(() => socket.serverEvent({ type: "plugins.changed" }));
    fireEvent.click(await screen.findByRole("tab", { name: "插件" }));
    expect(pluginsApi.frames).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "打开「看板」" }));
    await waitFor(() => expect(pluginsApi.frames).toHaveLength(1));
    expect(pluginsApi.frames[0]).toContain("/api/rooms/general/plugins/kanban/panels/board/frame");
  });

  it("已批准插件的面板出现在右侧栏，/ 命令交给面板不发消息，撤销后标签页消失", async () => {
    const user = userEvent.setup();
    pluginsApi.plugins = [
      {
        id: "dice",
        name: "骰子",
        version: "0.1.0",
        description: "",
        permissions: ["composer:write"],
        panels: [{ id: "main", title: "骰子", entry: "panel.html" }],
        commands: [{ name: "roll", description: "掷骰子", panel: "main" }],
      },
    ];
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const now = new Date().toISOString();
    const todo = {
      id: "00000000-0000-4000-8000-0000000000b1",
      roomId: "general",
      title: "Check progress with plugins",
      notes: "",
      creatorId: self.id,
      creatorName: self.username,
      creatorType: "human" as const,
      assigneeId: null,
      assigneeName: null,
      sourceMessageId: null,
      sourceMessageSeq: null,
      completed: false,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
        todos: [todo],
      }),
    );
    const tab = await screen.findByRole("tab", { name: "插件" });
    expect(tab.getAttribute("aria-selected")).toBe("false");
    const sideTabs = screen.getByRole("tablist", { name: "侧栏视图" });
    expect(
      within(sideTabs)
        .getAllByRole("tab")
        .map((element) => element.id),
    ).toEqual(["side-tab-members", "side-tab-whiteboard", "side-tab-plugins"]);
    const progressTab = within(sideTabs).getByRole("tab", { name: /进展/ });
    await user.click(progressTab);
    expect(screen.queryByText(todo.title)).toBeNull();
    await user.keyboard("{ArrowRight}");
    expect(tab.getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{ArrowLeft}");
    expect(progressTab.getAttribute("aria-selected")).toBe("true");
    await user.click(screen.getByRole("button", { name: /待办清单/ }));
    expect(screen.getByText(todo.title)).toBeTruthy();
    act(() =>
      socket.serverEvent({
        type: "todo.updated",
        todo: { ...todo, title: "Updated while plugins are enabled" },
      }),
    );
    expect(screen.getByText("Updated while plugins are enabled")).toBeTruthy();

    const composer = screen.getByPlaceholderText("发消息到 #general，输入 @ 提及成员…");
    const sentBefore = socket.sent.length;
    fireEvent.change(composer, { target: { value: "/roll 2d6" } });
    fireEvent.keyDown(composer, { key: "Enter", code: "Enter", ctrlKey: true });
    expect(socket.sent).toHaveLength(sentBefore);
    expect((composer as HTMLTextAreaElement).value).toBe("");
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "插件" }).getAttribute("aria-selected")).toBe("true"),
    );
    await waitFor(() => expect(document.querySelector("iframe.plugin-frame")).not.toBeNull());
    expect(pluginsApi.frames[0]).toContain("/api/rooms/general/plugins/dice/panels/main/frame");

    // 没被插件认领的 / 开头照常当消息发
    fireEvent.change(composer, { target: { value: "/notaplugin hi" } });
    fireEvent.keyDown(composer, { key: "Enter", code: "Enter", ctrlKey: true });
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ content: "/notaplugin hi" });

    pluginsApi.plugins = [];
    act(() => socket.serverEvent({ type: "plugins.changed" }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "插件" })).toBeNull());
    expect(document.querySelector("iframe.plugin-frame")).toBeNull();
    expect(screen.getByRole("tab", { name: /成员/ }).getAttribute("aria-selected")).toBe("true");
    await user.click(progressTab);
    await user.click(screen.getByRole("button", { name: /待办清单/ }));
    expect(screen.getByText("Updated while plugins are enabled")).toBeTruthy();
    progressTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: /成员/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("shows actual room loading phases, retries a missing snapshot and removes the loader once messages arrive", async () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem("superhive.username", "Alice");
      render(<App />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const socket = FakeWebSocket.instances[0]!;
      const loading = () =>
        document.querySelector(".message-list")?.shadowRoot?.querySelector(".room-loading");
      expect(loading()?.querySelector("[data-loading-title]")?.textContent).toBe("准备房间");
      act(() => socket.open());
      expect(loading()?.querySelector("[data-loading-title]")?.textContent).toBe("载入房间消息");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(loading()?.querySelector("[data-loading-hint]")?.textContent).toBe(
        "已连接，正在等待房间消息；暂时还没有收到消息快照。",
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(socket.readyState).toBe(3);
      expect(loading()?.querySelector("[data-loading-title]")?.textContent).toBe(
        "连接中断，正在重试",
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(FakeWebSocket.instances).toHaveLength(2);
      const recovered = FakeWebSocket.instances[1]!;
      act(() => {
        recovered.open();
        recovered.serverEvent({
          type: "room.snapshot",
          self: participant("self", "Alice", "human"),
          participants: [],
          messages: [],
          latestSeq: 0,
        });
      });
      expect(loading()).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(recovered.readyState).toBe(FakeWebSocket.OPEN);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("focuses the composer once when the page opens", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(document.activeElement?.tagName).toBe("TEXTAREA"));
  });

  it("keeps busy members first and orders each group by last activity across presence updates", async () => {
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = {
      ...participant("00000000-0000-4000-8000-000000000001", "Alice", "human"),
      lastSeenAt: "2026-11-17T10:00:01.000Z",
    };
    const busy = {
      ...participant("00000000-0000-4000-8000-000000000002", "alpha", "agent"),
      status: "busy" as const,
      lastSeenAt: "2026-11-17T10:00:00.000Z",
    };
    const recent = {
      ...participant("00000000-0000-4000-8000-000000000003", "zulu", "agent"),
      lastSeenAt: "2026-11-17T10:00:02.000Z",
    };
    const offline = {
      ...participant("00000000-0000-4000-8000-000000000004", "offline-old", "agent"),
      status: "offline" as const,
      lastSeenAt: "2026-11-17T09:00:00.000Z",
    };
    const offlineRecent = {
      ...participant("00000000-0000-4000-8000-000000000005", "offline-new", "agent"),
      status: "offline" as const,
      lastSeenAt: "2026-11-17T10:00:03.000Z",
    };
    const snapshot = (members: Participant[]) =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: members,
        messages: [],
        latestSeq: 0,
      });
    const memberNames = () =>
      [...document.querySelectorAll("#side-panel-members .member-name")].map(
        (element) => element.textContent,
      );

    act(() => snapshot([busy, self, recent, offline, offlineRecent]));
    expect(memberNames()).toEqual(["alpha", "zulu", "Alice", "offline-new", "offline-old"]);
    expect(
      [...document.querySelectorAll(".member-list .member-brief")].map((el) => el.textContent),
    ).toEqual(["处理中", "你"]);
    const sidebar = within(screen.getByLabelText("成员列表"));
    expect(sidebar.getByRole("tab", { name: "成员 3 位在线" })).toBeTruthy();
    expect(sidebar.getByRole("heading", { name: "当前任务 1" })).toBeTruthy();
    expect(sidebar.getByRole("heading", { name: "其他在线成员 2" })).toBeTruthy();
    const details = screen.getByRole("button", { name: "显示详情" });
    expect(document.querySelector(".member-list")?.contains(details)).toBe(false);
    expect(details.getAttribute("aria-controls")).toBe("side-panel-members");
    fireEvent.click(details);
    expect(details.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector(".member-list")?.getAttribute("data-details")).toBe("true");
    fireEvent.click(details);
    expect(details.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".member-list")?.hasAttribute("data-details")).toBe(false);

    const activeSelf = { ...self, lastSeenAt: "2026-11-17T10:00:03.500Z" };
    const message: ChatMessage = {
      id: "00000000-0000-4000-8000-000000000007",
      seq: 1,
      roomId: self.roomId,
      senderId: self.id,
      senderName: self.username,
      senderType: self.type,
      content: "hello",
      mentions: [],
      traceId: "00000000-0000-4000-8000-000000000008",
      hopCount: 0,
      clientMessageId: "message-activity",
      createdAt: activeSelf.lastSeenAt,
    };
    act(() => {
      socket.serverEvent({ type: "message.created", message });
      socket.serverEvent({ type: "presence.changed", participant: activeSelf });
    });
    expect(memberNames()).toEqual(["alpha", "Alice", "zulu", "offline-new", "offline-old"]);

    const active = { ...busy, lastSeenAt: "2026-11-17T10:00:04.000Z" };
    act(() => socket.serverEvent({ type: "presence.changed", participant: active }));
    expect(memberNames()).toEqual(["alpha", "Alice", "zulu", "offline-new", "offline-old"]);

    const newcomer = {
      ...participant("00000000-0000-4000-8000-000000000006", "beta", "agent"),
      lastSeenAt: active.lastSeenAt,
    };
    act(() => socket.serverEvent({ type: "presence.changed", participant: newcomer }));
    expect(memberNames()).toEqual(["alpha", "beta", "Alice", "zulu", "offline-new", "offline-old"]);

    const disconnected = {
      ...active,
      status: "offline" as const,
      lastSeenAt: "2026-11-17T10:00:05.000Z",
    };
    act(() => socket.serverEvent({ type: "presence.changed", participant: disconnected }));
    expect(memberNames()).toEqual(["beta", "Alice", "zulu", "alpha", "offline-new", "offline-old"]);
    // 没有任务分组时，在线总数只在标签上显示。
    expect(sidebar.getByRole("heading", { name: "在线成员" })).toBeTruthy();
    expect(sidebar.getByRole("tab", { name: "成员 3 位在线" })).toBeTruthy();

    const reconnected = {
      ...offline,
      status: "online" as const,
      lastSeenAt: "2026-11-17T10:00:06.000Z",
    };
    act(() => socket.serverEvent({ type: "presence.changed", participant: reconnected }));
    const expected = ["offline-old", "beta", "Alice", "zulu", "alpha", "offline-new"];
    expect(memberNames()).toEqual(expected);
    act(() => snapshot([activeSelf, recent, disconnected, newcomer, offlineRecent, reconnected]));
    expect(memberNames()).toEqual(expected);
  });

  it("uses only this room's models and gives context warnings priority in compact rows", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localApi.enabled = true;
    const members = ["picker", "external", "stopped", "guest", "pending"].map((name, i) => ({
      ...participant(`00000000-0000-4000-8000-00000000000${i + 2}`, name, "agent"),
      provider: "claude" as const,
    }));
    localApi.agents = members.map(({ username, id }) =>
      localAgent({
        id,
        name: username,
        provider: "claude",
        status: username === "stopped" ? "stopped" : "running",
        profilePendingRestart: username === "pending",
        model: "claude-sonnet-4-5",
        ...(username === "external"
          ? { roomScope: { mode: "selected", rooms: ["elsewhere"] } }
          : {}),
      }),
    );
    members[3]!.access = { kind: "guest", sessionId: members[3]!.id, expiresAt: null };
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, ...members],
        messages: [],
        latestSeq: 0,
      }),
    );
    const models = () =>
      [...document.querySelectorAll(".member-list .member-model")].map((el) => el.textContent);
    await waitFor(() => expect(models()).toEqual(["Sonnet 4.5"]));
    const at = new Date().toISOString();
    const update = (contextTokens: number) =>
      act(() =>
        socket.serverEvent({
          type: "presence.changed",
          participant: {
            ...members[0]!,
            lastModel: { id: "openai/gpt-5.4", at },
            context: { contextTokens, compactWindow: 400_000, contextWindow: 200_000, at },
          },
        }),
      );
    update(159_999);
    expect(models()).toEqual(["GPT-5.4"]);
    update(160_000);
    expect(models()).toEqual([]);
    expect(document.querySelector(".member-limit")?.textContent).toBe("上下文 80%");
    update(100_000);
    expect(models()).toEqual(["GPT-5.4"]);
    const details = screen.getByRole("button", { name: "显示详情" });
    fireEvent.click(details);
    expect(models()).toEqual([]);
    const row = within(screen.getByLabelText("成员列表")).getByText("picker").closest(".member")!;
    expect(row.querySelector(".member-info")?.textContent).toContain("openai/gpt-5.4");
    fireEvent.click(details);
    expect(models()).toEqual(["GPT-5.4"]);
  });

  it("keeps the last ID in compact and expanded rows when a binding is pending or absent", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localApi.enabled = true;
    const at = new Date().toISOString();
    const members = ["Orchid", "Moving", "Remote", "Active"].map((name, index) => ({
      ...participant(`00000000-0000-4000-8000-00000000000${index + 2}`, name, "agent"),
      provider: "claude" as const,
      lastModel: { id: "shared", at },
    }));
    localApi.agents = ["Elsewhere", "Orchid", "Moving", "Active"].map((name, index) =>
      localAgent({
        id: `00000000-0000-4000-8000-00000000001${index}`,
        name,
        provider: "claude",
        status: "running",
        cwd: null,
        profilePendingRestart: name === "Orchid",
        accessPendingRestart: name === "Moving",
        ...(name === "Elsewhere" ? { roomScope: { mode: "selected", rooms: ["other"] } } : {}),
      }),
    );
    const original = globalThis.fetch;
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const match = /\/api\/local\/agents\/([^/]+)\/models$/.exec(String(input));
      if (!match) return original(input, init);
      requests.push(match[1]!);
      const label = match[1] === localApi.agents[3]!.id ? "Project" : "Personal";
      return jsonResponse({ source: "runtime", models: [{ id: "shared", label }], efforts: [] });
    });
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() => {
      socket.open();
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, ...members],
        messages: [],
        latestSeq: 0,
      });
    });
    const sidebar = within(screen.getByLabelText("成员列表"));
    const labels = (selector: string) =>
      Object.fromEntries(
        members.map(({ username }) => [
          username,
          sidebar.getByText(username).closest(".member")?.querySelector(selector)?.textContent,
        ]),
      );
    await waitFor(() =>
      expect(labels(".member-model")).toEqual({
        Orchid: "shared",
        Moving: "shared",
        Remote: "shared",
        Active: "Project",
      }),
    );
    expect(requests).toEqual([localApi.agents[3]!.id]);
    fireEvent.click(screen.getByRole("button", { name: "显示详情" }));
    expect(labels(".member-info")).toEqual({
      Orchid: expect.stringContaining("shared"),
      Moving: expect.stringContaining("shared"),
      Remote: expect.stringContaining("shared"),
      Active: expect.stringContaining("Project"),
    });
  });

  it("distinguishes stopped local, removed local and remote agents and prefills recovery", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    localApi.enabled = true;
    localApi.agents = [localAgent({ name: "stopped", status: "stopped" })];
    localApi.removedAgents = [
      { name: "removed", provider: "claude", cwd: "/Users/alice/old-project" },
    ];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const members = ["stopped", "removed", "remote"].map((name, index) => ({
      ...participant(`00000000-0000-4000-8000-00000000000${index + 2}`, name, "agent"),
      status: "offline" as const,
      provider: "claude",
      persona: "负责桌面端",
      personaEdited: { by: "Alice", at: "2026-12-08T01:00:00.000Z" },
    }));
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, ...members],
        messages: [],
        latestSeq: 0,
      }),
    );
    const panel = document.querySelector<HTMLElement>("#side-panel-members")!;
    expect(await within(panel).findByRole("button", { name: "启动 stopped" })).toBeTruthy();
    const gear = within(panel).getByRole("button", { name: "stopped 的设置" });
    // 离线齿轮也独占操作列，避免被长名字裁掉。模拟 Safari 点按钮时没有自动聚焦。
    expect(gear.closest(".member-shortcuts")?.parentElement).toBe(
      within(panel).getByText("stopped").closest(".member-copy"),
    );
    fireEvent.click(gear);
    const settings = await screen.findByRole("dialog", { name: "stopped 的设置" });
    fireEvent.keyDown(settings, { key: "Escape" });
    expect(document.activeElement).toBe(gear);
    expect(within(panel).getByText("Claude Code · 已移除")).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: "启动 remote" })).toBeNull();
    expect(within(panel).queryByRole("button", { name: "重新接入 remote" })).toBeNull();
    for (const name of ["removed", "remote", "Alice"]) {
      fireEvent.contextMenu(within(panel).getByText(name));
      expect(screen.getByRole("menu", { name })).toBeTruthy();
      expect(screen.queryByRole("menuitem", { name: "移出或删除…" })).toBeNull();
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    }
    await user.click(within(panel).getByRole("button", { name: "启动 stopped" }));
    expect(
      localApi.requests.some(
        (request) =>
          request.url.endsWith(`/api/local/agents/${localApi.agents[0]!.id}/start`) &&
          request.owner === "owner-secret",
      ),
    ).toBe(true);
    await user.click(within(panel).getByRole("button", { name: "重新接入 removed" }));
    expect(screen.getByRole("dialog", { name: "重新接入 removed" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "下一步" })).toBeNull();
    const name = screen.getByRole("textbox", { name: "Agent 名称" }) as HTMLInputElement;
    expect(name.value).toBe("removed");
    expect(name.readOnly).toBe(true);
    const identity = screen.getByRole("textbox", { name: "身份" });
    expect(identity).toHaveProperty("value", "负责桌面端");
    await user.clear(identity);
    expect(
      within(screen.getByRole("dialog", { name: "重新接入 removed" })).queryByText("Alice-claude"),
    ).toBeNull();
    // 工作目录卡片上是原来的目录：大字文件夹名，小字完整路径
    const cwdCard = screen.getByRole("group", { name: "工作目录" });
    expect(within(cwdCard).getByText("old-project")).toBeTruthy();
    expect(within(cwdCard).getByText("/Users/alice/old-project")).toBeTruthy();
    expect(screen.queryByRole("spinbutton", { name: "一次接入几个" })).toBeNull();
    expect(screen.queryByRole("button", { name: "复制命令" })).toBeNull();
    expect(screen.queryByText("或复制命令，到其他终端运行")).toBeNull();
    act(() =>
      socket.serverEvent({
        type: "presence.changed",
        participant: { ...members[1]!, status: "online" },
      }),
    );
    expect(screen.getByRole("alert").textContent).toContain("名称 removed 已被占用");
    expect(
      (screen.getByRole("button", { name: "确认重新接入" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    act(() => socket.serverEvent({ type: "presence.changed", participant: members[1]! }));
    await user.click(screen.getByRole("button", { name: "确认重新接入" }));
    expect(
      localApi.requests.find(
        (request) => request.url.endsWith("/api/local/agents") && request.method === "POST",
      )?.body,
    ).toMatchObject({
      name: "removed",
      provider: "claude",
      access: "full",
      cwd: "/Users/alice/old-project",
      rejoinParticipantId: members[1]!.id,
      roomIdentity: { roomId: "general", ownerName: "Alice", identity: "" },
    });
  });

  it("hides a removed member without dropping its historical sender or recovery menu", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    localApi.enabled = true;
    localApi.removedAgents = [{ name: "removed", provider: "claude", cwd: null }];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const removed = {
      ...participant("00000000-0000-4000-8000-000000000002", "removed", "agent"),
      status: "offline" as const,
      provider: "claude",
    };
    const message: ChatMessage = {
      id: "00000000-0000-4000-8000-000000000003",
      roomId: "general",
      seq: 1,
      senderId: removed.id,
      senderName: removed.username,
      senderType: "agent",
      content: "historical result",
      mentions: [],
      traceId: "00000000-0000-4000-8000-000000000004",
      hopCount: 0,
      clientMessageId: "historical",
      createdAt: removed.joinedAt,
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, removed],
        messages: [message],
        latestSeq: 1,
      }),
    );
    const hide = await screen.findByRole("button", { name: "从列表隐藏 removed" });
    await user.click(hide);
    expect(
      localApi.requests.some(
        (request) =>
          request.url.endsWith(`/api/local/members/${removed.id}/hide`) &&
          request.owner === "owner-secret",
      ),
    ).toBe(true);
    act(() =>
      socket.serverEvent({ type: "presence.changed", participant: { ...removed, hidden: true } }),
    );
    expect(document.querySelector("#side-panel-members")?.textContent).not.toContain("removed");
    const history = within(
      document.querySelector(".message-list")!.shadowRoot as unknown as HTMLElement,
    );
    expect(await history.findByText("historical result")).toBeTruthy();
    const sender = history.getByText("removed");
    fireEvent.contextMenu(sender);
    expect(screen.getByRole("menuitem", { name: "重新接入" })).toBeTruthy();
    act(() =>
      socket.serverEvent({
        type: "presence.changed",
        participant: { ...removed, status: "online", hidden: false },
      }),
    );
    expect(document.querySelector("#side-panel-members")?.textContent).toContain("removed");
  });

  it("opens the model settings of a hive join agent from its gear and the context menu", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    localApi.enabled = true;
    localApi.agents = [localAgent({ name: "local-one", status: "running" })];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const joined = {
      ...participant("00000000-0000-4000-8000-000000000002", "glm", "agent"),
      provider: "omp" as const,
    };
    const local = {
      ...participant("00000000-0000-4000-8000-000000000003", "local-one", "agent"),
      provider: "claude" as const,
    };
    const guestAgent = {
      ...participant("00000000-0000-4000-8000-000000000004", "bob-codex", "agent"),
      provider: "codex" as const,
      access: {
        kind: "guest" as const,
        sessionId: "00000000-0000-4000-8000-0000000000e1",
        expiresAt: null,
        sponsorName: "bob",
      },
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, joined, local, guestAgent],
        messages: [],
        latestSeq: 0,
      }),
    );
    const panel = document.querySelector<HTMLElement>("#side-panel-members")!;
    // 本机 Agent 的齿轮照旧打开设置；访客带进来的没有齿轮
    expect(await within(panel).findByRole("button", { name: "local-one 的设置" })).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: "bob-codex 的设置" })).toBeNull();
    // hive join 接进来的：齿轮打开它的设置（模型、思考强度由 Server 推给它的 Bridge）
    await user.click(within(panel).getByRole("button", { name: "glm 的设置" }));
    let dialog = await screen.findByRole("dialog", { name: "glm 的设置" });
    expect(within(dialog).getByRole("textbox", { name: "身份" })).toBeTruthy();
    expect(await within(dialog).findByText(/在线 · Oh My Pi · 用 hive join 接入/)).toBeTruthy();
    const picker = await within(dialog).findByRole("combobox", { name: "模型" });
    await waitFor(() => expect(picker.textContent).toContain("按启动命令"));
    await user.click(picker);
    await user.click(screen.getByRole("option", { name: /^glm-5-air/ }));
    await waitFor(() =>
      expect(
        localApi.requests.some(
          (request) =>
            request.method === "PUT" &&
            request.url.endsWith("/remote-agents/glm/settings") &&
            (request.body as { model?: string }).model === "glm-5-air",
        ),
      ).toBe(true),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "glm 的设置" })).toBeNull());
    // 关上后焦点回到齿轮
    expect(document.activeElement).toBe(within(panel).getByRole("button", { name: "glm 的设置" }));
    // 右键菜单里的「设置…」打开同一个
    fireEvent.contextMenu(within(panel).getByText("glm"));
    await user.click(screen.getByRole("menuitem", { name: /设置…/ }));
    dialog = await screen.findByRole("dialog", { name: "glm 的设置" });
    expect(screen.queryByText(/不归这台 Server 管/)).toBeNull();
    await user.keyboard("{Escape}");
    fireEvent.contextMenu(within(panel).getByText("bob-codex"));
    await user.click(screen.getByRole("menuitem", { name: "设置…" }));
    dialog = await screen.findByRole("dialog", { name: "bob-codex 的设置" });
    expect(within(dialog).getByRole("textbox", { name: "身份" })).toBeTruthy();
    expect(within(dialog).queryByRole("combobox", { name: "模型" })).toBeNull();
    expect(localApi.requests.some(({ url }) => url.includes("/remote-agents/bob-codex"))).toBe(
      false,
    );
    await user.keyboard("{Escape}");
    const gear = within(panel).getByRole("button", { name: "local-one 的设置" });
    await user.click(gear);
    dialog = await screen.findByRole("dialog", { name: "local-one 的设置" });
    const identity = within(dialog).getByRole("textbox", { name: "身份" });
    await user.type(identity, "写测试{Escape}");
    expect(identity).toHaveProperty("value", "");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(gear);
  });

  it.each([
    { name: "Twin", localName: "twin", status: "online" },
    { name: "VisitorBot", localName: "other", status: "online" },
    { name: "Twin", localName: "Twin", status: "offline" },
  ] as const)(
    "只为访客 $name ($status) 编辑本房间身份，右键进设置后回车不会发消息",
    async ({ name, localName, status }) => {
      const user = userEvent.setup();
      localStorage.setItem("superhive.username", "Alice");
      localStorage.setItem("superhive.notify-prompt-dismissed", "true");
      // 本机配置是全局的，另一个房间的本机 Agent 即使已停止也仍在这个列表里。
      localApi.enabled = true;
      localApi.agents = [localAgent({ name: localName, status: "stopped", model: "local-model" })];
      const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
      const guest = {
        ...participant("00000000-0000-4000-8000-000000000002", name, "agent"),
        provider: "claude" as const,
        status,
        access: {
          kind: "guest" as const,
          sessionId: "00000000-0000-4000-8000-0000000000e2",
          expiresAt: null,
          sponsorName: "bob",
        },
      };
      const remote = participant("00000000-0000-4000-8000-000000000003", "remote", "agent");
      const identityPath = `/api/rooms/general/participants/${guest.id}/identity`;
      const fetchApi = vi.mocked(fetch);
      const original = fetchApi.getMockImplementation()!;
      fetchApi.mockImplementation(async (input, init) => {
        if (!String(input).endsWith(identityPath)) return original(input, init);
        return jsonResponse({
          participant: {
            ...guest,
            persona: JSON.parse(String(init?.body)).identity,
            personaEdited: { by: "Alice", at: guest.joinedAt },
          },
        });
      });
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const socket = FakeWebSocket.instances[0]!;
      act(() => socket.open());
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self, guest, remote],
          messages: [],
          latestSeq: 0,
        }),
      );
      const panel = within(document.querySelector<HTMLElement>("#side-panel-members")!);
      // 等本机列表读完，避免在齿轮还没来得及显示时就断言。
      expect(await panel.findByRole("button", { name: "remote 的设置" })).toBeTruthy();
      expect(panel.queryByRole("button", { name: /^(Twin|twin|VisitorBot) 的设置$/ })).toBeNull();
      const row = panel.getByText(name).closest<HTMLElement>(".member")!;
      if (status === "offline") expect(row.tabIndex).toBe(0);
      row.focus();
      fireEvent.contextMenu(row);
      const menu = within(screen.getByRole("menu"));
      expect(menu.queryByRole("menuitem", { name: /启动|重启|下线|会话|移出或删除/ })).toBeNull();
      await user.click(menu.getByRole("menuitem", { name: "设置…" }));
      const dialog = within(await screen.findByRole("dialog", { name: `${name} 的设置` }));
      expect(dialog.queryByRole("combobox")).toBeNull();
      expect(dialog.queryByRole("radio")).toBeNull();
      expect(dialog.queryByRole("button", { name: /启动|删除|日志|下线/ })).toBeNull();
      const input = dialog.getByRole("textbox", { name: "身份" });
      expect(document.activeElement).toBe(input);
      // 全程不用 click 或 type 给输入框补焦点，复现打开后立即按回车的路径。
      await user.keyboard("{Enter}负责界面验收{Enter}");
      expect(await dialog.findByText("已保存")).toBeTruthy();
      expect(fetchApi.mock.calls.filter(([url]) => String(url).endsWith("/identity"))).toEqual([
        [
          expect.stringContaining(identityPath),
          expect.objectContaining({
            method: "PUT",
            body: JSON.stringify({ identity: "负责界面验收", ownerName: "Alice" }),
          }),
        ],
      ]);
      expect(
        localApi.requests.some(
          ({ url, method }) =>
            url.includes("/remote-agents/") || (url.includes("/agents/") && method !== "GET"),
        ),
      ).toBe(false);
      expect(screen.getByLabelText<HTMLTextAreaElement>("消息").value).toBe("");
      expect(socket.sent.some((payload) => JSON.parse(payload).type === "message.send")).toBe(
        false,
      );
      await user.keyboard("{Escape}");
      expect(document.activeElement).toBe(row);
    },
  );

  it("does not show host recovery buttons on a remote or unavailable host", async () => {
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const remote = {
      ...participant("00000000-0000-4000-8000-000000000002", "remote", "agent"),
      status: "offline" as const,
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, remote],
        messages: [],
        latestSeq: 0,
      }),
    );
    expect(screen.queryByRole("button", { name: "启动 remote" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重新接入 remote" })).toBeNull();
    expect(screen.queryByRole("button", { name: "从列表隐藏 remote" })).toBeNull();
  });

  it("removes expired worktree notices without dismissing a newer batch", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    localApi.enabled = true;
    const firstId = "00000000-0000-4000-8000-000000000091";
    const secondId = "00000000-0000-4000-8000-000000000092";
    localApi.cleanupBatch = { id: firstId, count: 1 };
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );
    await screen.findByText("1 个任务目录已合入，可清理。");
    localApi.cleanupBatch = null;
    act(() =>
      socket.serverEvent({
        type: "worktree.cleanup",
        roomId: "general",
        batchId: firstId,
        count: 0,
        state: "expired",
        automatic: false,
      }),
    );
    await waitFor(() => expect(screen.queryByText("清理这批目录")).toBeNull());
    localApi.cleanupBatch = { id: secondId, count: 2 };
    act(() =>
      socket.serverEvent({
        type: "worktree.cleanup",
        roomId: "general",
        batchId: secondId,
        count: 2,
        state: "available",
        automatic: false,
      }),
    );
    await screen.findByText("2 个任务目录已合入，可清理。");
    act(() =>
      socket.serverEvent({
        type: "worktree.cleanup",
        roomId: "general",
        batchId: firstId,
        count: 1,
        state: "completed",
        automatic: false,
      }),
    );
    expect(screen.getByText("2 个任务目录已合入，可清理。")).toBeTruthy();
    localApi.cleanupBatch = null;
    act(() =>
      socket.serverEvent({
        type: "worktree.cleanup",
        roomId: "general",
        batchId: secondId,
        count: 0,
        state: "expired",
        automatic: false,
      }),
    );
    await waitFor(() => expect(screen.queryByText("清理这批目录")).toBeNull());
  });

  it("previews the draft as Markdown, colors its syntax while editing, and expands the composer", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const { container } = render(<App />);
    const composer = screen.getByLabelText<HTMLTextAreaElement>("消息");
    fireEvent.change(composer, { target: { value: "# 计划\n- **先**跑测试" } });
    // 编辑时：高亮层给标题、加粗上色
    const highlight = container.querySelector(".composer-highlight")!;
    expect(highlight.querySelector(".md-heading")?.textContent).toBe("计划");
    expect(highlight.querySelector(".md-strong")?.textContent).toBe("先");
    // 预览：按消息里同样的 Markdown 渲染，点一下回到编辑
    await user.click(screen.getByRole("button", { name: "预览" }));
    const preview = await screen.findByRole("region", { name: "Markdown 预览" });
    await waitFor(() => expect(preview.querySelector("h1")?.textContent).toBe("计划"));
    expect(preview.querySelector("strong")?.textContent).toBe("先");
    await user.click(preview);
    expect(screen.queryByRole("region", { name: "Markdown 预览" })).toBeNull();
    // 展开：内容不多也立刻变高（约半屏），上限也变大
    const before = Number.parseInt(composer.style.maxHeight, 10);
    const heightBefore = Number.parseInt(composer.style.height, 10);
    await user.click(screen.getByRole("button", { name: "展开输入框" }));
    await waitFor(() =>
      expect(Number.parseInt(composer.style.maxHeight, 10)).toBeGreaterThan(before),
    );
    expect(Number.parseInt(composer.style.height, 10)).toBeGreaterThan(heightBefore);
    expect(Number.parseInt(composer.style.height, 10)).toBeGreaterThanOrEqual(176);
    expect(screen.getByRole("button", { name: "收起输入框" }).textContent).toContain("收起");
  });

  it("已发送的正文按成员名显示头像，切换头像和复制时保留提及原文", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const helper = {
      ...participant("00000000-0000-4000-8000-000000000002", "helper", "agent"),
      provider: "codex",
    };
    const other = participant("00000000-0000-4000-8000-000000000003", "小王", "agent");
    const content = "请@Helper @小王 和 @alice 看看，@gone 已离开";
    const message: ChatMessage = {
      id: "00000000-0000-4000-8000-000000000011",
      roomId: "general",
      seq: 1,
      senderId: self.id,
      senderName: self.username,
      senderType: self.type,
      content,
      mentions: ["Helper", "小王", "alice", "gone"],
      traceId: "00000000-0000-4000-8000-000000000012",
      hopCount: 0,
      createdAt: new Date().toISOString(),
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, helper, other],
        messages: [message],
        latestSeq: 1,
      }),
    );
    const root = document.querySelector(".message-list")!.shadowRoot!;
    const marks = () => [...root.querySelectorAll(".message-body .message-mention")];
    await waitFor(() => expect(marks()).toHaveLength(4));
    const [agent, fallback, human, gone] = marks();
    expect(agent.querySelector('[data-logo="codex"]')).toBeTruthy();
    expect(fallback.querySelector('[data-avatar-label="AI"]')).toBeTruthy();
    expect(human.querySelector('[data-avatar-label="A"]')).toBeTruthy();
    expect(gone.querySelector(".mention-avatar")).toBeNull();
    expect(
      root.querySelectorAll('.message-mention [aria-hidden="true"].mention-avatar'),
    ).toHaveLength(3);
    expect(root.querySelector(".message-body")?.textContent).toBe(content);
    act(() =>
      socket.serverEvent({
        type: "presence.changed",
        participant: { ...helper, avatar: "bee", status: "offline" },
      }),
    );
    expect(marks()[0].querySelector('[data-logo="bee"]')).toBeTruthy();
    await user.click(root.querySelector(".message-copy-action")!);
    expect(await navigator.clipboard.readText()).toBe(content);
  });

  it("keeps the mention option chosen with the keyboard in view", async () => {
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const others = ["Bob", "Carol", "Dave"].map((name, index) =>
      participant(`00000000-0000-4000-8000-00000000001${index}`, name, "human"),
    );
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, ...others],
        messages: [],
        latestSeq: 0,
      }),
    );
    const composer = screen.getByLabelText<HTMLTextAreaElement>("消息");
    fireEvent.change(composer, { target: { value: "@", selectionStart: 1 } });
    // 输入框已自动聚焦：先让 React 记下当前光标位置，否则按方向键时它会以为光标变了、把选中项重置
    fireEvent.keyUp(composer, { key: "@" });
    const scrolled = vi.mocked(Element.prototype.scrollIntoView);
    scrolled.mockClear();

    fireEvent.keyDown(composer, { key: "ArrowUp" });
    const last = screen.getAllByRole("option").at(-1)!;
    expect(last.getAttribute("aria-selected")).toBe("true");
    expect(scrolled.mock.contexts.at(-1)).toBe(last);
    expect(scrolled.mock.calls.at(-1)).toEqual([{ block: "nearest" }]);

    // 列表滚动后浏览器补发的鼠标事件（鼠标没动）不改变选中项
    const first = screen.getAllByRole("option")[0]!;
    fireEvent.mouseEnter(first);
    fireEvent.mouseMove(first);
    expect(last.getAttribute("aria-selected")).toBe("true");

    // 鼠标真的移到其他候选项：改高亮但不触发 scrollIntoView
    scrolled.mockClear();
    const moved = new MouseEvent("mousemove", { bubbles: true, clientX: 40, clientY: 120 });
    Object.defineProperties(moved, { movementX: { value: 2 }, movementY: { value: 4 } });
    fireEvent(first, moved);
    expect(first.getAttribute("aria-selected")).toBe("true");
    expect(scrolled).not.toHaveBeenCalled();

    // 之后键盘再按 ↓：恢复正常滚入可见区
    fireEvent.keyDown(composer, { key: "ArrowDown" });
    const second = screen.getAllByRole("option")[1]!;
    expect(second.getAttribute("aria-selected")).toBe("true");
    expect(scrolled.mock.contexts.at(-1)).toBe(second);
  });

  it("recalls own sent messages with the arrow keys without touching a draft in progress", async () => {
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const sent = (seq: number, senderName: string, content: string): ChatMessage => ({
      id: `00000000-0000-4000-8000-0000000001${String(seq).padStart(2, "0")}`,
      roomId: "general",
      seq,
      senderId: self.id,
      senderName,
      senderType: "human",
      content,
      mentions: [],
      traceId: "00000000-0000-4000-8000-000000000200",
      hopCount: 0,
      createdAt: "2026-10-31T00:00:00.000Z",
    });
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [
          sent(1, "Alice", "第一条"),
          sent(2, "Bob", "别人的"),
          sent(3, "Alice", "第二条 @Bob"),
        ],
        latestSeq: 3,
      }),
    );
    const composer = screen.getByLabelText<HTMLTextAreaElement>("消息");

    fireEvent.keyDown(composer, { key: "ArrowUp" });
    expect(composer.value).toBe("第二条 @Bob");
    fireEvent.select(composer);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(localStorage.getItem("superhive.draft.alice.general")).toBeNull();
    fireEvent.keyDown(composer, { key: "ArrowUp" });
    expect(composer.value).toBe("第一条");
    fireEvent.keyDown(composer, { key: "ArrowDown" });
    fireEvent.keyDown(composer, { key: "ArrowDown" });
    expect(composer.value).toBe("");

    fireEvent.change(composer, { target: { value: "写到一半" } });
    fireEvent.keyDown(composer, { key: "ArrowUp" });
    expect(composer.value).toBe("写到一半");
  });

  it("opens on @, excludes self, filters members, and supports arrows, Enter, and Tab", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.type(screen.getByLabelText("你的用户名"), "Alice");
    await user.click(screen.getByRole("button", { name: /进入聊天室/ }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    // 默认开启 @ 通知，进入聊天室的点击手势里顺带请求浏览器授权
    await waitFor(() => expect(FakeNotification.permission).toBe("granted"));
    expect(screen.queryByRole("status", { name: "开启浏览器通知" })).toBeNull();
    // 第一次用的房主会看到上手引导，这里先跳过
    await user.click(await screen.findByRole("button", { name: "跳过，以后再说" }));
    expect(localStorage.getItem("superhive.onboarding")).toBe("done");

    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    expect(JSON.parse(socket.sent[0]!)).toMatchObject({
      type: "participant.join",
      username: "Alice",
    });

    // 快照到达前还在加载：不能先闪出"空房间"欢迎页
    const messageShadow = () =>
      document.querySelector(".message-list")!.shadowRoot as unknown as HTMLElement;
    expect(within(messageShadow()).queryByText(/协作什么？/)).toBeNull();

    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [
          self,
          participant("00000000-0000-4000-8000-000000000002", "backend-agent", "agent"),
          participant("00000000-0000-4000-8000-000000000003", "frontend-agent", "agent"),
        ],
        messages: [],
        latestSeq: 0,
      }),
    );
    // 快照确认房间是空的，才显示欢迎页
    expect(within(messageShadow()).getByText(/协作什么？/)).toBeTruthy();

    // 主题切换收在头像菜单里
    expect(screen.queryByRole("radiogroup", { name: "颜色主题" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "用户菜单" }));
    const themeSwitcher = within(screen.getByRole("menu", { name: "用户菜单" })).getByRole(
      "radiogroup",
      { name: "颜色主题" },
    );
    await user.click(within(themeSwitcher).getByRole("radio", { name: "浅色" }));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem("superhive.theme")).toBe("light");
    await user.keyboard("{Escape}");

    const membersPanel = screen.getByLabelText("成员列表");
    // 添加成员的入口（邀请人类、接入 Agent）位于成员列表下方
    expect(within(membersPanel).getByRole("button", { name: "接入 Agent" })).toBeTruthy();
    // 邀请成员：选有效期后生成限时链接并复制
    await user.click(within(membersPanel).getByRole("button", { name: /邀请成员/ }));
    const inviteDialog = await screen.findByRole("dialog", { name: /邀请成员/ });
    expect(within(inviteDialog).getByRole("radio", { name: "24 小时" })).toHaveProperty(
      "ariaChecked",
      "true",
    );
    await user.click(within(inviteDialog).getByRole("button", { name: "生成并复制链接" }));
    expect(await within(inviteDialog).findByText(/^已复制邀请链接 · /)).toBeTruthy();
    // 页面开在 localhost 上时，邀请链接换成 Server 公布的局域网地址，别人才打得开
    expect(await navigator.clipboard.readText()).toBe(
      `http://10.0.0.8:${window.location.port}/#general?invite=hvi_test`,
    );
    await user.click(within(inviteDialog).getByRole("button", { name: "关闭" }));
    const membersTrigger = screen.getByRole("button", { name: "打开成员列表" });
    await user.click(membersTrigger);
    expect(membersPanel.classList.contains("mobile-open")).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "关闭成员列表" }));
    await user.keyboard("{Escape}");
    expect(membersPanel.classList.contains("mobile-open")).toBe(false);
    expect(document.activeElement).toBe(membersTrigger);

    const composer = screen.getByPlaceholderText("发消息到 #general，输入 @ 提及成员…");
    expect((composer as HTMLTextAreaElement).style.height).toBe("54px");

    const sentBeforeComposition = socket.sent.length;
    fireEvent.compositionStart(composer);
    fireEvent.change(composer, { target: { value: "nihao" } });
    fireEvent.keyDown(composer, {
      key: "Enter",
      code: "Enter",
      keyCode: 229,
      isComposing: true,
    });
    expect(socket.sent).toHaveLength(sentBeforeComposition);
    expect((composer as HTMLTextAreaElement).value).toBe("nihao");
    fireEvent.compositionEnd(composer);
    await user.clear(composer);

    // 默认 Enter 发送；Shift+Enter 换行，⌘/Ctrl+Enter 不管设成哪种都能发送
    const sentBeforePlainEnter = socket.sent.length;
    fireEvent.change(composer, { target: { value: "默认快捷键" } });
    fireEvent.keyDown(composer, { key: "Enter", code: "Enter" });
    expect(socket.sent).toHaveLength(sentBeforePlainEnter + 1);
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({
      type: "message.send",
      content: "默认快捷键",
    });
    fireEvent.change(composer, { target: { value: "换行" } });
    expect(fireEvent.keyDown(composer, { key: "Enter", code: "Enter", shiftKey: true })).toBe(true);
    expect(socket.sent).toHaveLength(sentBeforePlainEnter + 1);
    fireEvent.keyDown(composer, { key: "Enter", code: "Enter", ctrlKey: true });
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({
      type: "message.send",
      content: "换行",
    });

    // 「设置」是头像栏右侧单独的图标按钮，不在用户菜单里
    const settingsTrigger = screen.getByRole("button", { name: "设置" });
    await user.click(settingsTrigger);
    const settingsDialog = screen.getByRole("dialog", { name: "偏好设置" });
    // 不是本机页面、也没以房主登录过：没有「设备」（和头像菜单「在其他设备登录」一致）
    expect(within(settingsDialog).queryByRole("tab", { name: /^设备/ })).toBeNull();
    // 没改过设置：默认选的是「Enter 发送」，「推荐」也标在它上面
    const enterToSend = within(settingsDialog).getByRole("radio", { name: /^Enter 发送/ });
    expect(enterToSend.getAttribute("aria-checked")).toBe("true");
    expect(within(enterToSend).getByText(/^推荐/)).toBeTruthy();
    expect(
      within(settingsDialog)
        .getByRole("radio", { name: /^组合键发送/ })
        .getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      within(settingsDialog)
        .getByRole("switch", { name: /^自动保存草稿/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.change(composer, { target: { value: "保留这份草稿" } });
    await waitFor(() =>
      expect(localStorage.getItem("superhive.draft.alice.general")).toBe("保留这份草稿"),
    );
    await user.click(within(settingsDialog).getByRole("radio", { name: /^组合键发送/ }));
    expect(localStorage.getItem("superhive.send-shortcut")).toBe("modifier-enter");
    await user.click(within(settingsDialog).getByRole("radio", { name: /^Enter 发送/ }));
    expect(localStorage.getItem("superhive.send-shortcut")).toBe("enter");
    await user.click(within(settingsDialog).getByRole("radio", { name: "24 小时" }));
    expect(localStorage.getItem("superhive.time-format")).toBe("24h");

    await user.click(within(settingsDialog).getByRole("tab", { name: /^通知/ }));
    expect(
      within(settingsDialog)
        .getByRole("radio", { name: /^@ 我时通知/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(within(settingsDialog).queryByRole("button", { name: "立即授权" })).toBeNull();
    await user.click(within(settingsDialog).getByRole("radio", { name: /^关闭通知/ }));
    expect(localStorage.getItem("superhive.notify-messages")).toBe("off");
    await user.click(within(settingsDialog).getByRole("radio", { name: /^@ 我时通知/ }));
    await waitFor(() => expect(localStorage.getItem("superhive.notify-messages")).toBe("mentions"));
    await user.click(within(settingsDialog).getByRole("switch", { name: /^新消息提示音/ }));
    expect(localStorage.getItem("superhive.notification-sound")).toBe("true");
    await user.click(within(settingsDialog).getByRole("switch", { name: /^Agent 上下线/ }));
    expect(localStorage.getItem("superhive.notify-agent-presence")).toBe("true");

    await user.click(within(settingsDialog).getByRole("tab", { name: /^外观/ }));
    await user.click(within(settingsDialog).getByRole("radio", { name: "深色" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    await user.click(within(settingsDialog).getByRole("radio", { name: "紧凑" }));
    expect(document.documentElement.dataset.density).toBe("compact");
    // 消息区宽度：默认「加宽」，切换后存在本机
    expect(document.documentElement.dataset.threadWidth).toBe("wide");
    await user.click(within(settingsDialog).getByRole("radio", { name: "铺满" }));
    expect(document.documentElement.dataset.threadWidth).toBe("full");
    expect(localStorage.getItem("superhive.thread-width")).toBe("full");
    await user.click(within(settingsDialog).getByRole("radio", { name: "大" }));
    expect(document.documentElement.dataset.messageSize).toBe("large");
    await user.click(within(settingsDialog).getByRole("switch", { name: /^减少动态效果/ }));
    expect(document.documentElement.dataset.reduceMotion).toBe("true");

    await user.click(within(settingsDialog).getByRole("button", { name: "关闭设置" }));
    expect(screen.queryByRole("dialog", { name: "偏好设置" })).toBeNull();
    expect(document.activeElement).toBe(settingsTrigger);

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    const roomMessage = (seq: number, content: string, mentions: string[]) => ({
      id: `00000000-0000-4000-8000-0000000000${String(seq).padStart(2, "0")}`,
      roomId: "general",
      seq,
      senderId: "00000000-0000-4000-8000-000000000002",
      senderName: "backend-agent",
      senderType: "agent" as const,
      content,
      mentions,
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 1,
      createdAt: new Date().toISOString(),
    });
    act(() =>
      socket.serverEvent({
        type: "message.created",
        message: roomMessage(1, "@Alice 请查看这个结果", ["Alice"]),
      }),
    );
    expect(FakeNotification.instances.at(-1)?.title).toContain("提到了你");

    const notificationsBeforePlainMessage = FakeNotification.instances.length;
    act(() =>
      socket.serverEvent({
        type: "message.created",
        message: roomMessage(2, "没有提到任何人的普通消息", []),
      }),
    );
    expect(FakeNotification.instances).toHaveLength(notificationsBeforePlainMessage);

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    await user.click(settingsTrigger);
    const reopenedSettings = screen.getByRole("dialog", { name: "偏好设置" });
    await user.click(within(reopenedSettings).getByRole("tab", { name: /^通知/ }));
    await user.click(within(reopenedSettings).getByRole("radio", { name: /^当前房间任意消息/ }));
    await waitFor(() => expect(localStorage.getItem("superhive.notify-messages")).toBe("all"));
    await user.keyboard("{Escape}");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    act(() =>
      socket.serverEvent({
        type: "message.created",
        message: roomMessage(3, "任意消息也会通知", []),
      }),
    );
    expect(FakeNotification.instances.at(-1)?.title).toBe("backend-agent · # general");
    expect(FakeNotification.instances.at(-1)?.options?.body).toBe("任意消息也会通知");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });

    fireEvent.change(composer, { target: { value: "Enter 发送" } });
    fireEvent.keyDown(composer, { key: "Enter", code: "Enter" });
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({
      type: "message.send",
      content: "Enter 发送",
    });

    const agentDialogTrigger = screen.getByRole("button", { name: "接入 Agent" });
    await user.click(agentDialogTrigger);
    const agentDialog = screen.getByRole("dialog", { name: "把 Agent 接入 Hive" });
    expect(agentDialog).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "关闭" }));
    // 不替人默认选一个：选之前「下一步」不能点
    expect(screen.getByRole("radio", { name: /Codex/ }).getAttribute("aria-checked")).toBe("false");
    expect((screen.getByRole("button", { name: "下一步" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.queryByRole("radio", { name: /^只读/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "复制命令" })).toBeNull();

    const commandText = () =>
      screen.getByText((_, element) => Boolean(element?.matches(".command code"))).textContent;
    const nextStep = () => user.click(screen.getByRole("button", { name: "下一步" }));
    expect(
      within(screen.getByRole("list", { name: "接入步骤" })).getAllByRole("listitem"),
    ).toHaveLength(2);

    // 点 Agent 只是选中，不自动跳步；点「下一步」才到第 2 步，默认完全访问
    await user.click(screen.getByRole("radio", { name: /Claude Code/ }));
    expect(screen.queryByRole("heading", { name: /允许 Claude Code 在本机做什么/ })).toBeNull();
    await nextStep();
    expect(screen.getByRole("heading", { name: /允许 Claude Code 在本机做什么/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /^完全访问/ }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: "复制命令，到终端运行" }),
    );
    expect(commandText()).toContain("--provider claude");
    expect(commandText()).not.toContain("--room-persona");
    await user.type(screen.getByRole("textbox", { name: "身份" }), "测试工程师");
    expect(commandText()).toContain("--room-persona=general:");
    // 还没启动、也没复制命令：不出现「完成」，免得点了什么也没发生
    expect(screen.queryByRole("button", { name: "完成" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "复制命令" }));
    expect(screen.getByRole("button", { name: "完成" })).toBeTruthy();
    expect(await navigator.clipboard.readText()).toContain("npx --yes superhive@latest join");
    expect(await navigator.clipboard.readText()).toContain("--name Alice-claude");
    expect(await navigator.clipboard.readText()).toBe(commandText());
    expect(await navigator.clipboard.readText()).toContain("--access full --cwd .");
    expect(screen.getByRole("button", { name: "已复制到剪贴板" })).toBeTruthy();

    // 最后一步直接切换权限，旧命令已经复制的状态随之清除。
    await user.click(screen.getByRole("radio", { name: /^只读/ }));
    expect(screen.queryByRole("button", { name: "完成" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "复制命令" }));
    expect(await navigator.clipboard.readText()).toContain("--access read-only");

    // 换回工作区档时，命令立即更新。
    await user.click(screen.getByRole("radio", { name: /^工作区/ }));
    expect(screen.getByRole("radio", { name: /^工作区/ }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(commandText()).toContain("--access workspace --cwd .");

    await user.click(screen.getByRole("button", { name: "返回第 1 步：选择 Agent" }));
    await user.click(screen.getByRole("radio", { name: /GitHub Copilot/ }));
    await nextStep();
    await user.click(screen.getByRole("button", { name: "复制命令" }));
    expect(await navigator.clipboard.readText()).toContain(
      "--provider copilot --server http://10.0.0.8:8787",
    );
    expect(await navigator.clipboard.readText()).toContain("--name Alice-copilot");
    expect(await navigator.clipboard.readText()).not.toContain("--room-persona");

    await user.click(screen.getByRole("button", { name: "返回第 1 步：选择 Agent" }));
    const copilotRadio = screen.getByRole("radio", { name: /GitHub Copilot/ });
    copilotRadio.focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: /OpenCode/ }));
    expect(screen.getByRole("radio", { name: /OpenCode/ }).getAttribute("aria-checked")).toBe(
      "true",
    );
    // 方向键只是选中，不跳步
    expect(screen.getByRole("heading", { name: "选择要接入的 Agent" })).toBeTruthy();
    await nextStep();
    await user.click(screen.getByRole("button", { name: "复制命令" }));
    expect(await navigator.clipboard.readText()).toContain("--provider opencode ");
    expect(await navigator.clipboard.readText()).toContain("--name Alice-opencode");

    // omp 的工作区档无法把写入限制在当前目录，需要明确提示
    await user.click(screen.getByRole("button", { name: "返回第 1 步：选择 Agent" }));
    await user.click(screen.getByRole("radio", { name: /omp/ }));
    await nextStep();
    await user.click(screen.getByRole("radio", { name: /^工作区/ }));
    expect(screen.getByText(/omp 不会把文件写入限制在当前目录内/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "复制命令" }));
    expect(await navigator.clipboard.readText()).toContain("--provider omp ");
    expect(await navigator.clipboard.readText()).toContain("--access workspace --cwd .");

    await user.click(screen.getByRole("button", { name: "返回第 1 步：选择 Agent" }));
    await user.click(screen.getByRole("radio", { name: /Hermes Agent/ }));
    await nextStep();
    expect(screen.queryByRole("button", { name: "复制命令" })).toBeNull();
    expect(screen.getByText(/这个运行时不支持只读限制/)).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: /^工作区/ }));
    expect(commandText()).toContain("--access workspace --cwd .");
    await user.click(screen.getByRole("button", { name: "上一步" }));
    await user.click(screen.getByRole("radio", { name: /OpenClaw/ }));
    await nextStep();
    await user.click(screen.getByRole("button", { name: "复制命令" }));
    expect(await navigator.clipboard.readText()).toContain("--name Alice-openclaw");
    expect(await navigator.clipboard.readText()).toContain("--openclaw-configure-mcp");

    await user.click(screen.getByRole("button", { name: "完成" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(agentDialogTrigger);

    // 再打开时重新选 Agent
    await user.click(agentDialogTrigger);
    expect(screen.getByRole("radio", { name: /OpenClaw/ }).getAttribute("aria-checked")).toBe(
      "false",
    );
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(agentDialogTrigger);

    await user.type(composer, "@");
    const mentionListbox = await screen.findByRole("listbox");
    expect(within(mentionListbox).getByText("@backend-agent")).toBeTruthy();
    expect(within(mentionListbox).getByText("@frontend-agent")).toBeTruthy();
    expect(within(mentionListbox).queryByText("@Alice")).toBeNull();

    await user.keyboard("{ArrowDown}{Enter}");
    expect((composer as HTMLTextAreaElement).value).toBe("@frontend-agent ");
    expect(screen.queryByRole("listbox")).toBeNull();

    await user.clear(composer);
    await user.type(composer, "ask @back");
    expect(screen.getByText("@backend-agent")).toBeTruthy();
    expect(screen.queryByText("@frontend-agent")).toBeNull();
    await user.keyboard("{Tab}");
    expect((composer as HTMLTextAreaElement).value).toBe("ask @backend-agent ");

    await user.clear(composer);
    await user.type(composer, "你好");
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({
      type: "message.send",
      content: "你好",
      clientMessageId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
    });
  });

  it("restores the saved username after refresh and only clears it on explicit logout", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "SavedUser");
    render(<App />);

    expect(screen.queryByText("进入 SuperHive")).toBeNull();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    expect(JSON.parse(socket.sent[0]!)).toMatchObject({
      type: "participant.join",
      username: "SavedUser",
    });

    act(() =>
      socket.serverEvent({
        type: "error",
        code: "USERNAME_TAKEN",
        message: "This username is already online in the room.",
      }),
    );
    expect(localStorage.getItem("superhive.username")).toBe("SavedUser");
    expect(screen.getByText(/已被同名 Agent 或其他身份占用/)).toBeTruthy();
    expect(FakeWebSocket.instances).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "用户菜单" }));
    await user.click(screen.getByRole("menuitem", { name: /退出/ }));
    expect(localStorage.getItem("superhive.username")).toBeNull();
    expect(screen.getByText("进入 SuperHive")).toBeTruthy();
  });

  it("focuses the username field and explains invalid names inline before joining", async () => {
    const user = userEvent.setup();
    render(<App />);

    const input = screen.getByLabelText<HTMLInputElement>("你的用户名");
    expect(document.activeElement).toBe(input);
    // 左栏的演示房间是装饰，读屏跳过
    expect(document.querySelector(".showcase")?.getAttribute("aria-hidden")).toBe("true");

    await user.click(screen.getByRole("button", { name: /进入聊天室/ }));
    expect(screen.getByRole("alert").textContent).toBe("先输入一个名字。");
    expect(input.getAttribute("aria-invalid")).toBe("true");

    await user.type(input, "rong ding!");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("alert").textContent).toBe("只能用中英文、数字、点、下划线与连字符。");
    expect(FakeWebSocket.instances).toHaveLength(0);

    await user.clear(input);
    await user.type(input, "荣顶{Enter}");
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    expect(localStorage.getItem("superhive.username")).toBe("荣顶");
  });

  it("lets the join button be pressed again when the login page stays up", () => {
    vi.useFakeTimers();
    try {
      const onJoin = vi.fn();
      render(<LoginDialog reduceMotion onJoin={onJoin} />);
      const input = screen.getByLabelText("你的用户名");
      fireEvent.change(input, { target: { value: "荣顶" } });
      fireEvent.submit(input.closest("form")!);
      const button = screen.getByRole("button", { name: /正在进入/ });
      expect(button.hasAttribute("disabled")).toBe(true);
      // 加载中再提交不会重复进入
      fireEvent.submit(input.closest("form")!);
      expect(onJoin).toHaveBeenCalledTimes(1);

      act(() => vi.advanceTimersByTime(4_000));
      expect(screen.getByRole("button", { name: /进入聊天室/ }).hasAttribute("disabled")).toBe(
        false,
      );

      onJoin.mockImplementationOnce(() => {
        throw new Error("boom");
      });
      fireEvent.submit(input.closest("form")!);
      expect(screen.getByRole("alert").textContent).toBe("没能进入，请再试一次。");
      expect(screen.getByRole("button", { name: /进入聊天室/ }).hasAttribute("disabled")).toBe(
        false,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  async function renderWorktreeSettings() {
    const user = userEvent.setup();
    localApi.enabled = true;
    localApi.cleanupBatch = { id: "00000000-0000-4000-8000-000000000093", count: 2 };
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );
    const roomsPanel = screen.getByLabelText("房间列表");
    await waitFor(() => expect(within(roomsPanel).getByText("# frontend")).toBeTruthy());
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: { ...roomSummary("general"), workspace: "/repo/web", branch: "main" },
      }),
    );
    await waitFor(() =>
      expect(localApi.requests.some((request) => request.url.endsWith("/api/local/session"))).toBe(
        true,
      ),
    );
    return { user, socket };
  }

  const cleanupSettingsRequests = (roomId: string) =>
    localApi.requests.filter((item) =>
      item.url.endsWith(`/api/local/worktrees/${roomId}/settings`),
    );

  it.each(["读取", "开关", "保存"])(
    "漏收重建事件后，%s 发现已换房间时停用旧草稿的整个表单",
    async (path) => {
      const { user } = await renderWorktreeSettings();
      await user.click(screen.getByRole("button", { name: "管理房间 general" }));
      const dialog = screen.getByRole("dialog", { name: "房间设置 · # general" });
      const checkbox = within(dialog).getByRole("checkbox", { name: /自动清理已合入/ });
      await waitFor(() => expect(checkbox).toHaveProperty("disabled", false));
      const save = within(dialog).getByRole("button", { name: "保存" });
      fireEvent.change(within(dialog).getByLabelText(/显示名称/), { target: { value: "旧草稿" } });
      const original = globalThis.fetch;
      const patches: unknown[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/rooms/general") && init?.method === "PATCH") {
          patches.push(JSON.parse(String(init.body)));
          return jsonResponse({ code: "ROOM_CHANGED" }, 409);
        }
        if (url.endsWith("/api/local/worktrees/general/settings")) {
          return jsonResponse({ code: "ROOM_CHANGED" }, 409);
        }
        if (url.endsWith("/api/local/worktrees/general?notice=1")) {
          return jsonResponse({ roomCreatedAt: "2026-12-27T00:00:00.000Z", autoCleanup: false });
        }
        return original(input, init);
      });
      if (path === "开关") {
        await user.click(checkbox);
        await user.click(screen.getByRole("button", { name: "开启" }));
      } else if (path === "保存") {
        await user.click(save);
      } else {
        fireEvent(document, new Event("visibilitychange"));
      }
      await waitFor(() => expect(dialog.querySelector("form")!.hasAttribute("inert")).toBe(true));
      expect(save).toHaveProperty("disabled", true);
      expect(checkbox).toHaveProperty("disabled", true);
      expect(dialog.querySelector("header")?.textContent).toContain("原房间已删除或重建");
      fireEvent.submit(dialog.querySelector("form")!);
      if (path === "保存") {
        expect(patches).toMatchObject([
          { name: "旧草稿", expectedCreatedAt: roomSummary("general").createdAt },
        ]);
      } else expect(patches).toHaveLength(0);
    },
  );

  it.each(["归档白板并清空", "只清空聊天", "删除"])(
    "旧弹窗的%s带上房间创建时间，服务端说原房间变了就停用弹窗，不动列表里的新房间",
    async (action) => {
      const { user } = await renderWorktreeSettings();
      await user.click(screen.getByRole("button", { name: "管理房间 frontend" }));
      const dialog = screen.getByRole("dialog", { name: "房间设置 · # frontend" });
      const original = globalThis.fetch;
      const sent: unknown[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/local/rooms/frontend/delete-preview"))
          return jsonResponse({
            counts: { messages: 1 },
            active: 0,
            worktrees: { moved: 0, released: 0 },
            imConnections: { count: 0 },
          });
        if (/\/api\/local\/rooms\/frontend\/(clear|delete)$/.test(url)) {
          sent.push(JSON.parse(String(init!.body)));
          return jsonResponse({ code: "ROOM_CHANGED" }, 409);
        }
        return original(input, init);
      });
      const trigger = action === "删除" ? "删除房间" : "清空房间";
      await waitFor(() =>
        expect(within(dialog).getByRole("button", { name: trigger })).toHaveProperty(
          "disabled",
          false,
        ),
      );
      await user.click(within(dialog).getByRole("button", { name: trigger }));
      if (action === "只清空聊天")
        await user.click(within(dialog).getByRole("checkbox", { name: /同时归档当前白板/ }));
      if (action === "删除")
        await user.type(within(dialog).getByLabelText("输入房间名「frontend」确认"), "frontend");
      const confirm = within(dialog).getByRole("button", {
        name: action === "删除" ? "彻底删除" : "确认清空",
      });
      await waitFor(() => expect(confirm).toHaveProperty("disabled", false));
      await user.click(confirm);
      await waitFor(() => expect(dialog.querySelector("form")!.hasAttribute("inert")).toBe(true));
      expect(dialog.querySelector("header")?.textContent).toContain("原房间已删除或重建");
      expect(sent).toMatchObject([
        { username: "Alice", expectedCreatedAt: roomSummary("frontend").createdAt },
      ]);
      expect(within(screen.getByLabelText("房间列表")).getByText("# frontend")).toBeTruthy();
    },
  );

  it("展开删除确认时房间已被重建：不显示新房间的数，停用弹窗", async () => {
    const { user } = await renderWorktreeSettings();
    await user.click(screen.getByRole("button", { name: "管理房间 frontend" }));
    const dialog = screen.getByRole("dialog", { name: "房间设置 · # frontend" });
    const original = globalThis.fetch;
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (!url.pathname.endsWith("/frontend/delete-preview")) return original(input, init);
      asked.push(url.searchParams.get("expectedCreatedAt") ?? "");
      return jsonResponse({ code: "ROOM_CHANGED" }, 409);
    });
    const trigger = within(dialog).getByRole("button", { name: "删除房间" });
    await waitFor(() => expect(trigger).toHaveProperty("disabled", false));
    await user.click(trigger);
    await waitFor(() => expect(dialog.querySelector("form")!.hasAttribute("inert")).toBe(true));
    expect(dialog.querySelector("header")?.textContent).toContain("原房间已删除或重建");
    expect(asked).toEqual([roomSummary("frontend").createdAt]);
  });

  it.each([true, false])(
    "保存自动清理为 %s 后顶栏回读失败，重试开关时一起更新提醒",
    async (enable) => {
      const { user } = await renderWorktreeSettings();
      await user.click(screen.getByRole("button", { name: "管理房间 general" }));
      const dialog = screen.getByRole("dialog", { name: "房间设置 · # general" });
      const checkbox = within(dialog).getByRole("checkbox", { name: /自动清理已合入/ });
      const turnOn = async () => {
        await user.click(checkbox);
        await user.click(screen.getByRole("button", { name: "开启" }));
      };
      await waitFor(() => expect(checkbox).toHaveProperty("disabled", false));
      if (!enable) {
        await turnOn();
        await waitFor(() => expect(checkbox).toHaveProperty("checked", true));
      }
      const original = globalThis.fetch;
      let offline = true;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        if (offline && String(input).endsWith("/api/local/worktrees/general?notice=1"))
          return jsonResponse({ error: "回读失败" }, 503);
        return original(input, init);
      });
      if (enable) await turnOn();
      else await user.click(checkbox);
      const retry = await within(dialog).findByRole("button", { name: "重试" });
      expect(checkbox).toHaveProperty("disabled", true);
      expect(screen.queryByText("清理这批目录")).toBeNull();
      offline = false;
      await user.click(retry);
      await waitFor(() => expect(checkbox).toHaveProperty("disabled", false));
      expect(checkbox).toHaveProperty("checked", enable);
      expect(screen.queryByText("清理这批目录") !== null).toBe(!enable);
      expect(cleanupSettingsRequests("general")).toHaveLength(enable ? 1 : 2);
    },
  );

  it.each([false, true])(
    "归档途中关掉弹窗，完成后仍离开这个房间（已经去了别的房间：%s）",
    async (moved) => {
      const { user, socket } = await renderWorktreeSettings();
      // jsdom 没有 scrollTo：切房恢复滚动位置时会调它
      document.querySelector<HTMLElement>(".message-list")!.scrollTo = vi.fn();
      act(() => socket.serverEvent({ type: "rooms.changed", room: roomSummary("docs") }));
      const roomsPanel = screen.getByLabelText("房间列表");
      await user.click(within(roomsPanel).getByText("# frontend"));
      await waitFor(() => expect(location.hash).toBe("#frontend"));
      await user.click(screen.getByRole("button", { name: "管理房间 frontend" }));
      const dialog = screen.getByRole("dialog", { name: "房间设置 · # frontend" });
      const original = globalThis.fetch;
      let finish!: (response: Response) => void;
      vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith("/api/rooms/frontend") && init?.method === "PATCH"
          ? new Promise<Response>((resolve) => (finish = resolve))
          : original(input, init),
      );
      await user.click(within(dialog).getByRole("button", { name: "归档房间" }));
      await user.click(within(dialog).getByRole("button", { name: "确认归档" }));
      await waitFor(() => expect(finish).toBeTypeOf("function"));
      await user.keyboard("{Escape}");
      await waitFor(() => expect(dialog.isConnected).toBe(false));
      if (moved) {
        await user.click(within(roomsPanel).getByText("# docs"));
        await waitFor(() => expect(location.hash).toBe("#docs"));
      }
      await act(async () =>
        finish(
          jsonResponse({
            room: roomSummary("frontend", { archivedAt: "2026-12-29T00:00:00.000Z" }),
          }),
        ),
      );
      await waitFor(() => expect(location.hash).toBe(moved ? "#docs" : "#general"));
    },
  );

  it.each([200, 409])("旧表单保存迟到的 %s 回执不关闭或禁用新房间草稿", async (status) => {
    const { user, socket } = await renderWorktreeSettings();
    const open = async () => {
      await user.click(screen.getByRole("button", { name: "管理房间 frontend" }));
      return screen.getByRole("dialog", { name: "房间设置 · # frontend" });
    };
    const old = await open();
    const original = globalThis.fetch;
    let reply!: (result: Response) => void;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/api/rooms/frontend") && init?.method === "PATCH"
        ? new Promise<Response>((resolve) => {
            reply = resolve;
          })
        : original(input, init),
    );
    await user.click(within(old).getByRole("button", { name: "保存" }));
    expect(reply).toBeDefined();
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: roomSummary("frontend", { createdAt: "2026-12-28T00:00:00.000Z" }),
      }),
    );
    expect(old.isConnected).toBe(false);
    const latest = await open();
    fireEvent.change(within(latest).getByLabelText(/显示名称/), { target: { value: "新草稿" } });
    await act(async () =>
      reply(
        status === 409
          ? jsonResponse({ code: "ROOM_CHANGED" }, 409)
          : jsonResponse({ room: roomSummary("frontend") }),
      ),
    );
    expect(latest.isConnected).toBe(true);
    expect(within(latest).getByLabelText(/显示名称/)).toHaveProperty("value", "新草稿");
    expect(within(latest).getByRole("button", { name: "保存" })).toHaveProperty("disabled", false);
  });

  it("长按 Esc 只取消开关确认，再次按下才关闭房间设置", async () => {
    const { user } = await renderWorktreeSettings();
    await user.click(screen.getByRole("button", { name: "管理房间 general" }));
    const dialog = screen.getByRole("dialog", { name: "房间设置 · # general" });
    const checkbox = within(dialog).getByRole("checkbox", { name: /自动清理已合入/ });
    await waitFor(() => expect(checkbox).toHaveProperty("disabled", false));
    await user.click(checkbox);
    await user.keyboard("{Escape}");
    fireEvent.keyDown(window, { key: "Escape", repeat: true });
    expect(dialog.isConnected).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(dialog.isConnected).toBe(false);
  });

  it("房主从房间设置和任务目录管理同一个自动清理开关，清单只放在任务目录面板", async () => {
    const { user } = await renderWorktreeSettings();
    const toggle = await screen.findByRole("button", { name: /^main/ });
    await user.click(toggle);
    await user.click(await screen.findByRole("button", { name: "管理任务目录" }));
    const sheet = await screen.findByRole("dialog", { name: "任务目录" });
    expect(within(sheet).getByRole("checkbox", { name: /自动清理已合入的任务目录/ })).toBeTruthy();
    expect(
      localApi.requests.some((request) => request.url.includes("/api/local/worktrees/general")),
    ).toBe(true);
    await user.click(within(sheet).getByRole("button", { name: "关闭任务目录面板" }));
    expect(screen.queryByRole("dialog", { name: "任务目录" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(toggle));

    // 打开「产物」时任务目录面板让位：大面板同时只开一个
    await user.click(toggle);
    await user.click(await screen.findByRole("button", { name: "管理任务目录" }));
    await screen.findByRole("dialog", { name: "任务目录" });
    const artifacts = screen.getByRole("button", { name: /^产物/ });
    await user.click(artifacts);
    expect(screen.queryByRole("dialog", { name: "任务目录" })).toBeNull();
    await user.click(artifacts);

    await user.click(screen.getByRole("button", { name: "管理房间 general" }));
    const dialog = screen.getByRole("dialog", { name: "房间设置 · # general" });
    const checkbox = within(dialog).getByRole("checkbox", { name: /自动清理已合入的任务目录/ });
    await waitFor(() => expect(checkbox).toHaveProperty("disabled", false));
    expect(within(dialog).queryByText("清理选中（0）")).toBeNull();
    expect(screen.getByText("清理这批目录")).toBeTruthy();
    await user.click(checkbox);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "确认开启自动清理" })).toBeNull();
    expect(document.activeElement).toBe(checkbox);
    await user.click(checkbox);
    await user.click(screen.getByRole("button", { name: "开启" }));
    await waitFor(() => expect(checkbox).toHaveProperty("checked", true));
    const expectedCreatedAt = roomSummary("general").createdAt;
    expect(cleanupSettingsRequests("general")).toMatchObject([
      { method: "PUT", body: { autoCleanup: true, expectedCreatedAt } },
    ]);
    await waitFor(() => expect(screen.queryByText("清理这批目录")).toBeNull());
    await user.click(within(dialog).getByRole("button", { name: "关闭" }));
    await user.click(toggle);
    await user.click(await screen.findByRole("button", { name: "管理任务目录" }));
    const reopened = await screen.findByRole("dialog", { name: "任务目录" });
    const panelCheckbox = within(reopened).getByRole("checkbox", { name: /自动清理/ });
    await waitFor(() => expect(panelCheckbox).toHaveProperty("checked", true));
    await user.click(panelCheckbox);
    await screen.findByText("清理这批目录");
    expect(cleanupSettingsRequests("general")).toMatchObject([
      { method: "PUT", body: { autoCleanup: true, expectedCreatedAt } },
      { method: "PUT", body: { autoCleanup: false, expectedCreatedAt } },
    ]);
  });

  it.each(["room.deleted", "rooms.changed"])(
    "停在 general 时收到 %s，关闭旧 frontend 的设置和自动清理确认，重新打开只写新房间",
    async (event) => {
      const { user, socket } = await renderWorktreeSettings();
      const openConfirmation = async () => {
        await user.click(screen.getByRole("button", { name: "管理房间 frontend" }));
        const dialog = screen.getByRole("dialog", { name: "房间设置 · # frontend" });
        const checkbox = within(dialog).getByRole("checkbox", { name: /自动清理已合入的任务目录/ });
        await waitFor(() => expect(checkbox).toHaveProperty("disabled", false));
        await user.click(checkbox);
        return screen.getByRole("dialog", { name: "确认开启自动清理" });
      };
      const oldConfirmation = await openConfirmation();
      // 同一房间的普通更新不应打断确认。
      act(() =>
        socket.serverEvent({
          type: "rooms.changed",
          room: roomSummary("frontend", { onlineCount: 2 }),
        }),
      );
      expect(screen.getByRole("dialog", { name: "确认开启自动清理" })).toBe(oldConfirmation);
      const expectedCreatedAt = "2026-12-01T01:00:00.000Z";
      const recreate = () =>
        socket.serverEvent({
          type: "rooms.changed",
          room: roomSummary("frontend", { createdAt: expectedCreatedAt, workspace: "/new" }),
        });
      if (event === "room.deleted") {
        act(() =>
          socket.serverEvent({
            type: "room.deleted",
            roomId: "frontend",
            fallbackRoomId: "general",
          }),
        );
      } else {
        act(recreate);
      }
      expect(screen.queryByRole("dialog", { name: "确认开启自动清理" })).toBeNull();
      expect(screen.queryByRole("dialog", { name: "房间设置 · # frontend" })).toBeNull();
      expect(cleanupSettingsRequests("frontend")).toHaveLength(0);
      if (event === "room.deleted") act(recreate);
      const confirmation = await openConfirmation();
      await user.click(within(confirmation).getByRole("button", { name: "开启" }));
      expect(cleanupSettingsRequests("frontend")).toMatchObject([
        { method: "PUT", body: { autoCleanup: true, expectedCreatedAt } },
      ]);
      expect(cleanupSettingsRequests("general")).toHaveLength(0);
    },
  );

  it.each(["开启", "关闭"])(
    "保存自动清理后（%s），其他房间的清理事件不影响当前房间顶栏提醒的回读",
    async (action) => {
      const { user, socket } = await renderWorktreeSettings();
      await user.click(screen.getByRole("button", { name: "管理房间 general" }));
      const checkbox = screen.getByRole("checkbox", { name: /自动清理已合入的任务目录/ });
      await waitFor(() => expect(checkbox).toHaveProperty("disabled", false));
      const enable = async () => {
        await user.click(checkbox);
        await user.click(screen.getByRole("button", { name: "开启" }));
      };
      const hasNotice = () => screen.queryByText("清理这批目录") !== null;
      const enabling = action === "开启";
      if (!enabling) {
        await enable();
        await waitFor(() => expect(checkbox).toHaveProperty("checked", true));
        await waitFor(() => expect(hasNotice()).toBe(false));
      }
      const original = globalThis.fetch;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let waiting = false;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await original(input, init);
        if (
          String(input).endsWith("/api/local/worktrees/general?notice=1") &&
          cleanupSettingsRequests("general").length === (enabling ? 1 : 2)
        ) {
          waiting = true;
          await gate;
        }
        return response;
      });
      if (enabling) await enable();
      else await user.click(checkbox);
      await waitFor(() => expect(waiting).toBe(true));
      expect(hasNotice()).toBe(enabling);
      act(() =>
        socket.serverEvent({
          type: "worktree.cleanup",
          roomId: "frontend",
          batchId: "00000000-0000-4000-8000-000000000094",
          count: 3,
          state: "available",
          automatic: false,
        }),
      );
      release();
      await waitFor(() => expect(checkbox).toHaveProperty("disabled", false));
      expect(checkbox).toHaveProperty("checked", enabling);
      await waitFor(() => expect(hasNotice()).toBe(!enabling));
    },
  );

  it.each(["新建", "同 ID 重建", "漏收删除后重建"])(
    "重连期间%s房间，迟到的旧列表不关闭有效设置或丢失草稿",
    async (change) => {
      const { user, socket } = await renderWorktreeSettings();
      const original = globalThis.fetch;
      let release!: (response: Response) => void;
      vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith("/api/rooms?includeArchived=true")
          ? new Promise<Response>((resolve) => (release = resolve))
          : original(input, init),
      );
      const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self],
          messages: [],
          latestSeq: 0,
        }),
      );
      expect(release).toBeDefined();
      const id = change === "新建" ? "dev" : "frontend";
      if (change === "同 ID 重建")
        act(() =>
          socket.serverEvent({ type: "room.deleted", roomId: id, fallbackRoomId: "general" }),
        );
      const room = roomSummary(id, { createdAt: "2026-12-01T01:00:00.000Z", workspace: "/new" });
      act(() => socket.serverEvent({ type: "rooms.changed", room }));
      await user.click(screen.getByRole("button", { name: `管理房间 ${id}` }));
      const dialog = screen.getByRole("dialog", { name: `房间设置 · # ${id}` });
      fireEvent.change(within(dialog).getByLabelText(/显示名称/), { target: { value: "草稿" } });
      await user.click(within(dialog).getByRole("button", { name: "手动输入路径" }));
      fireEvent.change(within(dialog).getByRole("textbox", { name: "工作区" }), {
        target: { value: "/draft" },
      });
      await act(async () =>
        release(jsonResponse({ rooms: ["general", "frontend", "other"].map(pinnedSummary) })),
      );
      // 未变化的其他房间仍要从重连列表中加载。
      expect(screen.getByRole("button", { name: "管理房间 other" })).toBeTruthy();
      expect(dialog.isConnected).toBe(true);
      expect(within(dialog).getByLabelText(/显示名称/)).toHaveProperty("value", "草稿");
      expect(within(dialog).getByRole("textbox", { name: "工作区" })).toHaveProperty(
        "value",
        "/draft",
      );
      expect(cleanupSettingsRequests(id)).toHaveLength(0);
    },
  );

  it("再次选择当前房间时也关闭手机房间列表，并把焦点还给入口", async () => {
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    const trigger = await screen.findByRole("button", { name: "打开房间列表" });
    fireEvent.click(trigger);
    const panel = screen.getByLabelText("房间列表");
    expect(panel.classList.contains("mobile-open")).toBe(true);
    const go = within(panel).getByRole("button", { name: "跳转到房间、Agent 或任务" });
    go.focus();
    fireEvent.click(go);
    const input = await screen.findByRole("combobox", { name: "跳转到房间、Agent 或任务" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("combobox", { name: "跳转到房间、Agent 或任务" })).toBeNull();
    expect(panel.classList.contains("mobile-open")).toBe(true);
    expect(document.activeElement).toBe(go);
    fireEvent.click(await within(panel).findByText("# general"));
    expect(panel.classList.contains("mobile-open")).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("shows the latest workspace branch and online count in the room tooltip", async () => {
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );
    const roomsPanel = screen.getByLabelText("房间列表");
    await waitFor(() => expect(within(roomsPanel).getByText("# frontend")).toBeTruthy());
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: { ...roomSummary("frontend"), workspace: "/repo/web", branch: "feat/sidebar" },
      }),
    );
    const room = within(roomsPanel).getByText("# frontend").closest("button")!;
    const description = () =>
      document.getElementById(room.getAttribute("aria-describedby")!)?.textContent;
    expect(description()).toContain("feat/sidebar");
    expect(description()).toContain("0 在线");
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: { ...roomSummary("frontend"), workspace: "/repo/web", branch: "main" },
      }),
    );
    expect(description()).not.toContain("feat/sidebar");
    expect(description()).toContain("main");
  });

  it("房主看自己的房间：把工作区清空了、Agent 还没换过去照常挂「工作区待生效」，跟上了就不挂（mac-book #1782）", async () => {
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const helper = {
      ...participant("00000000-0000-4000-8000-000000000002", "helper", "agent"),
      workspace: { cwd: "/repo/web", roomWorkspace: "/repo/web" },
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, helper],
        messages: [],
        latestSeq: 0,
      }),
    );
    // 房间列表里 general 没有工作区：房主清空了，helper 还在 /repo/web
    const badge = await screen.findByText("工作区待生效");
    expect(badge.getAttribute("aria-label")).toBe(
      "房间已不再设工作区，helper 空闲后生效；现在仍在 /repo/web",
    );
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: { ...roomSummary("general"), workspace: "/repo/web" },
      }),
    );
    await waitFor(() => expect(screen.queryByText("工作区待生效")).toBeNull());
  });

  it("marks the room's lead agent and says plain messages go to it", async () => {
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    // 正常跟随工作区的 Agent：名字后面不挂任何标签（以前会挂「目录」）
    const helper = {
      ...participant("00000000-0000-4000-8000-000000000002", "helper", "agent"),
      workspace: { cwd: "/code/proj" },
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, helper],
        messages: [],
        latestSeq: 0,
      }),
    );
    const roomsPanel = screen.getByLabelText("房间列表");
    await waitFor(() => expect(within(roomsPanel).getByText("# frontend")).toBeTruthy());
    expect(screen.queryByText("主")).toBeNull();
    expect(screen.queryByText("目录")).toBeNull();
    expect(document.querySelector(".member-badge")).toBeNull();
    expect(screen.getByPlaceholderText("发消息到 #general，输入 @ 提及成员…")).toBeTruthy();
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: { ...roomSummary("general"), leadAgent: "helper" },
      }),
    );
    await waitFor(() => expect(screen.getByText("主")).toBeTruthy());
    // 「主」弱化成灰字，不是标签
    expect(screen.getByText("主").className).toBe("member-lead-mark");
    expect(
      screen.getByPlaceholderText("发消息到 #general，不 @ 时交给主 Agent helper…"),
    ).toBeTruthy();
  });

  it("opens right-click menus on rooms and members with common actions", async () => {
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const helper = participant("00000000-0000-4000-8000-000000000002", "helper", "agent");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, helper],
        messages: [],
        latestSeq: 0,
      }),
    );
    const roomsPanel = screen.getByLabelText("房间列表");
    const general = await within(roomsPanel).findByText("# general");
    const names = () =>
      [...roomsPanel.querySelectorAll(".room-item-name")].map((item) => item.textContent);
    // 都没有消息：按创建时间，后建的 frontend 在上
    await waitFor(() => expect(names()).toEqual(["# frontend", "# general"]));

    fireEvent.contextMenu(general, { clientX: 40, clientY: 80 });
    let roomMenu = screen.getByRole("menu", { name: "# general" });
    expect(within(roomMenu).getByRole("menuitem", { name: "复制房间链接" })).toBeTruthy();
    // 没置顶的不能手动排
    expect(within(roomMenu).queryByRole("menuitem", { name: /上移/ })).toBeNull();
    fireEvent.click(within(roomMenu).getByRole("menuitem", { name: "置顶" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(names()).toEqual(["# general", "# frontend"]);
    const pinnedGroup = within(roomsPanel).getByRole("group", { name: "已置顶" });
    expect(within(pinnedGroup).getByText("# general")).toBeTruthy();
    expect(pinnedGroup.querySelector(".room-pinned-heading .room-item-pin")).toBeTruthy();
    // 置顶图钉统一放在「已置顶」分组头，单个房间行右侧不再重复挂图钉
    expect(pinnedGroup.querySelector(".room-item-main .room-item-pin")).toBeNull();
    await waitFor(() => expect(roomPins.requests).toEqual([["general"]]));

    fireEvent.contextMenu(within(roomsPanel).getByText("# general"), { clientX: 40, clientY: 80 });
    roomMenu = screen.getByRole("menu", { name: "# general" });
    expect(within(roomMenu).getByRole("menuitem", { name: "新建子会话" })).toBeTruthy();
    expect(within(roomMenu).getByRole("menuitem", { name: /上移/ })).toBeTruthy();
    fireEvent.click(within(roomMenu).getByRole("menuitem", { name: "取消置顶" }));
    expect(names()).toEqual(["# frontend", "# general"]);
    expect(within(roomsPanel).queryByRole("group", { name: "已置顶" })).toBeNull();
    await waitFor(() => expect(roomPins.requests).toEqual([["general"], []]));

    const memberRow = screen
      .getAllByText("helper")
      .map((node) => node.closest(".member-row"))
      .find(Boolean)!;
    fireEvent.contextMenu(memberRow, { clientX: 300, clientY: 200 });
    const memberMenu = screen.getByRole("menu", { name: "helper" });
    expect(within(memberMenu).getByRole("menuitem", { name: "查看 Agent 任务" })).toBeTruthy();
    // 第一项现在是「设为主 Agent」，@ 它要点那一项
    fireEvent.click(within(memberMenu).getByRole("menuitem", { name: "@ helper" }));
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toContain("@helper");
  });

  it("opens the room and member menus on touch: long-press a row, or tap its ⋯ button", async () => {
    localStorage.setItem("superhive.username", "Alice");
    // jsdom 没有 PointerEvent：用 MouseEvent 补一个带 pointerId / pointerType 的
    class TestPointerEvent extends MouseEvent {
      pointerId: number;
      pointerType: string;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 0;
        this.pointerType = init.pointerType ?? "mouse";
      }
    }
    vi.stubGlobal("PointerEvent", TestPointerEvent);
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const helper = participant("00000000-0000-4000-8000-000000000002", "helper", "agent");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, helper],
        messages: [],
        latestSeq: 0,
      }),
    );
    const roomsPanel = screen.getByLabelText("房间列表");
    const general = await within(roomsPanel).findByText("# general");

    // 手指按住不动 500ms：打开和右键同一份房间菜单，松手补来的 click 不会切到别的房间
    fireEvent.pointerDown(general, {
      pointerType: "touch",
      pointerId: 3,
      clientX: 40,
      clientY: 80,
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, LONG_PRESS_MS + 20)));
    fireEvent.pointerUp(general, { pointerType: "touch", pointerId: 3 });
    fireEvent.click(general);
    const roomMenu = screen.getByRole("menu", { name: "# general" });
    expect(within(roomMenu).getByRole("menuitem", { name: "复制房间链接" })).toBeTruthy();
    fireEvent.keyDown(roomMenu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    await act(() => new Promise((resolve) => setTimeout(resolve, 450)));

    // 鼠标按住不算长按
    fireEvent.pointerDown(general, {
      pointerType: "mouse",
      pointerId: 4,
      clientX: 40,
      clientY: 80,
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, LONG_PRESS_MS + 20)));
    fireEvent.pointerUp(general, { pointerType: "mouse", pointerId: 4 });
    expect(screen.queryByRole("menu")).toBeNull();

    // 看得见的入口：每行的「⋯」
    fireEvent.click(within(roomsPanel).getByRole("button", { name: "general 房间的更多操作" }));
    expect(screen.getByRole("menu", { name: "# general" })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "helper 的更多操作" }));
    const memberMenu = screen.getByRole("menu", { name: "helper" });
    expect(within(memberMenu).getByRole("menuitem", { name: "查看 Agent 任务" })).toBeTruthy();
  });

  async function renderRoomSessions(loadSource: boolean, withChildren = true) {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.send-shortcut", "enter");
    resetHardwareKeyboardForTest();
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const a = "00000000-0000-4000-8000-000000000011";
    const b = "00000000-0000-4000-8000-000000000012";
    const message = (seq: number, content: string, sessionId?: string): ChatMessage => ({
      id: "00000000-0000-4000-8000-00000000002" + seq,
      roomId: "general",
      seq,
      content,
      senderId: self.id,
      senderName: "Alice",
      senderType: "human",
      mentions: [],
      traceId: self.id,
      hopCount: 0,
      createdAt: self.joinedAt,
      ...(sessionId ? { sessionId } : {}),
    });
    const sessions = ["main", a, b].map((id, index) => ({
      id,
      title: ["", "设计稿", "发布包"][index]!,
      firstSeq: index + 1,
      latestSeq: index + 1,
      unreadSeq: index + 1,
      archived: false,
      ...(id === a
        ? { source: { messageId: message(1, "").id, seq: 1, senderName: "Alice" } }
        : {}),
    }));
    act(() => socket.open());
    await act(async () =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [
          ...(loadSource ? [message(1, "原始需求")] : []),
          ...(withChildren ? [message(2, "设计正文", a), message(3, "发布正文", b)] : []),
        ],
        latestSeq: withChildren ? 3 : 1,
      }),
    );
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: {
          ...roomSummary("general"),
          latestSeq: withChildren ? 3 : 1,
          sessions: withChildren ? sessions : undefined,
        },
      }),
    );
    // jsdom 没有布局和滚动实现。
    document.querySelector<HTMLElement>(".message-list")!.scrollTo = vi.fn();
    const list = () => document.querySelector(".message-list")!.shadowRoot!;
    const row = (title: string) =>
      [...document.querySelectorAll<HTMLButtonElement>(".session-branch .session-row")].find(
        (button) => button.textContent?.includes(title),
      )!;
    const composer = () => screen.getByLabelText<HTMLTextAreaElement>("消息");
    const draft = (value: string) => fireEvent.change(composer(), { target: { value } });
    return { socket, a, b, sessions, row, composer, draft, list, message };
  }

  it("展开后只高亮当前会话，右键和更多操作独立，主对话不冒泡到房间菜单", async () => {
    const { row, list, a } = await renderRoomSessions(true);
    const main = row("主对话");
    const item = row("设计稿");
    const room = item.closest(".room-item")!;
    const current = () => [...room.querySelectorAll('[aria-current="true"]')];
    expect(current()).toEqual([main]);
    expect(main.querySelector("svg")).toBeNull();
    fireEvent.click(item);
    expect(room.classList.contains("active")).toBe(false);
    expect(current()).toEqual([item]);
    expect(item.querySelector("svg")).toBeNull();
    for (const target of [
      main,
      main.closest(".session-branch")!,
      screen.getByText("查看全部会话"),
    ]) {
      fireEvent.contextMenu(target);
      expect(screen.queryByRole("menu")).toBeNull();
    }
    fireEvent.contextMenu(row("发布包"), { clientX: 128, clientY: 140 });
    const menu = screen.getByRole("menu", { name: "发布包" });
    expect(menu.textContent).not.toMatch(/清空房间|删除房间|管理房间/);
    expect(within(menu).getByText("删除子话题")).toBeTruthy();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(document.activeElement).toBe(row("发布包"));
    fireEvent.contextMenu(row("发布包"));
    expect(
      fireEvent(document.body, new MouseEvent("pointerdown", { bubbles: true, cancelable: true })),
    ).toBe(false);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(row("发布包"));
    expect(current()).toEqual([item]);
    expect(list().textContent).toContain("设计正文");
    const trigger = screen.getByLabelText("子话题「设计稿」的更多操作");
    const user = userEvent.setup();
    await user.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await user.click(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await user.click(trigger);
    fireEvent.pointerDown(document.body, { button: 0 });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await user.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "置顶" }));
    expect(JSON.parse(localStorage.getItem("superhive.session-pins")!)).toEqual([a]);
    expect(row("设计稿").querySelectorAll("svg")).toHaveLength(1);
    expect(row("设计稿").querySelector("svg.room-item-pin")).not.toBeNull();
    expect(document.activeElement).toBe(trigger);
    await user.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "取消置顶" }));
    expect(JSON.parse(localStorage.getItem("superhive.session-pins")!)).toEqual([]);
    await user.click(trigger);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Enter" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(current()).toEqual([item]);
    fireEvent.contextMenu(room.querySelector(".room-item-main")!);
    expect(screen.getByRole("menu").textContent).toMatch(/管理房间/);
  });

  it("桌面端宿主侧栏指令（superhive:session）与 hash 参数可直接切子会话或打开全部/新建会话", async () => {
    const { row, list, a, b } = await renderRoomSessions(true);
    // 宿主通过 window.__superhiveSession + superhive:session 直接切到子会话 a
    act(() => {
      (window as { __superhiveSession?: unknown }).__superhiveSession = {
        roomId: "general",
        sessionId: a,
      };
      window.dispatchEvent(new CustomEvent("superhive:session"));
    });
    expect(row("设计稿").getAttribute("aria-current")).toBe("true");
    expect(list().textContent).toContain("设计正文");

    // 宿主切回主对话
    act(() => {
      (window as { __superhiveSession?: unknown }).__superhiveSession = {
        roomId: "general",
        sessionId: "main",
      };
      window.dispatchEvent(new CustomEvent("superhive:session"));
    });
    expect(row("主对话").getAttribute("aria-current")).toBe("true");

    // 宿主打开「查看全部会话」弹窗
    act(() => {
      (window as { __superhiveSession?: unknown }).__superhiveSession = {
        roomId: "general",
        action: "all",
      };
      window.dispatchEvent(new CustomEvent("superhive:session"));
    });
    const dialog = screen.getByRole("dialog", { name: "general 的会话" });
    expect(dialog).toBeTruthy();
    fireEvent.keyDown(dialog, { key: "Escape" });

    // hashchange 带 ?session=b 直接切到子会话 b 并把 hash 清理回 #general
    act(() => {
      window.location.hash = `#general?session=${b}`;
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(row("发布包").getAttribute("aria-current")).toBe("true");
    expect(window.location.hash).toBe("#general");

    // 宿主请求切到已不存在的子会话时自动退回主对话
    act(() => {
      (window as { __superhiveSession?: unknown }).__superhiveSession = {
        roomId: "general",
        sessionId: "99999999-9999-4999-8999-999999999999",
      };
      window.dispatchEvent(new CustomEvent("superhive:session"));
    });
    expect(row("主对话").getAttribute("aria-current")).toBe("true");
  });

  it("删除子话题默认取消，确认只发送目标 ID，切换后的草稿不受迟到回复影响", async () => {
    const { row, socket, a, b, sessions, draft, composer, list } = await renderRoomSessions(true);
    fireEvent.click(row("设计稿"));
    draft("核对草稿");
    const trigger = screen.getByLabelText("子话题「发布包」的更多操作");
    const open = async () => {
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole("menuitem", { name: "删除子话题" }));
      const prompt = await screen.findByRole("alertdialog");
      expect(prompt.textContent).toContain("# general / 发布包");
      expect(document.activeElement).toBe(within(prompt).getByText("取消").closest("button"));
      return prompt;
    };
    const sent = () =>
      vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === "DELETE");
    const cancel = await open();
    fireEvent.keyDown(cancel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(document.activeElement).toBe(trigger);
    expect(sent()).toHaveLength(0);
    const confirm = await open();
    let resolve!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(
      new Promise<Response>((done) => {
        resolve = done;
      }),
    );
    fireEvent.click(within(confirm).getByRole("button", { name: "删除子话题" }));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(String(sent()[0]![0])).toMatch(new RegExp("/api/rooms/general/sessions/" + b + "$"));
    expect(JSON.parse(String(sent()[0]![1]?.body))).toEqual({ confirm: true, latestSeq: 3 });
    const room = {
      ...roomSummary("general"),
      sessions: sessions.filter((item) => item.id !== b),
      latestSeq: 2,
    };
    act(() => socket.serverEvent({ type: "rooms.changed", room, deletedSessionId: b }));
    expect(row("发布包")).toBeUndefined();
    expect(composer().value).toBe("核对草稿");
    fireEvent.click(row("主对话"));
    draft("仍在主对话");
    await act(async () => resolve(jsonResponse({ id: b, room })));
    expect(list().textContent).toContain("原始需求");
    expect(composer().value).toBe("仍在主对话");
    fireEvent.click(row("设计稿"));
    fireEvent.keyDown(composer(), { key: "Enter", code: "Enter" });
    expect(
      socket.sent.map((raw) => JSON.parse(raw)).filter((e) => e.type === "message.send"),
    ).toEqual([expect.objectContaining({ sessionId: a, content: "核对草稿" })]);
  });

  it("另一窗口删除当前子话题自动回到主对话，最后一个删除后恢复房间高亮", async () => {
    const { row, socket, a, b, sessions, draft, composer, list } = await renderRoomSessions(true);
    draft("主对话草稿");
    fireEvent.click(row("设计稿"));
    draft("设计稿草稿");
    const parent = row("主对话").closest(".room-item")!;
    fireEvent.contextMenu(row("设计稿"));
    fireEvent.click(screen.getByRole("menuitem", { name: "置顶" }));
    composer().focus();
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        deletedSessionId: a,
        room: {
          ...roomSummary("general"),
          latestSeq: 3,
          sessions: sessions.filter((item) => item.id !== a),
        },
      }),
    );
    expect(composer().value).toBe("主对话草稿");
    expect(document.activeElement).toBe(document.querySelector(".session-trigger"));
    expect(localStorage.getItem("superhive.draft.alice.general/" + a)).toBeNull();
    expect(JSON.parse(localStorage.getItem("superhive.session-pins")!)).toEqual([]);
    expect(row("主对话").getAttribute("aria-current")).toBe("true");
    expect(list().textContent).toContain("原始需求");
    fireEvent.click(row("发布包"));
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        deletedSessionId: b,
        room: roomSummary("general", { latestSeq: 1 }),
      }),
    );
    expect(parent.querySelector(".session-branch")).toBeNull();
    expect(parent.classList.contains("active")).toBe(true);
    expect(composer().value).toBe("主对话草稿");
    expect(list().textContent).not.toContain("发布正文");
  });

  async function prepareSessionSend() {
    const user = userEvent.setup();
    const { row, socket, a, b, sessions, draft, composer } = await renderRoomSessions(true);
    draft("主对话待确认");
    fireEvent.click(row("设计稿"));
    draft("设计稿待校对");
    const send = () => screen.getByRole("button", { name: "发送" });
    const sent = () =>
      socket.sent.map((raw) => JSON.parse(raw)).filter((e) => e.type === "message.send");
    const remove = (deletedSessionId: string) =>
      act(() =>
        socket.serverEvent({
          type: "rooms.changed",
          deletedSessionId,
          room: roomSummary("general", {
            latestSeq: deletedSessionId === a ? 3 : 2,
            sessions: sessions.filter((item) => item.id !== deletedSessionId),
          }),
        }),
      );
    return { user, a, b, composer, row, send, sent, remove };
  }

  it("按住发送时另一窗口删除当前子话题，松开不发主稿，重新点击才发送", async () => {
    const { user, a, composer, send, sent, remove } = await prepareSessionSend();
    await user.pointer({ target: send(), keys: "[MouseLeft>]" });
    remove(a);
    await user.pointer({ target: send(), keys: "[/MouseLeft]" });
    expect(sent()).toEqual([]);
    expect(composer().value).toBe("主对话待确认");
    await user.click(send());
    expect(sent()).toEqual([expect.objectContaining({ content: "主对话待确认" })]);
    expect(sent()[0]).not.toHaveProperty("sessionId");
  });

  it.each(["{Enter}", "[Space]"])("聚焦发送时当前子话题被删除，%s 不发主稿", async (key) => {
    const { user, a, composer, send, sent, remove } = await prepareSessionSend();
    send().focus();
    remove(a);
    const focusAfterDelete = document.activeElement;
    await user.keyboard(key);
    expect(sent()).toEqual([]);
    expect(focusAfterDelete).toBe(document.querySelector(".session-trigger"));
    expect(composer().value).toBe("主对话待确认");
  });

  it("按住发送时另一窗口删除其他子话题，松开仍只发送当前子话题的草稿", async () => {
    const { user, a, b, composer, row, send, sent, remove } = await prepareSessionSend();
    await user.pointer({ target: send(), keys: "[MouseLeft>]" });
    remove(b);
    await user.pointer({ target: send(), keys: "[/MouseLeft]" });
    expect(sent()).toEqual([expect.objectContaining({ sessionId: a, content: "设计稿待校对" })]);
    fireEvent.click(row("主对话"));
    expect(composer().value).toBe("主对话待确认");
  });

  it("同名子话题单独标记，远端删除菜单目标或最后一项后仍能回焦", async () => {
    const { row, socket, a, b, sessions } = await renderRoomSessions(true);
    const same = sessions.map((item) => (item.id === b ? { ...item, title: "设计稿" } : item));
    const publish = (kept: typeof sessions, deletedSessionId?: string) =>
      act(() =>
        socket.serverEvent({
          type: "rooms.changed",
          deletedSessionId,
          room: { ...roomSummary("general"), latestSeq: kept.length, sessions: kept },
        }),
      );
    publish(same);
    const main = row("主对话").closest(".room-item")!.querySelector(".room-item-main")!;
    fireEvent.contextMenu(row("设计稿 · #3"));
    expect(screen.getByRole("menu", { name: "设计稿 · #3" })).toBeTruthy();
    publish(
      same.filter((item) => item.id !== b),
      b,
    );
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(main);
    expect(row("设计稿").textContent).not.toContain("#");
    fireEvent.click(screen.getByText("查看全部会话"));
    const dialog = screen.getByRole("dialog", { name: "general 的会话" });
    expect(dialog.querySelector('.session-row[aria-current="true"] svg')).toBeNull();
    fireEvent.click(within(dialog).getByLabelText("子话题「设计稿」的更多操作"));
    publish([], a);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(within(dialog).getByRole("searchbox"));
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(document.activeElement).toBe(main);
  });

  it("房间改名响应晚于新话题，不撤销选择、草稿、置顶或随后重新进入的能力", async () => {
    const { row, socket, sessions, draft, composer } = await renderRoomSessions(true);
    fireEvent.click(screen.getByRole("button", { name: "管理房间 general" }));
    const dialog = screen.getByRole("dialog", { name: "房间设置 · # general" });
    fireEvent.change(within(dialog).getByLabelText(/显示名称/), { target: { value: "协作" } });
    let release!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(
      new Promise((done) => {
        release = done;
      }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(vi.mocked(fetch).mock.calls.at(-1)?.[1]?.method).toBe("PATCH");
    const old = { ...roomSummary("general"), name: "协作", latestSeq: 3, sessions };
    act(() => socket.serverEvent({ type: "rooms.changed", room: old }));
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    const child = {
      ...sessions[1]!,
      id: "00000000-0000-4000-8000-000000000013",
      title: "并行校对",
      firstSeq: 4,
      latestSeq: 4,
      unreadSeq: 4,
    };
    const latest = { ...old, sessions: [...sessions, child], latestSeq: 4 };
    act(() => socket.serverEvent({ type: "rooms.changed", room: latest }));
    fireEvent.click(row(child.title));
    fireEvent.contextMenu(row(child.title));
    fireEvent.click(screen.getByRole("menuitem", { name: "置顶" }));
    draft("核对并行草稿");
    await act(async () => release(jsonResponse({ room: old })));
    expect(row(child.title)?.getAttribute("aria-current")).toBe("true");
    expect(composer().value).toBe("核对并行草稿");
    expect(JSON.parse(localStorage.getItem("superhive.session-pins")!)).toEqual([child.id]);
    act(() => socket.serverEvent({ type: "rooms.changed", room: latest }));
    fireEvent.click(row("主对话"));
    fireEvent.click(row(child.title));
    expect(composer().value).toBe("核对并行草稿");
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
  });

  it.each(["旧活动", "旧改名", "补查失败"])(
    "首次创建后推送晚到（%s），草稿、置顶和 Enter 发送目标仍是新话题",
    async (mode) => {
      const { row, socket, a, sessions, draft, composer, message } = await renderRoomSessions(
        true,
        false,
      );
      draft("主对话旧稿");
      const old = {
        ...roomSummary("general"),
        latestSeq: 2,
        name: mode === "旧改名" ? "新名称" : "general",
      };
      const child = {
        id: a,
        title: "并行校对",
        archived: false,
        firstSeq: 0,
        latestSeq: 0,
        unreadSeq: 0,
      };
      const latest = { ...old, sessions: [{ ...sessions[0]!, latestSeq: 2, unreadSeq: 2 }, child] };
      fireEvent.click(screen.getByRole("button", { name: "在 general 新建子会话" }));
      fireEvent.change(screen.getByLabelText("会话名称"), { target: { value: child.title } });
      vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ id: a, sessions: latest.sessions }));
      fireEvent.click(screen.getByRole("button", { name: "创建" }));
      await waitFor(() => expect(row(child.title)?.getAttribute("aria-current")).toBe("true"));
      fireEvent.contextMenu(row(child.title));
      fireEvent.click(screen.getByRole("menuitem", { name: "置顶" }));
      composer().focus();
      draft("新话题草稿");
      const checkDraft = () => {
        expect(row(child.title)?.getAttribute("aria-current")).toBe("true");
        expect(composer().value).toBe("新话题草稿");
        expect(document.activeElement).toBe(composer());
        expect(JSON.parse(localStorage.getItem("superhive.session-pins")!)).toEqual([a]);
      };
      act(() => socket.serverEvent({ type: "message.created", message: message(2, "旧活动") }));
      let resolve!: (response: Response) => void;
      vi.mocked(fetch).mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      );
      act(() =>
        socket.serverEvent(
          mode === "旧改名"
            ? { type: "rooms.changed", room: old }
            : { type: "room.activity", roomId: "general", latestSeq: 2, onlineCount: 1 },
        ),
      );
      expect(String(vi.mocked(fetch).mock.calls.at(-1)?.[0])).toContain(
        "/api/rooms?includeArchived=true",
      );
      checkDraft();
      await act(async () =>
        resolve(mode === "补查失败" ? jsonResponse({}, 503) : jsonResponse({ rooms: [latest] })),
      );
      checkDraft();
      act(() => socket.serverEvent({ type: "rooms.changed", room: latest }));
      act(() =>
        socket.serverEvent({ type: "message.created", message: message(3, "新话题正文", a) }),
      );
      checkDraft();
      fireEvent.keyDown(composer(), { key: "Enter", code: "Enter" });
      expect(
        socket.sent.map((raw) => JSON.parse(raw)).filter((e) => e.type === "message.send"),
      ).toEqual([expect.objectContaining({ sessionId: a, content: "新话题草稿" })]);
      fireEvent.click(row("主对话"));
      expect(composer().value).toBe("主对话旧稿");
      fireEvent.click(row(child.title));
      expect(row(child.title).getAttribute("aria-current")).toBe("true");
      expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    },
  );

  it.each(["侧栏", "全部", "计数", "标题"])(
    "从%s打开删除确认，另一窗口删除最后一项后仍能逐层关闭并回焦",
    async (source) => {
      const { row, socket, a, b, sessions } = await renderRoomSessions(true);
      act(() =>
        socket.serverEvent({
          type: "rooms.changed",
          deletedSessionId: b,
          room: { ...roomSummary("general"), sessions: sessions.slice(0, 2), latestSeq: 2 },
        }),
      );
      const parent = row("设计稿").closest(".room-item")!.querySelector(".room-item-main")!;
      const title = document.querySelector(".session-trigger")!;
      if (source === "计数") fireEvent.click(screen.getByText("1 个子会话"));
      if (source === "标题") fireEvent.click(title);
      if (source === "全部") fireEvent.click(screen.getByText("查看全部会话"));
      const list = screen.queryByRole("dialog");
      fireEvent.click(within(list ?? document.body).getByLabelText("子话题「设计稿」的更多操作"));
      fireEvent.click(screen.getByRole("menuitem", { name: "删除子话题" }));
      await screen.findByRole("alertdialog");
      act(() =>
        socket.serverEvent({
          type: "rooms.changed",
          deletedSessionId: a,
          room: roomSummary("general", { latestSeq: 1 }),
        }),
      );
      const user = userEvent.setup();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      if (list) {
        const search = within(list).getByRole("searchbox");
        expect(document.activeElement).toBe(search);
        // 即使系统默认跳过按钮，也要截住普通 Tab 和 Shift+Tab。
        expect(fireEvent.keyDown(search, { key: "Tab" })).toBe(false);
        expect(document.activeElement).not.toBe(search);
        expect(list.contains(document.activeElement)).toBe(true);
        await user.tab({ shift: true });
        expect(document.activeElement).toBe(search);
        await user.tab();
        expect(list.contains(document.activeElement)).toBe(true);
        await user.keyboard("{Escape}");
        expect(list.isConnected).toBe(false);
      }
      expect(document.activeElement).toBe(source === "计数" || source === "标题" ? title : parent);
      expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    },
  );

  it("与主对话同名的子话题在两处列表和确认时显示编号，删除最后一项后计数入口回退到标题", async () => {
    const { row, socket, sessions, a, b } = await renderRoomSessions(true);
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        deletedSessionId: b,
        room: {
          ...roomSummary("general"),
          sessions: [sessions[0]!, { ...sessions[1]!, title: "主对话" }],
          latestSeq: 2,
        },
      }),
    );
    expect(row("主对话").textContent).toBe("主对话");
    expect(row("主对话 · #2")).toBeTruthy();
    fireEvent.click(screen.getByText("1 个子会话"));
    const list = screen.getByRole("dialog");
    fireEvent.click(within(list).getByLabelText("子话题「主对话 · #2」的更多操作"));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除子话题" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm.textContent).toContain("general / 主对话 · #2");
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ id: a, room: roomSummary("general", { latestSeq: 1 }) }),
    );
    fireEvent.click(within(confirm).getByRole("button", { name: "删除子话题" }));
    await waitFor(() => expect(document.activeElement).toBe(within(list).getByRole("searchbox")));
    await userEvent.setup().keyboard("{Escape}");
    expect(list.isConnected).toBe(false);
    expect(document.activeElement).toBe(document.querySelector(".session-trigger"));
  });

  it("子话题菜单随着任务状态禁用和恢复删除，写入冲突不切换会话", async () => {
    const { row, socket, a, message, list } = await renderRoomSessions(true);
    const now = new Date().toISOString();
    const update = (status: Invocation["status"]) =>
      act(() =>
        socket.serverEvent({
          type: "invocation.updated",
          invocation: {
            id: "00000000-0000-4000-8000-000000000063",
            roomId: "general",
            sessionId: a,
            messageId: message(2, "").id,
            agentId: "00000000-0000-4000-8000-000000000051",
            agentName: "worker",
            requesterName: "Alice",
            requesterType: "human",
            status,
            attempts: 1,
            createdAt: now,
            updatedAt: now,
          },
        }),
      );
    fireEvent.click(row("设计稿"));
    fireEvent.contextMenu(row("设计稿"));
    const remove = () => screen.getByRole<HTMLButtonElement>("menuitem", { name: /删除子话题/ });
    expect(remove().disabled).toBe(false);
    for (const status of [
      "queued",
      "running",
      "cancelling",
      "waiting_human",
      "blocked",
      "timed_out",
    ] as const) {
      update(status);
      expect(remove().disabled).toBe(true);
      expect(remove().textContent).toContain("有未完成任务");
    }
    update("completed");
    expect(remove().disabled).toBe(false);
    fireEvent.click(remove());
    const confirm = await screen.findByRole("alertdialog");
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ error: "子话题的消息有变化，请查看后再删除。" }, 409),
    );
    fireEvent.click(within(confirm).getByRole("button", { name: "删除子话题" }));
    const error = await screen.findByText("子话题的消息有变化，请查看后再删除。");
    fireEvent.click(
      within(error.closest('[role="alertdialog"]') as HTMLElement).getByText("知道了"),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(list().textContent).toContain("设计正文");
    expect(row("设计稿").getAttribute("aria-current")).toBe("true");
  });

  it("从已归档列表删除子话题，回焦搜索框，侧栏保留当前选中", async () => {
    const { row, a, b, sessions } = await renderRoomSessions(true);
    fireEvent.click(row("发布包"));
    const archived = sessions.map((item) => (item.id === a ? { ...item, archived: true } : item));
    fireEvent.contextMenu(row("设计稿"));
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ id: a, sessions: archived }));
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));
    await waitFor(() => expect(row("设计稿")).toBeUndefined());
    fireEvent.click(screen.getByText("查看全部会话"));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByText("已归档"));
    const trigger = within(dialog).getByLabelText("子话题「设计稿」的更多操作");
    fireEvent.click(trigger);
    expect(screen.getByRole("menuitem", { name: "恢复" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "删除子话题" }));
    const confirm = await screen.findByRole("alertdialog");
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        id: a,
        room: {
          ...roomSummary("general"),
          sessions: sessions.filter((i) => i.id !== a),
          latestSeq: 3,
        },
      }),
    );
    fireEvent.click(within(confirm).getByRole("button", { name: "删除子话题" }));
    await within(dialog).findByText("没有已归档的会话");
    expect(document.activeElement).toBe(within(dialog).getByRole("searchbox"));
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(row("发布包").getAttribute("aria-current")).toBe("true");
    expect(
      vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/" + b)),
    ).toHaveLength(0);
  });

  it("房主可在侧栏右键或更多菜单重命名子会话，活跃任务期间仍可改名，回车保存并实时同步顶栏与远端变更", async () => {
    const { row, socket, a, b, sessions, draft, composer, message } =
      await renderRoomSessions(true);
    fireEvent.click(row("设计稿"));
    draft("进行中的草稿");

    // 存在 running 任务时，删除被禁用，但重命名保持可用
    const now = new Date().toISOString();
    act(() =>
      socket.serverEvent({
        type: "invocation.updated",
        invocation: {
          id: "00000000-0000-4000-8000-000000000071",
          roomId: "general",
          sessionId: a,
          messageId: message(2, "").id,
          agentId: "00000000-0000-4000-8000-000000000051",
          agentName: "worker",
          requesterName: "Alice",
          requesterType: "human",
          status: "running",
          attempts: 1,
          createdAt: now,
          updatedAt: now,
        },
      }),
    );

    const trigger = screen.getByLabelText("子话题「设计稿」的更多操作");
    fireEvent.click(trigger);
    expect(screen.getByRole<HTMLButtonElement>("menuitem", { name: /删除子话题/ }).disabled).toBe(
      true,
    );
    const renameItem = screen.getByRole<HTMLButtonElement>("menuitem", { name: "重命名…" });
    expect(renameItem.disabled).toBe(false);
    fireEvent.click(renameItem);

    const dialog = screen.getByRole("dialog", { name: "重命名子会话" });
    const input = within(dialog).getByLabelText<HTMLInputElement>("会话名称");
    const save = () => within(dialog).getByRole<HTMLButtonElement>("button", { name: "保存" });
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("设计稿");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("设计稿".length);
    expect(save().disabled).toBe(true);

    // 仅加空白、清空或全空白时禁用保存
    fireEvent.change(input, { target: { value: "  设计稿  " } });
    expect(save().disabled).toBe(true);
    fireEvent.change(input, { target: { value: "   " } });
    expect(save().disabled).toBe(true);

    // Esc 取消并回焦到「⋯」触发按钮，不发 PATCH
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "重命名子会话" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(
      0,
    );

    // 通过右键打开重命名弹窗并回车提交，自动折叠空白与清洗控制字符
    fireEvent.contextMenu(row("设计稿"));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
    const dialog2 = screen.getByRole("dialog", { name: "重命名子会话" });
    const input2 = within(dialog2).getByLabelText<HTMLInputElement>("会话名称");
    fireEvent.change(input2, { target: { value: "  设计\u202e\t定稿  " } });
    const renamedSessions = sessions.map((item) =>
      item.id === a ? { ...item, title: "设计 定稿" } : item,
    );
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ id: a, sessions: renamedSessions }));
    fireEvent.submit(input2.closest("form")!);

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名子会话" })).toBeNull());
    const patches = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(String(patches[0]![0])).toMatch(new RegExp("/api/rooms/general/sessions/" + a + "$"));
    expect(JSON.parse(String(patches[0]![1]?.body))).toEqual({ title: "设计 定稿" });

    // 侧栏、顶栏、输入框占位符同步更新，草稿和当前选中不变，焦点回到行
    expect(row("设计 定稿").getAttribute("aria-current")).toBe("true");
    expect(document.activeElement).toBe(row("设计 定稿"));
    expect(document.querySelector(".session-trigger")?.textContent).toContain("设计 定稿");
    expect(composer().placeholder).toContain("设计 定稿");
    expect(composer().value).toBe("进行中的草稿");

    // 另一窗口广播 rooms.changed 重命名其他子会话，侧栏即时更新且不切换当前会话
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: {
          ...roomSummary("general"),
          latestSeq: 3,
          sessions: renamedSessions.map((item) =>
            item.id === b ? { ...item, title: "发版清单" } : item,
          ),
        },
      }),
    );
    expect(row("发版清单")).toBeTruthy();
    expect(row("设计 定稿").getAttribute("aria-current")).toBe("true");
  });

  it("重命名报错保留输入；全部会话弹窗内支持改名（含已归档），筛选卸载后回焦搜索框", async () => {
    const { row, socket, a, b, sessions } = await renderRoomSessions(true);
    // 先在侧栏触发失败：弹窗不关，输入保留，编辑后清除报错
    fireEvent.click(screen.getByLabelText("子话题「设计稿」的更多操作"));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
    const errDialog = screen.getByRole("dialog", { name: "重命名子会话" });
    const errInput = within(errDialog).getByLabelText<HTMLInputElement>("会话名称");
    fireEvent.change(errInput, { target: { value: "重试名称" } });
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ error: "这个子话题已不存在。", code: "SESSION_NOT_FOUND" }, 404),
    );
    fireEvent.click(within(errDialog).getByRole("button", { name: "保存" }));
    expect((await within(errDialog).findByRole("alert")).textContent).toContain(
      "这个子话题已不存在。",
    );
    expect(errInput.value).toBe("重试名称");
    fireEvent.change(errInput, { target: { value: "修正名称" } });
    expect(within(errDialog).queryByRole("alert")).toBeNull();
    fireEvent.keyDown(errDialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "重命名子会话" })).toBeNull();

    // 打开「查看全部会话」弹窗，输入搜索词「设」
    fireEvent.click(screen.getByText("查看全部会话"));
    const listDialog = screen.getByRole("dialog", { name: "general 的会话" });
    const search = within(listDialog).getByRole<HTMLInputElement>("searchbox");
    fireEvent.change(search, { target: { value: "设" } });
    const listMore = within(listDialog).getByLabelText("子话题「设计稿」的更多操作");
    fireEvent.click(listMore);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
    const nested = screen.getByRole("dialog", { name: "重命名子会话" });

    // Esc 只关改名弹窗，外层「全部会话」弹窗和搜索词保留，焦点回到「⋯」
    fireEvent.keyDown(nested, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "重命名子会话" })).toBeNull();
    expect(listDialog.isConnected).toBe(true);
    expect(search.value).toBe("设");
    expect(document.activeElement).toBe(listMore);

    // 改名后不再匹配「设」而从列表卸载，焦点安全回退到搜索框
    fireEvent.click(listMore);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
    const nested2 = screen.getByRole("dialog", { name: "重命名子会话" });
    fireEvent.change(within(nested2).getByLabelText("会话名称"), {
      target: { value: "联调清单" },
    });
    const renamedA = sessions.map((item) =>
      item.id === a ? { ...item, title: "联调清单" } : item,
    );
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ id: a, sessions: renamedA }));
    fireEvent.click(within(nested2).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名子会话" })).toBeNull());
    expect(listDialog.isConnected).toBe(true);
    expect(document.activeElement).toBe(search);

    // 清空搜索、切到「已归档」标签后，已归档子会话也可安全改名且留在已归档视图
    fireEvent.change(search, { target: { value: "" } });
    const withArchived = renamedA.map((item) =>
      item.id === b ? { ...item, archived: true } : item,
    );
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: { ...roomSummary("general"), latestSeq: 3, sessions: withArchived },
      }),
    );
    fireEvent.click(within(listDialog).getByRole("button", { name: "已归档" }));
    fireEvent.click(within(listDialog).getByLabelText("子话题「发布包」的更多操作"));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
    const archDialog = screen.getByRole("dialog", { name: "重命名子会话" });
    fireEvent.change(within(archDialog).getByLabelText("会话名称"), {
      target: { value: "归档复盘" },
    });
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        id: b,
        sessions: withArchived.map((item) =>
          item.id === b ? { ...item, title: "归档复盘" } : item,
        ),
      }),
    );
    fireEvent.click(within(archDialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名子会话" })).toBeNull());
    expect(within(listDialog).getByText("归档复盘")).toBeTruthy();
    expect(row("联调清单")).toBeTruthy();
  });

  it("重命名请求在途时收到并发 rooms.changed：保留其他会话更新，也不回退另一窗口的较新改名", async () => {
    const { row, socket, a, b, sessions } = await renderRoomSessions(true);
    // 场景 1：改名 a 在途时，b 收到新消息（unreadSeq 推进），PATCH 回执只合并 a 的新标题不丢 b 的未读点
    fireEvent.contextMenu(row("设计稿"));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
    const d1 = screen.getByRole("dialog", { name: "重命名子会话" });
    fireEvent.change(within(d1).getByLabelText("会话名称"), { target: { value: "新版设计" } });
    let resolve1!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(
      new Promise((done) => {
        resolve1 = done;
      }),
    );
    fireEvent.click(within(d1).getByRole("button", { name: "保存" }));
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: {
          ...roomSummary("general"),
          latestSeq: 5,
          sessions: sessions.map((item) =>
            item.id === b ? { ...item, latestSeq: 5, unreadSeq: 5 } : item,
          ),
        },
      }),
    );
    await act(async () =>
      resolve1(
        jsonResponse({
          id: a,
          sessions: sessions.map((item) => (item.id === a ? { ...item, title: "新版设计" } : item)),
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名子会话" })).toBeNull());
    expect(row("新版设计")).toBeTruthy();
    expect(row("发布包").querySelector(".room-unread")).not.toBeNull();

    // 场景 2：再次改名 a 在途时，另一窗口已把 a 改成「远端最新」，迟到回执不把标题回退
    fireEvent.contextMenu(row("新版设计"));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
    const d2 = screen.getByRole("dialog", { name: "重命名子会话" });
    fireEvent.change(within(d2).getByLabelText("会话名称"), { target: { value: "本地旧稿" } });
    let resolve2!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(
      new Promise((done) => {
        resolve2 = done;
      }),
    );
    fireEvent.click(within(d2).getByRole("button", { name: "保存" }));
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: {
          ...roomSummary("general"),
          latestSeq: 5,
          sessions: sessions.map((item) =>
            item.id === a
              ? { ...item, title: "远端最新" }
              : item.id === b
                ? { ...item, latestSeq: 5, unreadSeq: 5 }
                : item,
          ),
        },
      }),
    );
    await act(async () =>
      resolve2(
        jsonResponse({
          id: a,
          sessions: sessions.map((item) => (item.id === a ? { ...item, title: "本地旧稿" } : item)),
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名子会话" })).toBeNull());
    expect(row("远端最新")).toBeTruthy();
    expect(row("本地旧稿")).toBeUndefined();
  });

  it("访客查看子会话菜单时不显示重命名、归档和删除入口", async () => {
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith("/api/meta")
          ? Promise.resolve(
              jsonResponse({
                name: "SuperHive",
                roomId: "general",
                httpUrl: "http://localhost:8787",
                wsUrl: "ws://localhost:8787/ws",
                mcpUrl: "http://localhost:8787/mcp",
              }),
            )
          : originalFetch(input, init),
      ),
    );
    const guest = {
      role: "guest",
      token: "hvs_guest",
      username: "bob",
      roomId: "general",
      expiresAt: null,
      allowAgents: false,
      showTrace: true,
    } as unknown as GuestAccess;
    const self = participant("00000000-0000-4000-8000-000000000001", guest.username, "human");
    const subId = "00000000-0000-4000-8000-000000000011";
    render(<App guest={guest} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    await act(async () =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 1,
      }),
    );
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: {
          ...roomSummary("general"),
          latestSeq: 2,
          sessions: [
            { id: "main", title: "", archived: false, firstSeq: 1, latestSeq: 1, unreadSeq: 1 },
            {
              id: subId,
              title: "设计稿",
              archived: false,
              firstSeq: 2,
              latestSeq: 2,
              unreadSeq: 2,
            },
          ],
        },
      }),
    );
    const trigger = screen.getByLabelText("子话题「设计稿」的更多操作");
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "设计稿" });
    expect(within(menu).getByRole("menuitem", { name: "打开" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "置顶" })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: "重命名…" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "归档" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "删除子话题" })).toBeNull();
  });

  it("从贴底的主对话切到子会话再定位原文，恢复位置的滚动事件不能打断定位", async () => {
    // 贴底跟随与高亮定位分别观察同一个列表，尺寸变化须通知所有仍在监听的观察者。
    const listeners = new Set<() => void>();
    const resizeList = () => listeners.forEach((notify) => notify());
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private notify: ResizeObserverCallback) {}
        private onResize = () => this.notify([], this);
        observe(target: Element) {
          if (target.matches(".message-list")) listeners.add(this.onResize);
        }
        unobserve(target: Element) {
          if (target.matches(".message-list")) listeners.delete(this.onResize);
        }
        disconnect() {
          listeners.delete(this.onResize);
        }
      },
    );
    const { row, list, message } = await renderRoomSessions(false);
    const host = list().host as HTMLElement;
    let height = 1036;
    Object.defineProperties(host, {
      clientHeight: { value: 550 },
      scrollHeight: { get: () => height },
    });
    host.scrollTop = 486;
    act(resizeList);
    const source = message(1, "原始需求");
    fireEvent.click(row("设计稿"));
    artifactsApi.history = [source];
    fireEvent.click(screen.getByRole("button", { name: "原消息 #1" }));
    await waitFor(() =>
      expect(list().querySelector(".highlighted")?.textContent).toContain(source.content),
    );
    const scrolled = vi.mocked(Element.prototype.scrollIntoView);
    expect(scrolled.mock.contexts.at(-1)).toBe(list().querySelector(".highlighted"));
    expect(scrolled).toHaveBeenLastCalledWith({
      block: "center",
      behavior: "smooth",
    });

    // 先恢复 486px，渲染窗口扩展后距底部 35px。平滑滚动尚未跑出第一帧。
    height += 35;
    vi.mocked(host.scrollTo).mockClear();
    fireEvent.scroll(host);
    act(resizeList);
    expect(host.scrollTo).not.toHaveBeenCalled();
    // 用户真正滚回底部后仍能跟随新消息。
    host.scrollTop = 521;
    fireEvent.scroll(host);
    height += 35;
    act(resizeList);
    expect(host.scrollTo).toHaveBeenCalledWith({ top: height, behavior: "instant" });
  });

  it.each(["通知先到", "响应先到"])(
    "从底部恢复当前会话后，焦点回到会话标题且保留草稿（%s）",
    async (order) => {
      const { socket, a, sessions, row, composer, draft } = await renderRoomSessions(true);
      const notify = (archived: boolean) =>
        act(() =>
          socket.serverEvent({
            type: "rooms.changed",
            room: {
              ...roomSummary("general"),
              latestSeq: 3,
              sessions: sessions.map((item) => (item.id === a ? { ...item, archived } : item)),
            },
          }),
        );
      fireEvent.click(row("设计稿"));
      draft("核对草稿");
      notify(true);
      const bottom = screen.getByRole("button", { name: "会话已归档，打开列表恢复" });
      fireEvent.click(bottom);
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      expect(document.activeElement).toBe(bottom);
      fireEvent.click(bottom);
      let finish!: (response: Response) => void;
      vi.mocked(fetch).mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "恢复" }));
      if (order === "通知先到") notify(false);
      await act(async () => finish(jsonResponse({ id: a, sessions })));
      if (order === "响应先到") notify(false);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(bottom.isConnected).toBe(false);
      expect(composer().value).toBe("核对草稿");
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "切换会话，当前为 设计稿" }),
      );
    },
  );

  it("切到另一会话后，迟到的原消息不能夺走输入焦点或把回车发到主对话", async () => {
    const { socket, b, row, composer, draft, message } = await renderRoomSessions(false);
    draft("主对话草稿");
    fireEvent.click(row("设计稿"));
    let finish!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "原消息 #1" }));
    expect(String(vi.mocked(fetch).mock.lastCall?.[0])).toContain("/messages?afterSeq=0");
    fireEvent.click(row("发布包"));
    composer().focus();
    draft("发往发布包");
    await act(async () =>
      finish(jsonResponse({ messages: [message(1, "原始需求")], latestSeq: 1 })),
    );
    expect(document.activeElement).toBe(composer());
    expect(composer().value).toBe("发往发布包");
    fireEvent.keyDown(composer(), { key: "Enter", code: "Enter" });
    const sent = socket.sent
      .map((raw) => JSON.parse(raw))
      .filter((event) => event.type === "message.send");
    expect(sent).toEqual([expect.objectContaining({ sessionId: b, content: "发往发布包" })]);
  });

  it("keeps messages, unread, pending sends and drafts in their room sessions", async () => {
    const { socket, b, row, composer, draft, list } = await renderRoomSessions(true);
    expect(list().textContent).toContain("原始需求");
    expect(list().textContent).not.toContain("设计正文");
    draft("主对话草稿");
    expect(row("设计稿").querySelector(".room-unread")).toBeTruthy();
    fireEvent.click(row("设计稿"));
    expect(list().textContent).toContain("设计正文");
    expect(list().textContent).not.toContain("发布正文");
    expect(row("设计稿").querySelector(".room-unread")).toBeNull();
    expect(row("发布包").querySelector(".room-unread")).toBeTruthy();
    expect(composer().value).toBe("");
    draft("设计草稿");
    fireEvent.click(row("发布包"));
    draft("发布消息");
    fireEvent.keyDown(composer(), { key: "Enter", code: "Enter" });
    const sent = socket.sent
      .map((raw) => JSON.parse(raw))
      .reverse()
      .find((event) => event.type === "message.send");
    expect(sent).toMatchObject({ sessionId: b, content: "发布消息" });
    expect(list().querySelector("[data-pending-id]")).toBeTruthy();
    fireEvent.click(row("设计稿"));
    expect(list().querySelector("[data-pending-id]")).toBeNull();
    expect(composer().value).toBe("设计草稿");
    fireEvent.click(screen.getByRole("button", { name: "原消息 #1" }));
    await waitFor(() => expect(composer().value).toBe("主对话草稿"));
    expect(list().textContent).toContain("原始需求");
    const trigger = screen.getByRole("button", { name: "查看全部会话" });
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "general 的会话" });
    expect(dialog.querySelectorAll(".session-entry .btn")).toHaveLength(4);
    expect(dialog.querySelector(".session-entry .btn-sm")).toBeNull();
    fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "发布" } });
    expect(within(dialog).queryByText("设计稿")).toBeNull();
    fireEvent.click(within(dialog).getByText("发布包"));
    expect(screen.queryByRole("dialog", { name: "general 的会话" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(list().textContent).toContain("发布正文");
    const original = list().querySelector<HTMLElement>("[data-message-id]")!;
    fireEvent.contextMenu(original, { clientX: 120, clientY: 80 });
    fireEvent.click(screen.getByRole("menuitem", { name: "引用到主对话" }));
    await waitFor(() => expect(composer().value).toContain("主对话草稿"));
    expect(composer().value).toContain("发布正文");
    expect(list().textContent).toContain("原始需求");
    expect(
      socket.sent.map((raw) => JSON.parse(raw)).filter((event) => event.type === "message.send"),
    ).toHaveLength(1);
  });

  it("先显示自己发的消息：确认后原地换成正式消息，久等不到可重试，被拒可放回输入框", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.send-shortcut", "enter");
    resetHardwareKeyboardForTest();
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );
    const list = () =>
      document.querySelector(".message-list")!.shadowRoot as unknown as HTMLElement;
    const composer = screen.getByLabelText("消息") as HTMLTextAreaElement;
    const sends = () =>
      socket.sent.map((raw) => JSON.parse(raw)).filter((event) => event.type === "message.send");

    // 回车：输入框清空，消息马上排在列表末尾，等确认
    fireEvent.change(composer, { target: { value: "马上看到" } });
    fireEvent.keyDown(composer, { key: "Enter", code: "Enter" });
    expect(composer.value).toBe("");
    const first = sends().at(-1)!;
    const pending = list().querySelector<HTMLElement>(
      `[data-pending-id="${first.clientMessageId}"]`,
    )!;
    expect(pending).toBeTruthy();
    expect(pending.classList.contains("sending")).toBe(true);
    expect(pending.textContent).toContain("马上看到");
    expect(within(pending).getByRole("status").textContent).toBe("发送中");
    // 和正式消息同样的版面：房间里第一条前面有日期分隔线，表头给「#序号」占好位置（确认后不挤、不挪）
    expect(pending.previousElementSibling?.classList.contains("date-divider")).toBe(true);
    expect(pending.querySelector(".message-seq-placeholder")?.textContent).toBe("#1");
    expect(list().querySelectorAll(".date-divider")).toHaveLength(1);

    // Server 确认：同一个 clientMessageId 的正式消息替换掉，列表里只有一条
    const confirmed = (seq: number, clientMessageId: string, content: string) =>
      ({
        id: `00000000-0000-4000-8000-00000000010${seq}`,
        roomId: "general",
        seq,
        senderId: self.id,
        senderName: "Alice",
        senderType: "human",
        content,
        mentions: [],
        traceId: "00000000-0000-4000-8000-0000000000f0",
        hopCount: 0,
        clientMessageId,
        createdAt: new Date().toISOString(),
      }) as ChatMessage;
    act(() =>
      socket.serverEvent({
        type: "message.created",
        message: confirmed(1, first.clientMessageId, "马上看到"),
      }),
    );
    expect(list().querySelector("[data-pending-id]")).toBeNull();
    expect(
      list().querySelectorAll('[data-message-id="00000000-0000-4000-8000-000000000101"]'),
    ).toHaveLength(1);
    // 日期分隔线还是那一条，没有多出一条把消息往下挤
    expect(list().querySelectorAll(".date-divider")).toHaveLength(1);

    // 久等不到确认：标「还没送达」，重试用同一个 clientMessageId 再发一次
    let second: { clientMessageId: string };
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fireEvent.change(composer, { target: { value: "等不到确认" } });
      fireEvent.keyDown(composer, { key: "Enter", code: "Enter" });
      second = sends().at(-1)!;
      act(() => vi.advanceTimersByTime(8_100));
      const unsent = list().querySelector<HTMLElement>(
        `[data-pending-id="${second.clientMessageId}"]`,
      )!;
      expect(unsent.classList.contains("unsent")).toBe(true);
      expect(within(unsent).getByText("还没送达")).toBeTruthy();
      fireEvent.click(within(unsent).getByRole("button", { name: "重试" }));
      expect(sends().at(-1)).toEqual(second);
      expect(unsent.classList.contains("sending")).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // 被拒：标「没发出去：原因」，不另外弹错误；放回输入框后正文回到草稿
    fireEvent.change(composer, { target: { value: "会被拒" } });
    fireEvent.keyDown(composer, { key: "Enter", code: "Enter" });
    const third = sends().at(-1)!;
    act(() =>
      socket.serverEvent({
        type: "error",
        code: "MESSAGE_FAILED",
        message: "附件已过期",
        clientMessageId: third.clientMessageId,
      }),
    );
    const failed = list().querySelector<HTMLElement>(
      `[data-pending-id="${third.clientMessageId}"]`,
    )!;
    expect(failed.classList.contains("failed")).toBe(true);
    expect(within(failed).getByText("没发出去：附件已过期")).toBeTruthy();
    expect(document.querySelector(".error-banner")?.textContent ?? "").not.toContain("附件已过期");
    fireEvent.click(within(failed).getByRole("button", { name: "放回输入框" }));
    expect(list().querySelector(`[data-pending-id="${third.clientMessageId}"]`)).toBeNull();
    expect(composer.value).toBe("会被拒");

    // 断线重连：没确认的那条按原 clientMessageId 重发，Server 回原消息后换掉
    const before = sends().length;
    act(() => socket.close());
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2), { timeout: 5_000 });
    const reconnected = FakeWebSocket.instances[1]!;
    act(() => reconnected.open());
    act(() =>
      reconnected.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [confirmed(1, first.clientMessageId, "马上看到")],
        latestSeq: 1,
      }),
    );
    const resent = reconnected.sent
      .map((raw) => JSON.parse(raw))
      .filter((event) => event.type === "message.send");
    expect(resent).toEqual([second]);
    expect(sends()).toHaveLength(before);
    act(() =>
      reconnected.serverEvent({
        type: "message.created",
        message: confirmed(2, second.clientMessageId, "等不到确认"),
      }),
    );
    expect(list().querySelector("[data-pending-id]")).toBeNull();
    expect(list().textContent).toContain("等不到确认");
  });

  it("on finger-only devices Enter adds a new line and the button sends; a hardware keyboard restores the setting", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.send-shortcut", "enter");
    // 前面的测试按过 ⌘/Ctrl 组合键，会被当成接着实体键盘
    resetHardwareKeyboardForTest();
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === "(hover: none) and (pointer: coarse)" || query === "(hover: none)",
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const socket = FakeWebSocket.instances[0]!;
      act(() => socket.open());
      const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self],
          messages: [],
          latestSeq: 0,
        }),
      );
      const composer = screen.getByLabelText("消息") as HTMLTextAreaElement;
      const sentCount = () =>
        socket.sent.filter((raw) => JSON.parse(raw).type === "message.send").length;
      // 屏幕键盘的回车：不发送，交给浏览器换行；键盘上的回车键也显示成换行
      fireEvent.change(composer, { target: { value: "第一行" } });
      expect(fireEvent.keyDown(composer, { key: "Enter", code: "Enter" })).toBe(true);
      expect(sentCount()).toBe(0);
      expect(composer.getAttribute("enterkeyhint")).toBe("enter");
      // 快捷键提示不显示，点按钮发送
      expect(document.querySelector(".composer-hint")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      expect(sentCount()).toBe(1);
      // ⌘/Ctrl+Enter 照样发送；按过之后说明接着实体键盘，回到设置里的「Enter 发送」
      fireEvent.change(composer, { target: { value: "组合键" } });
      fireEvent.keyDown(composer, { key: "Enter", code: "Enter", metaKey: true });
      expect(sentCount()).toBe(2);
      await waitFor(() => expect(document.querySelector(".composer-hint")).toBeTruthy());
      fireEvent.change(composer, { target: { value: "回车" } });
      fireEvent.keyDown(composer, { key: "Enter", code: "Enter" });
      expect(sentCount()).toBe(3);
    } finally {
      window.matchMedia = original;
      resetHardwareKeyboardForTest();
    }
  });

  it("opens the same member menu from a sender's avatar or name in the conversation", async () => {
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const helper = participant("00000000-0000-4000-8000-000000000002", "helper", "agent");
    const message = (id: string, seq: number, sender: Participant, content: string) =>
      ({
        id,
        roomId: "general",
        seq,
        senderId: sender.id,
        senderName: sender.username,
        senderType: sender.type,
        content,
        mentions: [],
        traceId: "00000000-0000-4000-8000-0000000000f0",
        hopCount: 0,
        createdAt: new Date().toISOString(),
      }) as ChatMessage;
    const gone = participant("00000000-0000-4000-8000-000000000003", "old-bot", "agent");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, helper],
        messages: [
          message("00000000-0000-4000-8000-0000000000f1", 1, helper, "你好"),
          message("00000000-0000-4000-8000-0000000000f2", 2, gone, "我已经离开了"),
        ],
        latestSeq: 2,
      }),
    );
    const list = () =>
      within(document.querySelector(".message-list")!.shadowRoot as unknown as HTMLElement);
    const labels = (menu: HTMLElement) =>
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent);

    // 成员列表里的菜单作为基准
    const memberRow = screen
      .getAllByText("helper")
      .map((node) => node.closest(".member-row"))
      .find(Boolean)!;
    fireEvent.contextMenu(memberRow, { clientX: 300, clientY: 200 });
    const fromList = labels(screen.getByRole("menu", { name: "helper" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(fromList).toContain("查看 Agent 任务");

    // 对话流里右击头像、右击名字，菜单和成员列表一致
    const sender = await waitFor(() => list().getByText("helper", { selector: ".message-sender" }));
    const avatar = sender.closest(".message")!.querySelector(".avatar") as HTMLElement;
    fireEvent.contextMenu(avatar, { clientX: 100, clientY: 100 });
    expect(labels(screen.getByRole("menu", { name: "helper" }))).toEqual(fromList);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    // 左击头像也是同一份菜单，贴着点的地方弹
    fireEvent.click(avatar, { clientX: 100, clientY: 100 });
    expect(labels(screen.getByRole("menu", { name: "helper" }))).toEqual(fromList);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    // 键盘：聚焦名字后按菜单键（坐标为 0）也能打开
    sender.focus();
    fireEvent.contextMenu(sender, { clientX: 0, clientY: 0 });
    expect(labels(screen.getByRole("menu", { name: "helper" }))).toEqual(fromList);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // 已经不在房间的成员：只剩 @ 它和复制名字
    fireEvent.contextMenu(list().getByText("old-bot", { selector: ".message-sender" }), {
      clientX: 100,
      clientY: 100,
    });
    expect(labels(screen.getByRole("menu", { name: "old-bot" }))).toEqual([
      "@ old-bot",
      "复制名字",
    ]);
  });

  it("成员右键菜单把「设为主 Agent」放最上面；对话流自己滚动不关菜单，切房间才关（rd #13881 #13883）", async () => {
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const helper = participant("00000000-0000-4000-8000-000000000002", "helper", "agent");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, helper],
        messages: [],
        latestSeq: 0,
      }),
    );
    const labels = () =>
      within(screen.getByRole("menu", { name: "helper" }))
        .getAllByRole("menuitem")
        .map((item) => item.textContent);
    const memberRow = () =>
      screen
        .getAllByText("helper")
        .map((node) => node.closest(".member-row"))
        .find(Boolean)!;
    fireEvent.contextMenu(memberRow(), { clientX: 300, clientY: 200 });
    // 身份、模型等统一从「设置…」进入。
    expect(labels()[0]).toBe("设为本房间的主 Agent");
    expect(labels().slice(1)).toEqual([
      "设置…",
      "@ helper",
      "复制名字",
      "查看 Agent 任务",
      "反馈这个 Agent 的问题",
    ]);

    // 对话流来了新消息自己滚到底（消息列表的 scroll 事件冒到 window）：菜单不关
    const timeline = document.querySelector<HTMLElement>(".message-list")!;
    // jsdom 没有 scrollTo：消息列表的滚动监听会调它
    timeline.scrollTo = () => undefined;
    fireEvent.scroll(timeline);
    expect(screen.getByRole("menu", { name: "helper" })).toBeTruthy();
    // 成员栏自己滚、那一行跟着走了：关
    fireEvent.scroll(document.querySelector(".member-list")!);
    expect(screen.queryByRole("menu")).toBeNull();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

    // 已经是主 Agent：第一项换成「取消主 Agent」
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: { ...roomSummary("general"), leadAgent: "helper" },
      }),
    );
    await waitFor(
      () =>
        expect((screen.getByPlaceholderText(/发消息到/) as HTMLTextAreaElement).placeholder).toBe(
          "发消息到 #general，不 @ 时交给主 Agent helper…",
        ),
      { timeout: 3000 },
    );
    fireEvent.contextMenu(memberRow(), { clientX: 300, clientY: 200 });
    expect(labels()[0]).toBe("取消主 Agent");
    // 关掉后焦点回到打开前的地方：这里页面一打开聚焦的是输入框
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByPlaceholderText(/发消息到/));
    // 打开前什么都没聚焦（鼠标右击不会聚焦成员行）：关掉后焦点落到那一行里能聚焦的元素上
    (document.activeElement as HTMLElement).blur();
    fireEvent.contextMenu(memberRow(), { clientX: 300, clientY: 200 });
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(document.activeElement).toBe(memberRow().querySelector(".member"));

    // 切房间：菜单说的是原来房间的成员，关
    fireEvent.contextMenu(memberRow(), { clientX: 300, clientY: 200 });
    expect(screen.getByRole("menu", { name: "helper" })).toBeTruthy();
    fireEvent.click(within(screen.getByLabelText("房间列表")).getByText("# frontend"));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("房主在访客的右键菜单里续期、移出、暂停 Agent，名字旁不再有「⋯」（rd #600）", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const carol = {
      ...participant("00000000-0000-4000-8000-000000000002", "carol", "human"),
      access: {
        kind: "guest" as const,
        sessionId: "00000000-0000-4000-8000-0000000000c1",
        expiresAt: new Date(Date.now() + 5 * 3600_000).toISOString(),
      },
    };
    const carolAgent = {
      ...participant("00000000-0000-4000-8000-000000000003", "carol-codex", "agent"),
      provider: "codex" as const,
      access: {
        kind: "guest" as const,
        sessionId: "00000000-0000-4000-8000-0000000000c2",
        expiresAt: null,
        sponsorName: "carol",
      },
    };
    guestApi.rooms = [
      { roomId: "general", sessionId: carol.access.sessionId, state: "active" },
      { roomId: "frontend", sessionId: "00000000-0000-4000-8000-0000000000c3", state: "active" },
    ];
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, carol, carolAgent],
        messages: [],
        latestSeq: 0,
      }),
    );
    const panel = document.querySelector<HTMLElement>("#side-panel-members")!;
    await within(panel).findByText("carol");
    // 名字旁的「⋯」和它的浮层都没了，剩余时间的标签还在
    expect(within(panel).queryByRole("button", { name: /管理访客|管理 Agent/ })).toBeNull();
    expect(within(panel).getByText(/访客 · 剩/)).toBeTruthy();
    const row = (name: string) =>
      within(panel)
        .getAllByText(name)
        .map((node) => node.closest<HTMLElement>(".member-row"))
        .find(Boolean)!;
    const labels = (name: string) =>
      within(screen.getByRole("menu", { name }))
        .getAllByRole("menuitem")
        .map((item) => item.textContent);

    // 打开菜单不等网络：这时还没问过他在哪些房间
    fireEvent.contextMenu(row("carol"), { clientX: 300, clientY: 200 });
    expect(labels("carol")).toEqual([
      "@ carol",
      "复制名字",
      "续期…",
      "也让他进别的房间…",
      "移出房间…",
    ]);
    expect(guestApi.requests).toEqual([]);

    // 续期…：弹对话框，确认后续期、关上
    await user.click(screen.getByRole("menuitem", { name: "续期…" }));
    let dialog = await screen.findByRole("dialog", { name: "给 carol 续期" });
    await user.click(within(dialog).getByRole("button", { name: "确认续期" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "给 carol 续期" })).toBeNull());
    // 关上后焦点回到打开菜单前的地方（页面一打开聚焦的是输入框），和菜单里别的项一样
    expect(document.activeElement).toBe(screen.getByPlaceholderText(/发消息到/));
    expect(guestApi.requests).toEqual([
      {
        url: "http://localhost:8787/api/guests/00000000-0000-4000-8000-0000000000c1/renew",
        method: "POST",
        body: { expiresInMinutes: 24 * 60 },
      },
    ]);

    // 移出房间…：打开时才查他在哪些房间；也在 # frontend，就二选一
    fireEvent.contextMenu(row("carol"), { clientX: 300, clientY: 200 });
    await user.click(screen.getByRole("menuitem", { name: "移出房间…" }));
    dialog = await screen.findByRole("dialog", { name: "把 carol 移出房间" });
    await user.click(await within(dialog).findByRole("radio", { name: /移除这个人/ }));
    await user.click(within(dialog).getByRole("button", { name: "确认移除" }));
    await waitFor(() =>
      expect(guestApi.requests.at(-1)).toEqual({
        url: "http://localhost:8787/api/guests/00000000-0000-4000-8000-0000000000c1?scope=all",
        method: "DELETE",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // 访客带进来的 Agent：暂停直接执行，不弹对话框
    fireEvent.contextMenu(row("carol-codex"), { clientX: 300, clientY: 200 });
    expect(labels("carol-codex").slice(-2)).toEqual(["暂停这个 Agent", "移出房间…"]);
    await user.click(screen.getByRole("menuitem", { name: "暂停这个 Agent" }));
    await waitFor(() =>
      expect(guestApi.requests.at(-1)).toEqual({
        url: "http://localhost:8787/api/guests/00000000-0000-4000-8000-0000000000c2/pause",
        method: "POST",
        body: {},
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("房主在访客的右键菜单里改权限：四项在一个对话框里，打开时是现值，保存只发改了的项（rd-mini #1416）", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const carol = {
      ...participant("00000000-0000-4000-8000-000000000002", "carol", "human"),
      access: {
        kind: "guest" as const,
        sessionId: "00000000-0000-4000-8000-0000000000c1",
        expiresAt: null,
        allowAgents: true,
        showTrace: true,
        showFiles: true,
        allowInvite: false,
      },
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, carol],
        messages: [],
        latestSeq: 0,
      }),
    );
    const panel = document.querySelector<HTMLElement>("#side-panel-members")!;
    const row = (await within(panel).findByText("carol")).closest<HTMLElement>(".member-row")!;
    fireEvent.contextMenu(row, { clientX: 300, clientY: 200 });
    const items = within(screen.getByRole("menu", { name: "carol" }))
      .getAllByRole("menuitem")
      .map((item) => item.textContent);
    expect(items).toContain("改权限…");
    expect(items).not.toContain("不让他看工作区文件和改动");
    await user.click(screen.getByRole("menuitem", { name: "改权限…" }));
    const dialog = await screen.findByRole("dialog", { name: "改 carol 的权限" });
    expect(
      within(dialog)
        .getAllByRole("switch")
        .map((item) => item.getAttribute("aria-checked")),
    ).toEqual(["true", "true", "true", "false"]);
    await user.click(within(dialog).getByRole("switch", { name: /^让对方看到 Agent 的执行过程/ }));
    await user.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(guestApi.requests).toEqual([
      {
        url: "http://localhost:8787/api/guests/00000000-0000-4000-8000-0000000000c1",
        method: "PATCH",
        body: { showTrace: false },
      },
    ]);
  });

  describe("成员栏移出或删除本机 Agent", () => {
    const revision = "00000000-0000-4000-8000-000000000081";
    async function setup(
      status: LocalAgent["status"],
      presence: Participant["status"],
      provider?: Participant["provider"],
    ) {
      const user = userEvent.setup();
      localStorage.setItem("superhive.username", "Alice");
      localStorage.setItem("superhive.notify-prompt-dismissed", "true");
      localApi.enabled = true;
      const agent = localAgent({ name: "helper", status, busy: presence === "busy" });
      const other = localAgent({
        id: "00000000-0000-4000-8000-0000000000e2",
        name: "other",
        roomScope: { mode: "all", except: ["general"] },
      });
      localApi.agents = [other, agent];
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const socket = FakeWebSocket.instances[0]!;
      const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
      const helper = {
        ...participant("00000000-0000-4000-8000-000000000002", "helper", "agent"),
        managedRevision: revision,
        status: presence,
        provider: provider ?? agent.provider,
      };
      localApi.roomAgents = [helper];
      act(() => {
        socket.open();
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [
            self,
            helper,
            participant("00000000-0000-4000-8000-000000000003", "other", "agent"),
          ],
          messages: [],
          latestSeq: 0,
        });
      });
      const panel = within(document.querySelector<HTMLElement>("#side-panel-members")!);
      await panel.findByRole("button", { name: "helper 的设置" });
      const row = panel.getByText("helper").closest<HTMLElement>(".member")!;
      const open = async (more = false) => {
        if (more) await user.click(panel.getByRole("button", { name: "helper 的更多操作" }));
        else fireEvent.contextMenu(panel.getByText("helper"));
        await user.click(screen.getByRole("menuitem", { name: "移出或删除…" }));
        return within(await screen.findByRole("alertdialog", { name: "移出或删除 helper？" }));
      };
      const writes = () =>
        localApi.requests.filter(
          ({ url, method }) =>
            (url.includes("/agents/") || url.includes("/api/rooms/")) && method !== "GET",
        );
      const task = (finished: boolean, patch: Partial<Invocation> = {}) => {
        const now = new Date().toISOString();
        const invocation: Invocation = {
          id: "00000000-0000-4000-8000-0000000000c1",
          roomId: "general",
          messageId: "00000000-0000-4000-8000-0000000000c2",
          agentId: helper.id,
          agentName: helper.username,
          requesterName: "Alice",
          requesterType: "human",
          status: "waiting_human",
          attempts: 1,
          createdAt: now,
          updatedAt: now,
          ...(finished ? { finishedAt: now } : {}),
          ...patch,
        };
        crossRoom.invocations = [
          ...crossRoom.invocations.filter((item) => item.id !== invocation.id),
          invocation,
        ];
        act(() => socket.serverEvent({ type: "invocation.updated", invocation }));
      };
      return { agent, other, helper, socket, user, row, panel, open, writes, task };
    }

    it.each([
      ["running", "online", true],
      ["running", "online", false],
      ["stopped", "offline", false],
    ] as const)("%s / %s 默认只移出本房间，不下线或删除配置", async (status, presence, more) => {
      const { user, open, agent, other, socket, helper, panel, writes } = await setup(
        status,
        presence,
      );
      const dialog = await open(more);
      const here = dialog.getByRole("radio", { name: "仅移出当前房间", checked: true });
      expect(dialog.getByText(/#general.*保留配置和其他房间/)).toBeTruthy();
      if (more) {
        await user.click(dialog.getByRole("radio", { name: "从所有房间删除" }));
        await user.click(here);
      }
      const submit = dialog.getByRole("button", { name: "移出本房间" });
      expect(submit.classList.contains("btn-danger")).toBe(false);
      expect(writes()).toEqual([]);
      await user.click(submit);
      await screen.findByText("已移出当前房间。");
      expect(writes()).toEqual([
        expect.objectContaining({
          method: "POST",
          url: expect.stringContaining(`/api/local/agents/${agent.id}/remove-member`),
          owner: "owner-secret",
          body: {
            scope: "room",
            roomId: "general",
            memberId: helper.id,
            revision,
            memberStatus: presence,
            status,
            pid: agent.pid,
            startedAt: agent.startedAt,
          },
        }),
      ]);
      act(() =>
        socket.serverEvent({
          type: "presence.changed",
          participant: { ...helper, status: "offline", hidden: true, roomBlocked: true },
        }),
      );
      expect(panel.queryByText("helper")).toBeNull();
      expect(localApi.agents).toEqual([other, agent]);
      expect(localApi.removedAgents).toEqual([]);
      expect(document.activeElement).toBe(document.getElementById("side-tab-members"));
    });

    it("本房间有任务时说明原因并禁用移出，不自动转到全局删除", async () => {
      const { user, open, writes } = await setup("running", "busy");
      const dialog = await open();
      expect(dialog.getByRole("radio", { name: "仅移出当前房间", checked: true })).toBeTruthy();
      expect(dialog.getByText(/请先完成或停止 #general/, { selector: "small" })).toBeTruthy();
      const submit = dialog.getByRole("button", { name: "移出本房间" });
      expect(submit).toHaveProperty("disabled", true);
      await user.click(submit);
      expect(writes()).toEqual([]);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    });

    it.each([true, false])("未结束的提问也阻止移出，结束后可移出，已结束=%s", async (finished) => {
      const { open, task, user, writes } = await setup("running", "offline");
      task(finished);
      const dialog = await open();
      expect(dialog.getByRole("button", { name: "移出本房间" })).toHaveProperty(
        "disabled",
        !finished,
      );
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(writes()).toEqual([]);
    });

    it.each([
      ["菜单", false],
      ["菜单", true],
      ["确认框", false],
      ["确认框", true],
    ] as const)("%s 已打开时，移出按钮和说明跟随提问变化，已结束=%s", async (stage, finished) => {
      const { user, row, task, writes } = await setup("running", "online");
      if (finished) task(false);
      fireEvent.contextMenu(row);
      if (stage === "菜单") task(finished);
      await user.click(screen.getByRole("menuitem", { name: "移出或删除…" }));
      const dialog = within(await screen.findByRole("alertdialog"));
      const submit = dialog.getByRole("button", { name: "移出本房间" });
      if (stage === "确认框") {
        expect(submit).toHaveProperty("disabled", finished);
        if (!finished) submit.focus();
        task(finished);
      }
      expect(submit).toHaveProperty("disabled", !finished);
      expect(dialog.getByRole("radio", { name: "仅移出当前房间", checked: true })).toBeTruthy();
      expect(
        dialog.getByText(finished ? /退出 #general/ : /请先完成或停止 #general/, {
          selector: "small",
        }),
      ).toBeTruthy();
      expect(document.activeElement).toBe(dialog.getByRole("button", { name: "取消" }));
      await user.click(submit);
      if (!finished) {
        expect(writes()).toEqual([]);
        await user.keyboard("{Escape}");
      } else {
        await screen.findByText("已移出当前房间。");
        expect(writes().map((r) => r.body)).toEqual([expect.objectContaining({ scope: "room" })]);
      }
    });

    it("弹窗只跟随该成员在本房间的未结束任务，保留所选范围和焦点", async () => {
      const { user, task, open, writes } = await setup("running", "online");
      const dialog = await open(true);
      const submit = () => dialog.getByRole("button", { name: "移出本房间" });
      task(false, { id: "00000000-0000-4000-8000-0000000000d1", roomId: "design" });
      task(false, {
        id: "00000000-0000-4000-8000-0000000000d2",
        agentId: "00000000-0000-4000-8000-000000000003",
      });
      expect(submit()).toHaveProperty("disabled", false);
      const all = dialog.getByRole("radio", { name: "从所有房间删除" });
      await user.click(all);
      task(false);
      const queued = { id: "00000000-0000-4000-8000-0000000000d3", status: "queued" } as const;
      task(false, queued);
      task(true);
      expect(all).toHaveProperty("checked", true);
      expect(document.activeElement).toBe(all);
      expect(dialog.getByRole("button", { name: "下线并删除" })).toHaveProperty("disabled", false);
      await user.click(dialog.getByRole("radio", { name: "仅移出当前房间" }));
      expect(submit()).toHaveProperty("disabled", true);
      task(true, { ...queued, status: "completed" });
      expect(submit()).toHaveProperty("disabled", false);
      await user.keyboard("{Escape}");
      expect(writes()).toEqual([]);
    });

    it("确认后复查名单期间有新任务，提示原因并拦住移出请求", async () => {
      const { user, task, open, writes } = await setup("running", "online");
      const dialog = await open();
      fireEvent.click(dialog.getByRole("button", { name: "移出本房间" }));
      task(false);
      const error = await screen.findByRole("alertdialog", { name: "没能移出 helper" });
      expect(within(error).getByText(/请先完成或停止 #general/)).toBeTruthy();
      expect(writes()).toEqual([]);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(error.isConnected).toBe(false));
    });

    it("同一连接忙碌转空闲后可以直接移出，提交时仍核对成员和连接版本", async () => {
      const { socket, helper, open, writes, user } = await setup("running", "busy");
      const dialog = await open();
      const submit = dialog.getByRole("button", { name: "移出本房间" });
      expect(submit).toHaveProperty("disabled", true);
      const online = { ...helper, status: "online" } as const;
      localApi.roomAgents = [online];
      act(() => socket.serverEvent({ type: "presence.changed", participant: online }));
      expect(submit).toHaveProperty("disabled", false);
      await user.click(submit);
      await screen.findByText("已移出当前房间。");
      expect(writes().map((r) => r.body)).toEqual([
        expect.objectContaining({ scope: "room", memberStatus: "online", revision }),
      ]);
    });

    it.each(["online", "offline"] as const)(
      "同名同运行时的手动接入或旧版成员没有入口 %s",
      async (presence) => {
        const { helper, socket, panel, writes, user } = await setup("running", presence);
        const manual: Participant = { ...helper };
        delete manual.managedRevision;
        act(() => socket.serverEvent({ type: "presence.changed", participant: manual }));
        fireEvent.contextMenu(panel.getByText("helper"));
        expect(
          within(screen.getByRole("menu")).queryByRole("menuitem", { name: "移出或删除…" }),
        ).toBeNull();
        await user.keyboard("{Escape}");
        expect(writes()).toEqual([]);
      },
    );

    it("换组后取消，回到新的更多按钮，只滚动成员列表直到整行可见", async () => {
      const { user, open, socket, helper, writes } = await setup("running", "online");
      await open(true);
      act(() =>
        socket.serverEvent({
          type: "presence.changed",
          participant: { ...helper, status: "offline" },
        }),
      );
      const row = document.getElementById(`side-member-${helper.id}`)!;
      const list = row.closest<HTMLElement>(".member-list")!;
      const more = row.querySelector<HTMLElement>(".member-more")!;
      vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 92, 280, 423));
      vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 806, 280, 52));
      vi.spyOn(more, "getBoundingClientRect").mockReturnValue(new DOMRect(244, 816, 32, 32));
      const outer = list.parentElement!;
      const original = outer.scrollTop;
      await user.keyboard("{Escape}");
      await waitFor(() => expect(document.activeElement).toBe(more));
      expect(list.scrollTop).toBe(858 - 515);
      expect(outer.scrollTop).toBe(original);
      expect(writes()).toEqual([]);
    });

    it.each(["room", "all"])("同 ID、同状态的重连也作废旧确认 %s", async (scope) => {
      const { user, open, helper, writes } = await setup("running", "online");
      const dialog = await open();
      localApi.roomAgents = [
        { ...helper, managedRevision: "00000000-0000-4000-8000-000000000082" },
      ];
      if (scope === "all") await user.click(dialog.getByRole("radio", { name: "从所有房间删除" }));
      await user.click(
        dialog.getByRole("button", { name: scope === "all" ? "下线并删除" : "移出本房间" }),
      );
      await screen.findByText(/Agent 状态已变化/);
      expect(writes()).toEqual([]);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    });

    it.each([
      ["stopped", "online", "opencode"],
      ["crashed", "busy", "opencode"],
      ["stopped", "online", "claude"],
      ["running", "online", "claude"],
      ["stopped", "offline", "claude"],
    ] as const)(
      "%s / %s 同名成员与本机运行状态或运行时不符（%s）时没有入口",
      async (status, presence, provider) => {
        const { row, user, writes } = await setup(status, presence, provider);
        fireEvent.contextMenu(row);
        expect(
          within(screen.getByRole("menu")).queryByRole("menuitem", { name: "移出或删除…" }),
        ).toBeNull();
        await user.keyboard("{Escape}");
        expect(writes()).toEqual([]);
      },
    );

    it.each([true, false])(
      "确认期间在线成员离线，取消或关闭提示回到重建的行或更多按钮，更多按钮=%s",
      async (more) => {
        const { open, row, helper, user, writes, panel, socket } = await setup("running", "online");
        const dialog = await open(more);
        act(() =>
          socket.serverEvent({
            type: "presence.changed",
            participant: { ...helper, status: "offline" },
          }),
        );
        expect(row.isConnected).toBe(false);
        if (more) {
          await user.click(dialog.getByRole("button", { name: "移出本房间" }));
          await screen.findByText(/Agent 状态已变化/);
        }
        await user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
        const entry = more
          ? panel.getByRole("button", { name: "helper 的更多操作" })
          : panel.getByText("helper").closest(".member");
        expect(document.activeElement).toBe(entry);
        expect(writes()).toEqual([]);
      },
    );

    it.each(["room", "all"])("确认期间房间成员换成同名的另一位，复查拦截 %s", async (scope) => {
      const { user, open, helper, writes } = await setup("running", "online");
      const dialog = await open();
      localApi.roomAgents = [{ ...helper, id: "00000000-0000-4000-8000-000000000033" }];
      if (scope === "all") await user.click(dialog.getByRole("radio", { name: "从所有房间删除" }));
      await user.click(
        dialog.getByRole("button", { name: scope === "all" ? "下线并删除" : "移出本房间" }),
      );
      await screen.findByText(/Agent 状态已变化/);
      expect(writes()).toEqual([]);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    });

    it.each([
      { status: "stopped" as const, pid: null },
      { pid: 4243 },
      { startedAt: "2025-01-01T00:00:00.000Z" },
    ])("确认期间同名本机进程停止或重启，不删除配置 %j", async (change) => {
      const { user, open, agent, writes } = await setup("running", "online");
      const dialog = await open();
      await user.click(dialog.getByRole("radio", { name: "从所有房间删除" }));
      Object.assign(agent, change);
      await user.click(dialog.getByRole("button", { name: "下线并删除" }));
      await screen.findByText(/Agent 状态已变化/);
      expect(writes()).toEqual([]);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    });

    it("只移出本房间失败时保留配置，关闭提示回到入口，重新打开仍默认仅移出", async () => {
      const { open, user, panel, writes, row, agent } = await setup("running", "online");
      const dialog = await open();
      localApi.deleteAgentFailure = "房间服务暂时不可用";
      await user.click(dialog.getByRole("button", { name: "移出本房间" }));
      const failure = within(await screen.findByRole("alertdialog", { name: "没能移出 helper" }));
      expect(failure.getByText("房间服务暂时不可用")).toBeTruthy();
      await user.click(failure.getByRole("button", { name: "关闭" }));
      expect(writes()).toEqual([
        expect.objectContaining({
          method: "POST",
          body: expect.objectContaining({ scope: "room", revision }),
        }),
      ]);
      expect(localApi.agents).toContain(agent);
      expect(panel.getByText("helper")).toBeTruthy();
      expect(document.activeElement).toBe(row);
      const retry = await open();
      expect(retry.getByRole("radio", { name: "仅移出当前房间", checked: true })).toBeTruthy();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    });

    it.each([
      ["running", "busy", "下线并删除"],
      ["running", "online", "下线并删除"],
      ["starting", "offline", "下线并删除"],
      ["stopped", "offline", "删除"],
      ["crashed", "offline", "删除"],
    ] as const)(
      "%s / %s 确认「%s」后只请求删除该 ID，保留重新接入入口",
      async (status, presence, label) => {
        const { user, open, agent, other, socket, helper, panel, writes } = await setup(
          status,
          presence,
        );
        const dialog = await open();
        expect(screen.queryByRole("menu")).toBeNull();
        expect(dialog.getByText(/历史消息和白板都会保留/)).toBeTruthy();
        expect(dialog.getByText(/删除本机接入配置/)).toBeTruthy();
        expect(Boolean(dialog.queryByText(/中断正在执行的任务/))).toBe(label === "下线并删除");
        expect(document.activeElement).toBe(dialog.getByRole("button", { name: "取消" }));
        expect(dialog.getByRole("radio", { name: "仅移出当前房间", checked: true })).toBeTruthy();
        expect(dialog.queryByRole("button", { name: label })).toBeNull();
        await user.click(dialog.getByRole("radio", { name: "从所有房间删除" }));
        expect(dialog.getByRole("button", { name: label }).classList.contains("btn-danger")).toBe(
          true,
        );
        expect(writes()).toEqual([]);
        await user.click(dialog.getByRole("button", { name: label }));
        await screen.findByText("Agent 已删除。");
        expect(writes()).toEqual([
          expect.objectContaining({
            method: "POST",
            url: expect.stringMatching(new RegExp(`/api/local/agents/${agent.id}/remove-member$`)),
            body: {
              scope: "all",
              roomId: "general",
              memberId: helper.id,
              revision,
              memberStatus: presence,
              status,
              pid: agent.pid,
              startedAt: agent.startedAt,
            },
            owner: "owner-secret",
          }),
        ]);
        expect(localApi.agents).toEqual([other]);
        act(() =>
          socket.serverEvent({
            type: "presence.changed",
            participant: { ...helper, status: "offline" },
          }),
        );
        expect(await panel.findByRole("button", { name: "重新接入 helper" })).toBeTruthy();
        expect(document.activeElement).toBe(document.getElementById("side-tab-members"));
      },
    );

    it("矮屏上菜单和选项或确认按钮可能重叠，原位连点不能改选或提交", async () => {
      const { row, writes } = await setup("stopped", "offline");
      const click = (target: HTMLElement, timeStamp: number) => {
        const event = new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          detail: 1,
          clientX: 472,
          clientY: 204,
        });
        Object.defineProperty(event, "timeStamp", { value: timeStamp });
        fireEvent(target, event);
      };
      fireEvent.contextMenu(row);
      click(screen.getByRole("menuitem", { name: "移出或删除…" }), 1000);
      const dialog = within(await screen.findByRole("alertdialog"));
      click(dialog.getByText("从所有房间删除"), 1100);
      expect(dialog.getByRole("radio", { name: "仅移出当前房间", checked: true })).toBeTruthy();
      click(dialog.getByRole("button", { name: "移出本房间" }), 1120);
      expect(writes()).toEqual([]);
      fireEvent.click(dialog.getByRole("radio", { name: "从所有房间删除" }));
      const confirm = dialog.getByRole("button", { name: "删除" });
      confirm.focus();
      click(confirm, 1150);
      expect(document.activeElement).toBe(dialog.getByRole("button", { name: "取消" }));
      expect(writes()).toEqual([]);
      click(confirm, 1600);
      await screen.findByText("Agent 已删除。");
      expect(writes()).toHaveLength(1);
    });

    it("更多按钮可切换；按 Esc、点遮罩或默认回车都取消并回焦，不下线", async () => {
      const { user, panel, open, writes, row } = await setup("running", "busy");
      fireEvent.contextMenu(panel.getByText("other"));
      expect(screen.queryByRole("menuitem", { name: "移出或删除…" })).toBeNull();
      await user.keyboard("{Escape}");
      const more = panel.getByRole("button", { name: "helper 的更多操作" });
      await user.click(more);
      expect(more.getAttribute("aria-expanded")).toBe("true");
      await user.click(more);
      expect(screen.queryByRole("menu")).toBeNull();
      expect(more.getAttribute("aria-expanded")).toBe("false");
      await user.click(more);
      await user.keyboard("{ArrowUp}{Enter}");
      await screen.findByRole("alertdialog");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(document.activeElement).toBe(more);
      await open();
      await user.click(document.querySelector(".confirm-dialog-scrim")!);
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(document.activeElement).toBe(row);
      await open();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(document.activeElement).toBe(row);
      expect(writes()).toEqual([]);
    });

    it("离线确认期间重新启动，不沿用旧确认；服务器拒绝时保留成员和错误原因", async () => {
      const { user, open, agent, writes, panel } = await setup("stopped", "offline");
      const first = await open();
      await user.click(first.getByRole("radio", { name: "从所有房间删除" }));
      agent.status = "running";
      await user.click(first.getByRole("button", { name: "删除" }));
      await screen.findByText(/Agent 状态已变化/);
      expect(writes()).toEqual([]);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      localApi.deleteAgentFailure = "请稍后重试";
      const retry = await open();
      await user.click(retry.getByRole("radio", { name: "从所有房间删除" }));
      await user.click(retry.getByRole("button", { name: "下线并删除" }));
      const failure = within(await screen.findByRole("alertdialog", { name: "没能删除 helper" }));
      expect(failure.getByText("请稍后重试")).toBeTruthy();
      await user.click(failure.getByRole("button", { name: "关闭" }));
      expect(writes()).toEqual([
        expect.objectContaining({
          method: "POST",
          body: expect.objectContaining({ scope: "all", revision }),
        }),
      ]);
      expect(panel.getByRole("button", { name: "helper 的设置" })).toBeTruthy();
    });
  });

  it("成员右键菜单里的「换新会话」：调本机接口并提示结果，已安排时变灰，不在线时说明原因", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    localApi.enabled = true;
    localApi.agents = [localAgent({ name: "local-one", status: "running" })];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const local = {
      ...participant("00000000-0000-4000-8000-000000000003", "local-one", "agent"),
      provider: "claude" as const,
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, local],
        messages: [],
        latestSeq: 0,
      }),
    );
    const memberRow = () =>
      screen
        .getAllByText("local-one")
        .map((node) => node.closest(".member-row"))
        .find(Boolean)!;
    const openMenu = () => fireEvent.contextMenu(memberRow(), { clientX: 300, clientY: 200 });

    // 空闲：换了就换，提示下一轮从新会话开始
    openMenu();
    const item = () => within(screen.getByRole("menu", { name: "local-one" }));
    await user.click(item().getByRole("menuitem", { name: "换新会话" }));
    await waitFor(() => expect(localApi.newSessionRequests).toEqual([{ roomId: "general" }]));
    const toast = () => document.querySelector(".goto-toast")?.textContent;
    await waitFor(() => expect(toast()).toBe("已给 local-one 换新会话，下一轮从新会话开始。"));

    // 正忙：说明做完再换
    act(() =>
      socket.serverEvent({ type: "presence.changed", participant: { ...local, status: "busy" } }),
    );
    openMenu();
    expect(item().getByRole("menuitem", { name: /换新会话/ }).textContent).toBe(
      "换新会话做完任务后",
    );
    localApi.newSessionQueued = true;
    await user.click(item().getByRole("menuitem", { name: /换新会话/ }));
    await waitFor(() => expect(toast()).toBe("已安排：local-one 手上的任务做完就换新会话。"));

    // 服务端说已安排：菜单项显示已安排、不能再点
    act(() =>
      socket.serverEvent({
        type: "presence.changed",
        participant: { ...local, newSessionPending: true },
      }),
    );
    openMenu();
    const scheduled = item().getByRole("menuitem", { name: "已安排换新会话" });
    expect((scheduled as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // 不在线：原因照常弹出来
    localApi.newSessionError = "local-one 现在不在线，启动它之后再换新会话。";
    act(() => socket.serverEvent({ type: "presence.changed", participant: local }));
    openMenu();
    await user.click(item().getByRole("menuitem", { name: "换新会话" }));
    expect((await screen.findByRole("alert")).textContent).toContain("现在不在线");
  });

  it("子会话换新会话：已结束的 waiting_human 不误标忙碌，服务端降级整房（scoped=false）时提示整房口径", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    localApi.enabled = true;
    localApi.agents = [localAgent({ name: "local-one", status: "running" })];
    const subId = "99999999-9999-4999-8999-999999999999";
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const local = {
      ...participant("00000000-0000-4000-8000-000000000003", "local-one", "agent"),
      provider: "claude" as const,
      status: "online" as const,
    };
    act(() => {
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, local],
        messages: [],
        latestSeq: 1,
        invocations: [
          {
            id: "inv-ended-ask",
            roomId: "general",
            sessionId: subId,
            messageId: "00000000-0000-4000-8000-000000000101",
            agentId: local.id,
            agentName: "local-one",
            requesterName: "Alice",
            requesterType: "human",
            status: "waiting_human",
            attempts: 1,
            createdAt: "2026-12-24T00:00:00.000Z",
            updatedAt: "2026-12-24T00:00:05.000Z",
            finishedAt: "2026-12-24T00:00:05.000Z",
          },
        ],
      });
      socket.serverEvent({
        type: "rooms.changed",
        room: {
          ...roomSummary("general"),
          latestSeq: 2,
          sessions: [
            { id: "main", title: "", firstSeq: 1, latestSeq: 1, unreadSeq: 1, archived: false },
            {
              id: subId,
              title: "性能排查",
              firstSeq: 2,
              latestSeq: 2,
              unreadSeq: 2,
              archived: false,
            },
          ],
        },
      });
    });

    // 切入子会话「性能排查」
    const subButton = [
      ...document.querySelectorAll<HTMLButtonElement>(".session-branch .session-row"),
    ].find((button) => button.textContent?.includes("性能排查"))!;
    expect(subButton).toBeTruthy();
    await user.click(subButton);
    const memberRow = () =>
      screen
        .getAllByText("local-one")
        .map((node) => node.closest(".member-row"))
        .find(Boolean)!;
    const openMenu = () => fireEvent.contextMenu(memberRow(), { clientX: 300, clientY: 200 });
    const item = () => within(screen.getByRole("menu", { name: "local-one" }));
    const toast = () => document.querySelector(".goto-toast")?.textContent;

    // 1. waiting_human 已有 finishedAt（回合已结束，只等人答）：菜单不得误标「做完任务后」
    openMenu();
    expect(item().getByRole("menuitem", { name: "换新会话" }).textContent).toBe("换新会话");

    // 2. 服务端返回 scoped: false（不支持并发的 Bridge 降级整房换新）：提示整房口径而非单子会话
    localApi.newSessionScoped = false;
    await user.click(item().getByRole("menuitem", { name: "换新会话" }));
    await waitFor(() =>
      expect(localApi.newSessionRequests).toEqual([{ roomId: "general", sessionId: subId }]),
    );
    await waitFor(() => expect(toast()).toBe("已给 local-one 换新会话，下一轮从新会话开始。"));

    // 3. 服务端返回 scoped: true（支持并发的 Bridge 单子会话换新）：提示包含子会话名
    localApi.newSessionScoped = true;
    openMenu();
    await user.click(item().getByRole("menuitem", { name: "换新会话" }));
    await waitFor(() =>
      expect(toast()).toBe("已给 local-one 在「性能排查」换新会话，下一轮从新会话开始。"),
    );
  });

  it("从齿轮打开设置立即聚焦身份，Esc 关闭回到齿轮，齿轮上的按键不触发提及", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    localApi.enabled = true;
    localApi.agents = [localAgent({ name: "local-one", status: "running" })];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const local = {
      ...participant("00000000-0000-4000-8000-000000000003", "local-one", "agent"),
      provider: "claude" as const,
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, local],
        messages: [],
        latestSeq: 0,
      }),
    );
    const panel = document.querySelector<HTMLElement>("#side-panel-members")!;
    const gear = await within(panel).findByRole("button", { name: "local-one 的设置" });
    await user.click(gear);
    const dialog = await screen.findByRole("dialog", { name: "local-one 的设置" });
    const identity = within(dialog).getByRole("textbox", { name: "身份" });
    expect(document.activeElement).toBe(identity);
    await user.keyboard("{Enter}测试{Escape}");
    expect(identity).toHaveProperty("value", "");
    expect(document.activeElement).toBe(identity);
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "local-one 的设置" })).toBeNull(),
    );
    expect(document.activeElement).toBe(gear);
    // 回车、空格照旧不交给外面那一行（那一行会把这一下当成点成员）
    await user.click(gear);
    await screen.findByRole("dialog", { name: "local-one 的设置" });
    fireEvent.keyDown(gear, { key: " " });
    expect(screen.getByRole("dialog", { name: "local-one 的设置" })).toBeTruthy();
    expect(screen.getByLabelText<HTMLTextAreaElement>("消息").value).toBe("");
    // 齿轮本身也不能拦截 Esc。
    fireEvent.keyDown(gear, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "local-one 的设置" })).toBeNull();
    expect(document.activeElement).toBe(gear);
  });

  it("syncs read positions through the server: migrates local ones and follows other devices", async () => {
    localStorage.setItem("superhive.username", "Alice");
    // 升级前这台设备只在本地记着 frontend 读到 4，Server 上只有 2
    localStorage.setItem("superhive.read-seq.frontend", "4");
    crossRoom.readState = { rooms: { frontend: 2 } };
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );
    const roomsPanel = screen.getByLabelText("房间列表");
    await waitFor(() => expect(within(roomsPanel).getByText("# frontend")).toBeTruthy());
    // 两边取较大值，本地更新的写回 Server
    await waitFor(() => expect(crossRoom.readStateWrites).toEqual([{ rooms: { frontend: 4 } }]));

    act(() =>
      socket.serverEvent({
        type: "room.activity",
        roomId: "frontend",
        latestSeq: 4,
        onlineCount: 1,
      }),
    );
    expect(screen.queryByLabelText("# frontend 有未读消息")).toBeNull();
    act(() =>
      socket.serverEvent({
        type: "room.activity",
        roomId: "frontend",
        latestSeq: 6,
        onlineCount: 1,
      }),
    );
    expect(screen.getByLabelText("# frontend 有未读消息")).toBeTruthy();

    // 另一台设备上读了：Server 推过来，未读点马上消失，本地缓存也跟上
    act(() => socket.serverEvent({ type: "read-state.changed", rooms: { frontend: 6 } }));
    expect(screen.queryByLabelText("# frontend 有未读消息")).toBeNull();
    expect(localStorage.getItem("superhive.read-seq.frontend")).toBe("6");
    // 别的设备推来的不再写回
    expect(crossRoom.readStateWrites).toHaveLength(1);

    // 读到 6 之后只来了系统提示（改名、自动设主 Agent）：Server 的 unreadSeq 不动，不亮未读点
    act(() =>
      socket.serverEvent({
        type: "room.activity",
        roomId: "frontend",
        latestSeq: 8,
        unreadSeq: 6,
        onlineCount: 1,
      }),
    );
    expect(screen.queryByLabelText("# frontend 有未读消息")).toBeNull();
    // 之后又来了普通消息：照常算未读
    act(() =>
      socket.serverEvent({
        type: "room.activity",
        roomId: "frontend",
        latestSeq: 9,
        unreadSeq: 9,
        onlineCount: 1,
      }),
    );
    expect(screen.getByLabelText("# frontend 有未读消息")).toBeTruthy();
    act(() => socket.serverEvent({ type: "read-state.changed", rooms: { frontend: 9 } }));
    expect(screen.queryByLabelText("# frontend 有未读消息")).toBeNull();

    // 页面在后台时来的消息不算读过（不然开着没看的这台会把别的设备上的未读也清掉），回到前台补记
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    act(() =>
      socket.serverEvent({
        type: "message.created",
        message: {
          id: "00000000-0000-4000-8000-000000000031",
          seq: 9,
          roomId: "general",
          senderId: "00000000-0000-4000-8000-000000000009",
          senderName: "Bob",
          senderType: "human",
          content: "后台时来的",
          mentions: [],
          traceId: "00000000-0000-4000-8000-000000000032",
          hopCount: 0,
          createdAt: new Date().toISOString(),
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(crossRoom.readStateWrites).toHaveLength(1);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() =>
      expect(crossRoom.readStateWrites).toEqual([
        { rooms: { frontend: 4 } },
        { rooms: { general: 9 } },
      ]),
    );
  });

  it("switches rooms, shows unread dots, and creates rooms from the sidebar", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    expect(JSON.parse(socket.sent[0]!)).toMatchObject({
      type: "participant.join",
      roomId: "general",
    });

    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );

    const roomsPanel = screen.getByLabelText("房间列表");
    await waitFor(() => expect(within(roomsPanel).getByText("# frontend")).toBeTruthy());

    act(() =>
      socket.serverEvent({
        type: "room.activity",
        roomId: "frontend",
        latestSeq: 5,
        onlineCount: 1,
      }),
    );
    expect(screen.getByLabelText("# frontend 有未读消息")).toBeTruthy();

    await user.click(within(roomsPanel).getByRole("button", { name: /# frontend/ }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const frontendSocket = FakeWebSocket.instances[1]!;
    act(() => frontendSocket.open());
    expect(JSON.parse(frontendSocket.sent[0]!)).toMatchObject({
      type: "participant.join",
      roomId: "frontend",
    });
    expect(localStorage.getItem("superhive.room")).toBe("frontend");
    expect(window.location.hash).toBe("#frontend");

    const frontendSelf = { ...self, roomId: "frontend" };
    act(() =>
      frontendSocket.serverEvent({
        type: "room.snapshot",
        self: frontendSelf,
        participants: [frontendSelf],
        messages: [
          {
            id: "00000000-0000-4000-8000-000000000020",
            roomId: "frontend",
            seq: 5,
            senderId: "00000000-0000-4000-8000-000000000001",
            senderName: "Alice",
            senderType: "human",
            content: "frontend 房间的第一条消息",
            mentions: [],
            traceId: "00000000-0000-4000-8000-000000000021",
            hopCount: 0,
            createdAt: new Date().toISOString(),
          },
        ],
        latestSeq: 5,
      }),
    );
    await waitFor(() => expect(localStorage.getItem("superhive.read-seq.frontend")).toBe("5"));
    expect(screen.queryByLabelText("# frontend 有未读消息")).toBeNull();

    await user.click(screen.getByRole("button", { name: "接入 Agent" }));
    await user.click(screen.getByRole("radio", { name: /Codex/ }));
    await user.click(screen.getByRole("button", { name: "下一步" }));
    expect(
      screen.getByText((_, element) =>
        Boolean(
          element?.matches(".command code") &&
          element.textContent?.includes("--name Alice-codex") &&
          !element.textContent.includes("--room"),
        ),
      ),
    ).toBeTruthy();
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "新建房间" }));
    const roomDialog = screen.getByRole("dialog", { name: "新建房间" });
    await user.type(within(roomDialog).getByLabelText(/房间 ID/), "design");
    await user.click(within(roomDialog).getByRole("button", { name: "创建房间" }));

    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([, init]) => (init as RequestInit | undefined)?.method === "POST",
      );
      expect(postCall).toBeTruthy();
      expect(JSON.parse(String((postCall![1] as RequestInit).body))).toMatchObject({
        id: "design",
        name: "design",
        createdBy: "Alice",
      });
    });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(3));
    const designSocket = FakeWebSocket.instances[2]!;
    act(() => designSocket.open());
    expect(JSON.parse(designSocket.sent[0]!)).toMatchObject({
      type: "participant.join",
      roomId: "design",
    });
    expect(localStorage.getItem("superhive.room")).toBe("design");
    expect(window.location.hash).toBe("#design");
  });

  it("lets a user recall their own message and renders tombstones for everyone", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());

    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const agent = participant("00000000-0000-4000-8000-000000000002", "backend-agent", "agent");
    const base = {
      roomId: "general",
      mentions: [] as string[],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: new Date().toISOString(),
    };
    const mine = {
      ...base,
      id: "00000000-0000-4000-8000-000000000010",
      seq: 1,
      senderId: self.id,
      senderName: "Alice",
      senderType: "human" as const,
      content: "发错群了，密钥是 sk-secret",
    };
    const theirs = {
      ...base,
      id: "00000000-0000-4000-8000-000000000020",
      seq: 2,
      senderId: agent.id,
      senderName: "backend-agent",
      senderType: "agent" as const,
      content: "收到",
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, agent],
        messages: [mine, theirs],
        latestSeq: 2,
      }),
    );
    // 消息列表渲染在 shadow root 内，screen 查询不到
    const list = () =>
      within(document.querySelector(".message-list")!.shadowRoot as unknown as HTMLElement);
    await waitFor(() => expect(list().getByText("发错群了，密钥是 sk-secret")).toBeTruthy());

    // 只有自己的消息有撤回入口
    const recallButtons = list().getAllByRole("button", { name: "撤回这条消息" });
    expect(recallButtons).toHaveLength(1);
    const mentionButton = list().getByRole("button", { name: "在输入框中提及 backend-agent" });
    // 重复点击同一个人只 @ 一次
    await user.click(mentionButton);
    await user.click(mentionButton);
    expect((screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement).value).toBe(
      "@backend-agent ",
    );

    // 还有 Agent 在做这条消息派的活：确认里默认「撤回并停止」，也可以只撤回
    const now = new Date().toISOString();
    // 只是在排队：撤回后本来就不会执行，没有「只撤回」可选；说明直接显示出来（触屏看不到悬停提示）
    act(() =>
      socket.serverEvent({
        type: "invocation.updated",
        invocation: {
          id: "00000000-0000-4000-8000-0000000000b1",
          roomId: "general",
          messageId: mine.id,
          agentId: agent.id,
          agentName: "backend-agent",
          requesterName: "Alice",
          requesterType: "human",
          status: "queued",
          attempts: 1,
          createdAt: now,
          updatedAt: now,
        },
      }),
    );
    await user.click(recallButtons[0]!);
    const queuedConfirm = list().getByRole("group", { name: "确认撤回" });
    expect(within(queuedConfirm).queryByRole("button", { name: "只撤回" })).toBeNull();
    expect(queuedConfirm.textContent).toContain("已经改的文件、跑过的命令不会撤销");
    await user.click(within(queuedConfirm).getByRole("button", { name: "取消" }));
    act(() =>
      socket.serverEvent({
        type: "invocation.updated",
        invocation: {
          id: "00000000-0000-4000-8000-0000000000b1",
          roomId: "general",
          messageId: mine.id,
          agentId: agent.id,
          agentName: "backend-agent",
          requesterName: "Alice",
          requesterType: "human",
          status: "running",
          attempts: 1,
          createdAt: now,
          updatedAt: now,
          startedAt: now,
        },
      }),
    );
    await user.click(list().getByRole("button", { name: "撤回这条消息" }));
    const stopConfirm = list().getByRole("group", { name: "确认撤回" });
    expect(stopConfirm.textContent).toContain("撤回并停止 @backend-agent 的任务？");
    expect(within(stopConfirm).getByRole("button", { name: "只撤回" })).toBeTruthy();
    const sentBeforeStop = socket.sent.length;
    await user.click(within(stopConfirm).getByRole("button", { name: "撤回并停止" }));
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
      type: "message.delete",
      messageId: mine.id,
      stop: true,
    });
    expect(socket.sent).toHaveLength(sentBeforeStop + 1);
    act(() =>
      socket.serverEvent({
        type: "invocation.updated",
        invocation: {
          id: "00000000-0000-4000-8000-0000000000b1",
          roomId: "general",
          messageId: mine.id,
          agentId: agent.id,
          agentName: "backend-agent",
          requesterName: "Alice",
          requesterType: "human",
          status: "completed",
          attempts: 1,
          createdAt: now,
          updatedAt: now,
          finishedAt: now,
        },
      }),
    );

    // 二次确认：先取消，再确认
    await user.click(list().getByRole("button", { name: "撤回这条消息" }));
    const confirm = list().getByRole("group", { name: "确认撤回" });
    await user.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(list().queryByRole("group", { name: "确认撤回" })).toBeNull();
    const sentBefore = socket.sent.length;
    await user.click(list().getByRole("button", { name: "撤回这条消息" }));
    await user.click(
      within(list().getByRole("group", { name: "确认撤回" })).getByRole("button", { name: "撤回" }),
    );
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ type: "message.delete", messageId: mine.id });
    expect(socket.sent).toHaveLength(sentBefore + 1);

    // 服务端广播墓碑：正文消失、操作按钮消失、显示占位
    act(() =>
      socket.serverEvent({
        type: "message.deleted",
        message: { ...mine, content: "", mentions: [], deletedAt: new Date().toISOString() },
      }),
    );
    expect(list().queryByText("发错群了，密钥是 sk-secret")).toBeNull();
    expect(list().getByText("你撤回了一条消息")).toBeTruthy();
    expect(list().queryByRole("button", { name: "撤回这条消息" })).toBeNull();

    act(() =>
      socket.serverEvent({
        type: "message.deleted",
        message: { ...theirs, content: "", mentions: [], deletedAt: new Date().toISOString() },
      }),
    );
    expect(list().getByText("backend-agent 撤回了一条消息")).toBeTruthy();
    expect(list().queryByRole("button", { name: "在输入框中提及 backend-agent" })).toBeNull();

    act(() =>
      socket.serverEvent({
        type: "error",
        code: "FORBIDDEN",
        message: "Only the sender can recall a message.",
      }),
    );
    expect(screen.getByRole("alert").textContent).toContain("只能撤回自己发送的消息");
  });

  it("purges recalled traces from state and ignores any later steps", async () => {
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const agent = participant("00000000-0000-4000-8000-000000000002", "worker", "agent");
    const now = new Date().toISOString();
    const message: ChatMessage = {
      id: "00000000-0000-4000-8000-000000000010",
      roomId: "general",
      seq: 1,
      senderId: self.id,
      senderName: self.username,
      senderType: "human",
      content: "@worker task",
      mentions: ["worker"],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: now,
    };
    const task: Invocation = {
      id: "00000000-0000-4000-8000-000000000020",
      roomId: "general",
      messageId: message.id,
      agentId: agent.id,
      agentName: agent.username,
      requesterName: self.username,
      requesterType: "human",
      status: "running",
      attempts: 1,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
    };
    const step = {
      id: "step",
      kind: "text" as const,
      text: "Secret execution narrative",
      startedAt: now,
    };
    act(() => {
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, agent],
        messages: [message],
        latestSeq: 1,
        invocations: [task],
        features: ["trace"],
      });
      socket.serverEvent({
        type: "invocation.trace",
        roomId: "general",
        invocationId: task.id,
        steps: [step],
      });
    });
    const root = document.querySelector(".message-list")!.shadowRoot!;
    await waitFor(() => expect(root.textContent).toContain(step.text));
    act(() => {
      socket.serverEvent({
        type: "message.deleted",
        message: { ...message, content: "", mentions: [], deletedAt: now },
      });
      socket.serverEvent({
        type: "invocation.updated",
        invocation: { ...task, messageRecalled: true },
      });
      socket.serverEvent({
        type: "invocation.trace",
        roomId: "general",
        invocationId: task.id,
        steps: [step],
      });
    });
    expect(root.textContent).not.toContain(step.text);
    expect(root.textContent).toContain("任务仍在继续");
    act(() => {
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, agent],
        messages: [message],
        latestSeq: 1,
        invocations: [task],
        features: ["trace"],
      });
    });
    expect(root.textContent).not.toContain(step.text);
  });

  it("collapses earlier topics, starts a new topic, and follows a cleared room", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());

    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const base = {
      roomId: "general",
      mentions: [] as string[],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: new Date().toISOString(),
      senderId: self.id,
      senderName: "Alice",
      senderType: "human" as const,
    };
    const message = (seq: number, content: string, kind?: "topic") => ({
      ...base,
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
      seq,
      content,
      ...(kind ? { kind } : {}),
    });
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [
          message(1, "旧话题的讨论"),
          message(2, "Alice 开启了新话题", "topic"),
          message(3, "新话题的讨论"),
        ],
        latestSeq: 3,
      }),
    );
    const list = () =>
      within(document.querySelector(".message-list")!.shadowRoot as unknown as HTMLElement);
    await waitFor(() => expect(list().getByText("新话题的讨论")).toBeTruthy());
    // 更早的话题默认折叠，分隔线说明之前的消息不再是 Agent 上下文
    expect(list().queryByText("旧话题的讨论")).toBeNull();
    const shadow = document.querySelector(".message-list")!.shadowRoot!;
    expect(shadow.querySelector(".topic-divider")?.textContent).toContain("Alice 开启了新话题");
    await user.click(list().getByRole("button", { name: "显示更早的话题（1 条消息）" }));
    expect(list().getByText("旧话题的讨论")).toBeTruthy();

    // 开启新话题：发出 topic.start；收到分隔后按钮置灰，之前的话题重新折叠
    const newTopic = screen.getByRole("button", { name: "新话题" }) as HTMLButtonElement;
    expect(newTopic.disabled).toBe(false);
    await user.click(newTopic);
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ type: "topic.start" });
    act(() =>
      socket.serverEvent({
        type: "message.created",
        message: message(4, "Alice 开启了新话题", "topic"),
      }),
    );
    await waitFor(() => expect(newTopic.disabled).toBe(true));
    expect(list().queryByText("新话题的讨论")).toBeNull();
    expect(list().getByRole("button", { name: "显示更早的话题（3 条消息）" })).toBeTruthy();

    // 房主清空了房间：本地只剩清空后的分隔
    act(() =>
      socket.serverEvent({
        type: "room.cleared",
        message: message(9, "Alice 清空了房间", "topic"),
      }),
    );
    await waitFor(() => expect(list().getByText(/Alice 清空了房间/)).toBeTruthy());
    expect(list().queryByRole("button", { name: /显示更早的话题/ })).toBeNull();
    expect(list().queryByText("Alice 开启了新话题", { exact: false })).toBeNull();
  });

  it("drops pruned old messages and shows the notice where they were", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const message = (seq: number, content: string, kind?: "notice") => ({
      roomId: "general",
      mentions: [] as string[],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: new Date().toISOString(),
      senderId: self.id,
      senderName: "Alice",
      senderType: "human" as const,
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
      seq,
      content,
      ...(kind ? { kind } : {}),
    });
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [
          message(1, "第一条旧消息"),
          message(2, "第二条旧消息"),
          message(3, "第三条旧消息"),
          message(4, "还留着的消息"),
          message(5, `[看 #2](#message/${message(2, "").id}/2)`),
        ],
        latestSeq: 5,
        firstSeq: 1,
      }),
    );
    const list = () =>
      within(document.querySelector(".message-list")!.shadowRoot as unknown as HTMLElement);
    await waitFor(() => expect(list().getByText("第一条旧消息")).toBeTruthy());
    act(() =>
      socket.serverEvent({
        type: "messages.pruned",
        roomId: "general",
        seqs: [1, 2, 3],
        notice: message(3, "已按房间设置（保留 30 天）删掉 11月5日之前的 3 条消息", "notice"),
        firstSeq: 3,
      }),
    );
    await waitFor(() => expect(list().queryByText("第一条旧消息")).toBeNull());
    expect(list().queryByText("第三条旧消息")).toBeNull();
    expect(list().getByText(/删掉 11月5日之前的 3 条消息/)).toBeTruthy();
    expect(list().getByText("还留着的消息")).toBeTruthy();
    // 链接指着删掉的那条：说是按保留设置删的，不说「被撤回或房间被清空」
    await userEvent.setup().click(list().getByRole("button", { name: "看 #2" }));
    expect(await screen.findByText("这条消息已按保留设置删除。")).toBeTruthy();
    // 别的房间删的不管
    act(() =>
      socket.serverEvent({ type: "messages.pruned", roomId: "frontend", seqs: [4], firstSeq: 4 }),
    );
    expect(list().getByText("还留着的消息")).toBeTruthy();
    // 一次删掉几十万条（没留提示）：不能因为把 seq 全展开成参数而出错
    act(() =>
      socket.serverEvent({
        type: "messages.pruned",
        roomId: "general",
        seqs: Array.from({ length: 500_000 }, (_, index) => index + 10),
        firstSeq: 4,
      }),
    );
    expect(list().getByText("还留着的消息")).toBeTruthy();
  });

  it("loads earlier messages above without moving the viewport to the very top", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());

    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const base = {
      roomId: "general",
      mentions: [] as string[],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: new Date().toISOString(),
      senderId: self.id,
      senderName: "Alice",
      senderType: "human" as const,
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: Array.from({ length: 120 }, (_, index) => ({
          ...base,
          id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
          seq: index + 1,
          content: `第 ${index + 1} 条`,
        })),
        latestSeq: 120,
      }),
    );
    const container = document.querySelector(".message-list")! as HTMLElement;
    const list = () => within(container.shadowRoot as unknown as HTMLElement);
    await waitFor(() => expect(list().getByText("第 120 条")).toBeTruthy());
    expect(list().queryByText("第 1 条")).toBeNull();
    expect(list().getByRole("button", { name: "加载更早的消息" })).toBeTruthy();

    // jsdom 没有布局：让 scrollHeight 随已挂载消息数增长、scrollTop 可存取，验证锚定算式
    const height = () => container.shadowRoot!.querySelectorAll("[data-message-id]").length * 40;
    let scrollTop = 200;
    Object.defineProperty(container, "scrollHeight", { configurable: true, get: height });
    Object.defineProperty(container, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    // 恢复走 scrollTo({ behavior: "instant" })（容器 CSS 是 scroll-behavior: smooth）；
    // jsdom 的 scrollTo 不实现，替换成与 scrollTop 同一存储的桩
    container.scrollTo = ((options: ScrollToOptions) => {
      scrollTop = options.top ?? 0;
    }) as typeof container.scrollTo;

    await user.click(list().getByRole("button", { name: "加载更早的消息" }));
    expect(list().getByText("第 1 条")).toBeTruthy();
    // 点击时 25 条已挂载（高 1000，视口在 200）；展开后 120 条（高 4800），
    // 保持「视口到内容底部的距离」800 不变 → scrollTop 应为 4000，而不是停在顶部 0
    expect(height()).toBe(4800);
    expect(scrollTop).toBe(4000);
    // 快照不带 firstSeq（旧服务端）：本地的都展开后不再显示按钮，也不向服务器要
    expect(list().queryByRole("button", { name: "加载更早的消息" })).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes("beforeSeq"))).toBe(
      false,
    );
  });

  it("pages earlier messages in from the server when scrolling up, without losing the reading position", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());

    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const message = (seq: number, kind?: "topic"): ChatMessage => ({
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
      roomId: "general",
      seq,
      // 都是自己发的：往上插入更早的消息时，不能因为「最后一条是自己的」被拉回底部
      senderId: self.id,
      senderName: "Alice",
      senderType: "human",
      content: kind ? `Alice 开启了新话题 ${seq}` : `第 ${seq} 条`,
      mentions: [],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: new Date().toISOString(),
      ...(kind ? { kind } : {}),
    });
    // 房间一共 230 条，第 20 条是话题分隔；快照只带最近 100 条
    artifactsApi.history = Array.from({ length: 230 }, (_, index) =>
      message(index + 1, index + 1 === 20 ? "topic" : undefined),
    );
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: artifactsApi.history.slice(-100),
        latestSeq: 230,
        firstSeq: 1,
      }),
    );
    const container = document.querySelector(".message-list")! as HTMLElement;
    const shadow = container.shadowRoot!;
    const list = () => within(shadow as unknown as HTMLElement);
    await waitFor(() => expect(list().getByText("第 230 条")).toBeTruthy());

    const height = () => shadow.querySelectorAll("[data-message-id]").length * 40;
    let scrollTop = 0;
    Object.defineProperty(container, "scrollHeight", { configurable: true, get: height });
    Object.defineProperty(container, "clientHeight", { configurable: true, get: () => 600 });
    Object.defineProperty(container, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    container.scrollTo = ((options: ScrollToOptions) => {
      scrollTop = options.top ?? 0;
    }) as typeof container.scrollTo;
    const scrollTo = (top: number) => {
      scrollTop = top;
      fireEvent.scroll(container);
    };
    const beforeSeqRequests = () =>
      vi
        .mocked(fetch)
        .mock.calls.map(([input]) => String(input))
        .filter((url) => url.includes("beforeSeq"));

    // 往上滑到顶附近：先把已载入、没挂出来的 75 条放出来（不请求服务器）
    scrollTo(900);
    scrollTo(100);
    await waitFor(() => expect(list().getByText("第 131 条")).toBeTruthy());
    expect(beforeSeqRequests()).toEqual([]);
    // 25 条时视口在 100、到底 900；放出 100 条后到底的距离不变
    expect(scrollTop).toBe(4000 - 900);

    // 再往上：服务器上还有更早的，自动取上一页。第一次失败：写明失败、可以重试，继续滑不自动重取
    // （浏览器里恢复位置的 scrollTo 自己会触发 scroll 事件；jsdom 不会，这里补一次）
    messagesApi.failBefore = 1;
    scrollTo(scrollTop);
    scrollTo(200);
    await waitFor(() =>
      expect(list().getByRole("button", { name: "没加载出来，点这里重试" })).toBeTruthy(),
    );
    expect(beforeSeqRequests()).toEqual([
      "http://localhost:8787/api/rooms/general/messages?beforeSeq=131&limit=100",
    ]);
    scrollTo(300);
    scrollTo(50);
    expect(beforeSeqRequests()).toHaveLength(1);

    // 点重试：加载中写明在加载；回来后插到上方，阅读位置不动、不冒「新消息」
    let release!: () => void;
    messagesApi.gate = new Promise((resolve) => {
      release = resolve;
    });
    await user.click(list().getByRole("button", { name: "没加载出来，点这里重试" }));
    await waitFor(() => expect(list().getByRole("status")).toBeTruthy());
    expect(list().getByRole("status").textContent).toBe("正在加载更早的消息…");
    scrollTop = 120;
    const distance = height() - scrollTop;
    await act(async () => release());
    await waitFor(() => expect(list().getByText("第 31 条")).toBeTruthy());
    expect(beforeSeqRequests()).toHaveLength(2);
    expect(scrollTop).toBe(height() - distance);
    expect(screen.queryByText(/条新消息/)).toBeNull();
    expect(shadow.querySelector(".topic-divider")).toBeNull();

    // 接着往上取到房间第一条。这一页里有话题分隔：分隔之前的那个话题照常折叠，按话题的按钮来
    scrollTo(800);
    scrollTo(10);
    await waitFor(() =>
      expect(shadow.querySelector(".topic-divider")?.textContent ?? "").toContain(
        "Alice 开启了新话题 20",
      ),
    );
    expect(beforeSeqRequests().at(-1)).toBe(
      "http://localhost:8787/api/rooms/general/messages?beforeSeq=31&limit=100",
    );
    expect(list().getByText("第 21 条")).toBeTruthy();
    expect(list().queryByText("第 19 条")).toBeNull();
    expect(list().queryByRole("button", { name: "加载更早的消息" })).toBeNull();
    await user.click(list().getByRole("button", { name: "显示更早的话题（19 条消息）" }));
    expect(list().getByText("第 1 条")).toBeTruthy();
    // 展开后写明已经到最早，不再请求
    expect(list().getByText("已经是最早的消息了")).toBeTruthy();
    expect(list().queryByRole("button", { name: "加载更早的消息" })).toBeNull();
    const requests = beforeSeqRequests().length;
    scrollTo(400);
    scrollTo(0);
    expect(beforeSeqRequests()).toHaveLength(requests);
    // 列表从第 1 条到第 230 条连续、不重复
    const seqs = [...shadow.querySelectorAll("[data-message-id]")].map((element) =>
      Number(element.getAttribute("data-message-id")!.slice(-12)),
    );
    expect(seqs).toEqual(Array.from({ length: 230 }, (_, index) => index + 1));
  });

  it("从搜索跳到很久以前的消息：只挂附近一段，往两头滚接着取，一键回到最新", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const other = participant("00000000-0000-4000-8000-000000000002", "Bob", "human");
    const message = (seq: number, sender = self): ChatMessage => ({
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
      roomId: "general",
      seq,
      senderId: sender.id,
      senderName: sender.username,
      senderType: "human",
      content: seq === 200 ? "第 200 条 旧方案" : `第 ${seq} 条`,
      mentions: [],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: new Date().toISOString(),
    });
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => from + index);
    artifactsApi.history = range(1, 500).map((seq) => message(seq));
    crossRoom.searchable = [artifactsApi.history[199]!];
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, other],
        messages: artifactsApi.history.slice(-100),
        latestSeq: 500,
        firstSeq: 1,
      }),
    );
    const container = document.querySelector(".message-list")! as HTMLElement;
    const shadow = container.shadowRoot!;
    const list = () => within(shadow as unknown as HTMLElement);
    await waitFor(() => expect(list().getByText("第 500 条")).toBeTruthy());
    const seqs = () =>
      [...shadow.querySelectorAll("[data-message-id]")].map((element) =>
        Number(element.getAttribute("data-message-id")!.slice(-12)),
      );
    const latest = seqs();
    // jsdom 没有布局：每条算 40 高
    const height = () => seqs().length * 40;
    let scrollTop = 0;
    Object.defineProperties(container, {
      scrollHeight: { configurable: true, get: height },
      clientHeight: { configurable: true, get: () => 600 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    container.scrollTo = ((options: ScrollToOptions) => {
      scrollTop = options.top ?? 0;
    }) as typeof container.scrollTo;
    const scrollTo = (top: number) => {
      scrollTop = top;
      fireEvent.scroll(container);
    };
    const requests = () =>
      vi
        .mocked(fetch)
        .mock.calls.map(([input]) => String(input))
        .filter((url) => url.includes("/messages?"))
        .map((url) => url.split("?")[1]);
    const jumpBack = async () => {
      // 列表里消息多时按角色在整页里找很慢，直接按选择器取
      fireEvent.keyDown(document.body, { key: "k", metaKey: true });
      const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
      await waitFor(() => expect(dialog()).toBeTruthy());
      fireEvent.change(dialog().querySelector("input")!, { target: { value: "旧方案" } });
      await waitFor(() => expect(dialog().querySelector('[role="option"]')).toBeTruthy());
      fireEvent.click(dialog().querySelector('[role="option"]')!);
      await waitFor(() => expect(list().getByText("第 200 条 旧方案")).toBeTruthy());
    };

    // 目标离最新 300 条：只取它前后两小页，也只挂它附近几十条；直接定位，不一路滚过去
    const scrolled = vi.mocked(Element.prototype.scrollIntoView);
    scrolled.mockClear();
    await jumpBack();
    expect(requests()).toEqual(["beforeSeq=200&limit=50", "afterSeq=199&limit=100"]);
    expect(seqs()).toEqual(range(181, 250));
    expect(scrolled).toHaveBeenCalledWith({ block: "center", behavior: "instant" });
    expect(shadow.querySelector(".highlighted")?.textContent).toContain("第 200 条 旧方案");

    // 别人这时发了新消息：不把人拉走，也不插到这一段后面
    const fresh = message(501, other);
    artifactsApi.history.push(fresh);
    scrollTo(800);
    act(() => socket.serverEvent({ type: "message.created", message: fresh }));
    expect(seqs()).toEqual(range(181, 250));
    expect(document.querySelector(".jump-pill")?.textContent).toBe("↓ 1 条新消息");

    // 分享里的「全选」只选正在看的这一段，不会连同没载入的断档后面一起选上
    fireEvent.click(document.querySelector(".share-fab")!);
    const bar = within(document.querySelector<HTMLElement>(".share-bar")!);
    fireEvent.click(bar.getByText("全选"));
    expect(bar.getByText("已选 150 条")).toBeTruthy();
    fireEvent.click(bar.getByText("清空"));
    fireEvent.click(bar.getByText("退出"));

    // 往上滚：先放出已取回的，再向服务器取（目标还亮着的那两秒里不自动取）
    await waitFor(() => expect(shadow.querySelector(".highlighted")).toBeNull(), {
      timeout: 3000,
    });
    scrollTo(100);
    await waitFor(() => expect(seqs()[0]).toBe(150));
    expect(requests()).toHaveLength(2);
    // 浏览器恢复位置时自己会触发 scroll，jsdom 不会，这里补一次
    scrollTo(scrollTop);
    scrollTo(100);
    await waitFor(() => expect(seqs()[0]).toBe(50));
    expect(requests().at(-1)).toBe("beforeSeq=150&limit=100");

    // 往下滚：也是先放出已取回的，再接着取；没取到时写明，点了才重试
    const bottom = () => scrollTo(height() - 600);
    bottom();
    await waitFor(() => expect(seqs()).toEqual(range(50, 299)));
    messagesApi.failAfter = 1;
    bottom();
    const retry = await list().findByText("没加载出来，点这里重试");
    const failed = requests().length;
    bottom();
    expect(requests()).toHaveLength(failed);
    fireEvent.click(retry);
    await waitFor(() => expect(seqs()).toEqual(range(50, 399)));
    expect(requests().slice(-2)).toEqual(["afterSeq=299&limit=100", "afterSeq=299&limit=100"]);
    // 接上最近的消息：中间不缺、不重复，之后不再请求
    bottom();
    await waitFor(() => expect(seqs()).toEqual(range(50, 501)));
    const connected = requests().length;
    bottom();
    expect(requests()).toHaveLength(connected);

    // 再跳一次，点「回到最新」：直接回到跳转前那样，只挂最近几十条
    scrollTo(4000);
    await jumpBack();
    fireEvent.click(document.querySelector(".jump-to-bottom")!);
    await waitFor(() => expect(seqs().at(-1)).toBe(501));
    expect(seqs()).toHaveLength(latest.length);
    expect(scrollTop).toBe(height());
  });

  it("opens an old message listed by the member filter (no keyword) by loading it first", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const message = (seq: number): ChatMessage => ({
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
      roomId: "general",
      seq,
      senderId: seq === 5 ? "00000000-0000-4000-8000-000000000002" : self.id,
      senderName: seq === 5 ? "Bob" : "Alice",
      senderType: "human",
      content: seq === 5 ? "Bob 很早说的一句" : `第 ${seq} 条`,
      mentions: [],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: new Date().toISOString(),
    });
    artifactsApi.history = Array.from({ length: 200 }, (_, index) => message(index + 1));
    crossRoom.searchable = [artifactsApi.history[4]!];
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: artifactsApi.history.slice(-100),
        latestSeq: 200,
        firstSeq: 1,
      }),
    );
    const shadow = document.querySelector(".message-list")!.shadowRoot!;
    const list = () => within(shadow as unknown as HTMLElement);
    await waitFor(() => expect(list().getByText("第 200 条")).toBeTruthy());

    // 搜索里不输关键词、只选成员：列出来的旧消息点进去，照样带着序号先补拉再跳
    await user.keyboard("{Meta>}k{/Meta}");
    const searchDialog = await screen.findByRole("dialog", { name: "搜索消息" });
    await user.click(within(searchDialog).getByRole("combobox", { name: "成员：全部成员" }));
    await user.click(
      within(screen.getByRole("listbox", { name: "成员" })).getByRole("option", { name: "Bob" }),
    );
    await user.click(await within(searchDialog).findByRole("option", { name: /很早说的一句/ }));
    await waitFor(() => expect(list().getByText("Bob 很早说的一句")).toBeTruthy());
    expect(
      vi
        .mocked(fetch)
        .mock.calls.map(([input]) => String(input))
        .filter((url) => url.includes("/messages?")),
    ).toEqual([
      "http://localhost:8787/api/rooms/general/messages?beforeSeq=5&limit=50",
      "http://localhost:8787/api/rooms/general/messages?afterSeq=4&limit=100",
    ]);
  });

  it("compact receipt links expand their result while long human messages stay open", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const agent = participant("00000000-0000-4000-8000-000000000002", "worker", "agent");
    const makeMessage = (
      messageSeq: number,
      sender: Participant,
      content: string,
    ): ChatMessage => ({
      id: `00000000-0000-4000-8000-${String(5000 + messageSeq).padStart(12, "0")}`,
      roomId: "general",
      seq: messageSeq,
      senderId: sender.id,
      senderName: sender.username,
      senderType: sender.type,
      content,
      mentions: [],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: new Date().toISOString(),
    });
    const result = makeMessage(1, agent, "结论\n" + "完整证据\n".repeat(20));
    const human = makeMessage(2, self, "人的详细要求\n" + "完整要求\n".repeat(20));
    const receipt: ChatMessage = {
      ...makeMessage(3, agent, `@worker 子任务回执 · 已完成\n[结果见 #1](#message/${result.id}/1)`),
      kind: "receipt",
      mentions: ["worker"],
      text: {
        key: "receipt.compact",
        params: {
          requester: "worker",
          status: "已完成",
          task: "验证",
          seq: 1,
          resultMessageId: result.id,
        },
      },
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, agent],
        messages: [result, human, receipt],
        latestSeq: 3,
      }),
    );
    const root = document.querySelector(".message-list")!.shadowRoot!;
    const list = within(root as unknown as HTMLElement);
    const resultNode = () => root.querySelector(`[data-message-id="${result.id}"]`)!;
    await waitFor(() => expect(resultNode().querySelector(".collapsed")).not.toBeNull());
    expect(root.querySelector(`[data-message-id="${human.id}"] .message-collapsible`)).toBeNull();
    await user.click(await list.findByRole("button", { name: "结果见 #1" }));
    await waitFor(() => expect(resultNode().classList.contains("highlighted")).toBe(true));
    expect(resultNode().querySelector(".collapsed")).toBeNull();
  });

  it("opens room artifacts from the chat header and jumps back to an older message", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());

    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const agent = participant("00000000-0000-4000-8000-000000000002", "rd-codex", "agent");
    const message = (seq: number, content: string): ChatMessage => ({
      id: `00000000-0000-4000-8000-${String(1000 + seq).padStart(12, "0")}`,
      roomId: "general",
      seq,
      senderId: agent.id,
      senderName: "rd-codex",
      senderType: "agent",
      content,
      mentions: [],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: new Date().toISOString(),
    });
    const artifact = (seq: number, name: string): Artifact => ({
      id: `00000000-0000-4000-8000-${String(2000 + seq).padStart(12, "0")}`,
      name,
      mime: "text/markdown",
      size: 1200,
      kind: "text",
      sha256: "b".repeat(64),
      category: "document",
      messageId: message(seq, "").id,
      messageSeq: seq,
      senderId: agent.id,
      senderName: "rd-codex",
      senderType: "agent",
      createdAt: new Date().toISOString(),
    });
    // 快照里只有最近的 150–200 号；报告在更早的 2 号消息里
    artifactsApi.history = Array.from({ length: 200 }, (_, index) =>
      message(index + 1, `第 ${index + 1} 条`),
    );
    artifactsApi.history[1]!.content = `第 2 条\n\n${"完整的验证结果\n".repeat(30)}`;
    artifactsApi.artifacts = [artifact(2, "report.md")];
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, agent],
        messages: artifactsApi.history.slice(150),
        latestSeq: 200,
      }),
    );

    const entry = await screen.findByRole("button", { name: "产物：1 个图片和文件" });
    expect(entry.textContent).toContain("1");
    // 右侧栏只剩成员、进展（定时任务在左侧）；「产物」是头部打开的大面板
    expect(
      within(screen.getByRole("tablist", { name: "侧栏视图" }))
        .getAllByRole("tab")
        .map((tab) => tab.id),
    ).toEqual(["side-tab-members", "side-tab-whiteboard"]);
    await user.click(entry);
    expect(entry.getAttribute("aria-pressed")).toBe("true");
    const panel = screen.getByRole("dialog", { name: "产物" });
    expect(panel.classList.contains("maximized")).toBe(true);
    expect(await within(panel).findByText("report.md")).toBeTruthy();

    // 新附件到达：列表与角标自动更新
    const fresh = { ...message(201, ""), attachments: [] as ChatMessage["attachments"] };
    const added = artifact(201, "summary.md");
    fresh.attachments = [
      {
        id: added.id,
        name: added.name,
        mime: added.mime,
        size: added.size,
        kind: added.kind,
        sha256: added.sha256,
      },
    ];
    artifactsApi.artifacts = [added, ...artifactsApi.artifacts];
    artifactsApi.history.push(fresh);
    act(() => socket.serverEvent({ type: "message.created", message: fresh }));
    expect(await within(panel).findByText("summary.md")).toBeTruthy();

    // 定位到更早的消息：先补拉 2 号起的消息，再滚过去高亮
    await user.click(within(panel).getByRole("button", { name: "定位到 report.md 所在的消息" }));
    // 先关面板再跳
    expect(screen.queryByRole("dialog", { name: "产物" })).toBeNull();
    const container = document.querySelector(".message-list")! as HTMLElement;
    const list = within(container.shadowRoot as unknown as HTMLElement);
    await waitFor(() => expect(list.getByText("第 2 条", { exact: false })).toBeTruthy());
    expect(
      container.shadowRoot!.querySelector(
        `[data-message-id="${message(2, "").id}"] .message-collapsible.collapsed`,
      ),
    ).toBeNull();
    await waitFor(() =>
      expect(
        container
          .shadowRoot!.querySelector(`[data-message-id="${message(2, "").id}"]`)
          ?.classList.contains("highlighted"),
      ).toBe(true),
    );

    // Esc 关面板，焦点回到头部入口
    await user.click(entry);
    expect(screen.getByRole("dialog", { name: "产物" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "产物" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(entry));
  });

  it("本机房主在预览里能用本机应用打开、在文件夹中显示附件；不在 Server 那台电脑上时没有这两个按钮", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    Object.assign(URL, { createObjectURL: () => "blob:doc", revokeObjectURL: () => {} });
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const agent = participant("00000000-0000-4000-8000-000000000002", "rd-codex", "agent");
    const message: ChatMessage = {
      id: "00000000-0000-4000-8000-000000003001",
      roomId: "general",
      seq: 1,
      senderId: agent.id,
      senderName: agent.username,
      senderType: "agent",
      content: "交付",
      mentions: [],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: new Date().toISOString(),
      attachments: [
        {
          id: "00000000-0000-4000-8000-000000004001",
          name: "plan.md",
          mime: "text/markdown",
          size: 100,
          kind: "text",
          sha256: "c".repeat(64),
        },
      ],
    };
    const openPreview = async () => {
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
      const socket = FakeWebSocket.instances.at(-1)!;
      act(() => socket.open());
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self, agent],
          messages: [message],
          latestSeq: 1,
        }),
      );
      const container = document.querySelector(".message-list")! as HTMLElement;
      const list = within(container.shadowRoot as unknown as HTMLElement);
      await user.click(await list.findByRole("button", { name: "预览 plan.md" }));
      return screen.findByRole("dialog", { name: "预览 plan.md" });
    };

    // 远程设备、访客：/api/local 不可用，只能下载
    let dialog = await openPreview();
    expect(within(dialog).getByRole("button", { name: "下载" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "用本机应用打开" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "在文件夹中显示" })).toBeNull();
    cleanup();

    localApi.enabled = true;
    dialog = await openPreview();
    await user.click(await within(dialog).findByRole("button", { name: "用本机应用打开" }));
    await user.click(within(dialog).getByRole("button", { name: "在文件夹中显示" }));
    await waitFor(() =>
      expect(
        localApi.requests
          .filter((request) => request.url.includes("/attachments/"))
          .map((request) => ({ url: request.url, owner: request.owner, body: request.body })),
      ).toEqual(
        (["open", "reveal"] as const).map((mode) => ({
          url: "http://localhost:8787/api/local/rooms/general/attachments/00000000-0000-4000-8000-000000004001/open",
          owner: "owner-secret",
          body: { mode },
        })),
      ),
    );
  });

  it("docks a file preview into the right sidebar so the chat stays usable, and offers newer versions", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    // 成员栏原本收起：停靠预览时露出来，关掉预览又收回去
    localStorage.setItem("superhive.members-collapsed", "true");
    Object.assign(URL, { createObjectURL: () => "blob:doc", revokeObjectURL: () => {} });
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());

    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const agent = participant("00000000-0000-4000-8000-000000000002", "rd-codex", "agent");
    const other = participant("00000000-0000-4000-8000-000000000003", "rd-claude", "agent");
    const withFile = (seq: number, sender: Participant, name: string): ChatMessage => ({
      id: `00000000-0000-4000-8000-${String(3000 + seq).padStart(12, "0")}`,
      roomId: "general",
      seq,
      senderId: sender.id,
      senderName: sender.username,
      senderType: "agent",
      content: `第 ${seq} 版`,
      mentions: [],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: new Date().toISOString(),
      attachments: [
        {
          id: `00000000-0000-4000-8000-${String(4000 + seq).padStart(12, "0")}`,
          name,
          mime: "text/markdown",
          size: 100 + seq,
          kind: "text",
          sha256: "c".repeat(64),
        },
      ],
    });
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, agent, other],
        messages: [withFile(1, agent, "plan.md")],
        latestSeq: 1,
      }),
    );
    const workspace = document.querySelector(".workspace")!;
    expect(workspace.classList.contains("members-collapsed")).toBe(true);
    const container = document.querySelector(".message-list")! as HTMLElement;
    const list = within(container.shadowRoot as unknown as HTMLElement);
    await user.click(await list.findByRole("button", { name: "预览 plan.md" }));
    const dialog = await screen.findByRole("dialog", { name: "预览 plan.md" });
    await user.click(within(dialog).getByRole("button", { name: "在右侧栏打开" }));

    // 弹窗关掉，预览占住右侧栏；输入框照常能用
    expect(screen.queryByRole("dialog", { name: "预览 plan.md" })).toBeNull();
    expect(workspace.classList.contains("preview-docked")).toBe(true);
    expect(workspace.classList.contains("members-collapsed")).toBe(false);
    const sidebar = screen.getByRole("complementary", { name: "成员列表" });
    expect(within(sidebar).queryByRole("tablist", { name: "侧栏视图" })).toBeNull();
    expect(
      await within(sidebar).findByRole("heading", { name: "版本 4001" }, { timeout: 5_000 }),
    ).toBeTruthy();
    expect((workspace as HTMLElement).style.getPropertyValue("--panel-width")).toBe("560px");
    expect(screen.getByRole("textbox", { name: "消息" })).toBeTruthy();

    // 别人发的同名文件不算新版本；同一个人再发才算，点一下换过去
    act(() =>
      socket.serverEvent({ type: "message.created", message: withFile(2, other, "plan.md") }),
    );
    expect(within(sidebar).queryByRole("button", { name: "有新版本" })).toBeNull();
    act(() =>
      socket.serverEvent({ type: "message.created", message: withFile(3, agent, "plan.md") }),
    );
    await user.click(await within(sidebar).findByRole("button", { name: "有新版本" }));
    expect(
      await within(sidebar).findByRole("heading", { name: "版本 4003" }, { timeout: 5_000 }),
    ).toBeTruthy();
    expect(within(sidebar).queryByRole("button", { name: "有新版本" })).toBeNull();

    // 放大成弹窗再停回去
    await user.click(within(sidebar).getByRole("button", { name: "放大成弹窗" }));
    expect(workspace.classList.contains("preview-docked")).toBe(false);
    const popped = await screen.findByRole("dialog", { name: "预览 plan.md" });
    await user.click(within(popped).getByRole("button", { name: "在右侧栏打开" }));
    expect(workspace.classList.contains("preview-docked")).toBe(true);

    // 关掉预览：右侧栏回到原来收起的样子
    await user.click(within(sidebar).getByRole("button", { name: "关闭侧栏预览" }));
    expect(workspace.classList.contains("preview-docked")).toBe(false);
    expect(workspace.classList.contains("members-collapsed")).toBe(true);
    expect(localStorage.getItem("superhive.members-collapsed")).toBe("true");
  });

  it("右侧栏按房间记住：A 停靠预览、B 切到进展，来回切换各自恢复；别的房间的新文件不挤掉；刷新后也恢复", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    Object.assign(URL, { createObjectURL: () => "blob:doc", revokeObjectURL: () => {} });
    // 切回房间会恢复对话的滚动位置；jsdom 没有 scrollTo
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: () => {},
    });
    const view = render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const agent = participant("00000000-0000-4000-8000-000000000002", "rd-codex", "agent");
    const withFile = (roomId: string, seq: number, name: string): ChatMessage => ({
      id: `00000000-0000-4000-8000-${String(5000 + seq).padStart(12, "0")}`,
      roomId,
      seq,
      senderId: agent.id,
      senderName: agent.username,
      senderType: "agent",
      content: `${roomId} 第 ${seq} 条`,
      mentions: [],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: new Date().toISOString(),
      attachments: [
        {
          id: `00000000-0000-4000-8000-${String(6000 + seq).padStart(12, "0")}`,
          name,
          mime: "text/markdown",
          size: 100 + seq,
          kind: "text",
          sha256: "c".repeat(64),
        },
      ],
    });
    const generalFile = withFile("general", 1, "plan.md");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, agent],
        messages: [generalFile],
        latestSeq: 1,
      }),
    );
    const workspace = document.querySelector(".workspace")!;
    const sidebar = screen.getByRole("complementary", { name: "成员列表" });
    const list = () =>
      within(document.querySelector(".message-list")!.shadowRoot as unknown as HTMLElement);
    await user.click(await list().findByRole("button", { name: "预览 plan.md" }));
    const dialog = await screen.findByRole("dialog", { name: "预览 plan.md" });
    await user.click(within(dialog).getByRole("button", { name: "在右侧栏打开" }));
    expect(await within(sidebar).findByRole("heading", { name: "版本 6001" })).toBeTruthy();

    // 切到 frontend：没有停靠的预览，显示侧栏标签页；在这里切到「进展」
    const roomsPanel = screen.getByLabelText("房间列表");
    await user.click(within(roomsPanel).getByRole("button", { name: /# frontend/ }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const frontendSocket = FakeWebSocket.instances[1]!;
    act(() => frontendSocket.open());
    const frontendSelf = { ...self, roomId: "frontend" };
    act(() =>
      frontendSocket.serverEvent({
        type: "room.snapshot",
        self: frontendSelf,
        participants: [frontendSelf, agent],
        messages: [],
        latestSeq: 0,
      }),
    );
    expect(workspace.classList.contains("preview-docked")).toBe(false);
    const tabs = within(sidebar).getByRole("tablist", { name: "侧栏视图" });
    expect(within(tabs).getByRole("tab", { name: /成员/ }).getAttribute("aria-selected")).toBe(
      "true",
    );
    await user.click(within(tabs).getByRole("tab", { name: /进展/ }));
    expect(within(tabs).getByRole("tab", { name: /进展/ }).getAttribute("aria-selected")).toBe(
      "true",
    );
    // frontend 收到新文件：不会自己停靠，也不影响 general 记着的预览
    act(() =>
      frontendSocket.serverEvent({
        type: "message.created",
        message: withFile("frontend", 2, "other.md"),
      }),
    );
    expect(workspace.classList.contains("preview-docked")).toBe(false);

    // 切回 general：预览照旧停靠在右侧栏
    await user.click(within(roomsPanel).getByRole("button", { name: /# general/ }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(3));
    const backSocket = FakeWebSocket.instances[2]!;
    act(() => backSocket.open());
    act(() =>
      backSocket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, agent],
        messages: [generalFile],
        latestSeq: 1,
      }),
    );
    expect(workspace.classList.contains("preview-docked")).toBe(true);
    expect(await within(sidebar).findByRole("heading", { name: "版本 6001" })).toBeTruthy();
    // 只记标识，不记文件内容
    const stored = localStorage.getItem("superhive.room-side.alice")!;
    expect(JSON.parse(stored)).toMatchObject({
      general: { preview: { attachment: { id: generalFile.attachments![0]!.id }, seq: 1 } },
      frontend: { tab: "whiteboard" },
    });
    expect(stored).not.toContain("版本 6001");

    // 再去 frontend：还是「进展」
    await user.click(within(roomsPanel).getByRole("button", { name: /# frontend/ }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(4));
    expect(
      within(within(sidebar).getByRole("tablist", { name: "侧栏视图" }))
        .getByRole("tab", { name: /进展/ })
        .getAttribute("aria-selected"),
    ).toBe("true");

    // 刷新（重新挂载）后回到 general：从本机记录恢复
    view.unmount();
    localStorage.setItem("superhive.room", "general");
    window.location.hash = "#general";
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(5));
    expect(
      await within(screen.getByRole("complementary", { name: "成员列表" })).findByRole("heading", {
        name: "版本 6001",
      }),
    ).toBeTruthy();
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
  });

  it("记着的预览已经没了：来源消息被撤回、或附件读不到时，静默回到侧栏标签页", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const attachment = {
      id: "00000000-0000-4000-8000-000000007001",
      name: "gone.md",
      mime: "text/markdown",
      size: 10,
      kind: "text" as const,
      sha256: "c".repeat(64),
    };
    const record = (seq: number, id = attachment.id) =>
      JSON.stringify({
        general: { at: 1, preview: { attachment: { ...attachment, id }, senderId: "x", seq } },
      });
    // 1. 附件读不到（410）：不显示报错，直接回到标签页
    goneAttachments.add(attachment.id);
    localStorage.setItem("superhive.room-side.alice", record(9));
    const first = render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    await waitFor(() =>
      expect(document.querySelector(".workspace")!.classList.contains("preview-docked")).toBe(
        false,
      ),
    );
    expect(screen.queryByText("附件已撤回或过期")).toBeNull();
    expect(JSON.parse(localStorage.getItem("superhive.room-side.alice")!)).toEqual({});
    first.unmount();

    // 2. 来源消息已经加载、而且被撤回了
    localStorage.setItem(
      "superhive.room-side.alice",
      record(3, "00000000-0000-4000-8000-000000007002"),
    );
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const socket = FakeWebSocket.instances[1]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [
          {
            id: "00000000-0000-4000-8000-000000007003",
            roomId: "general",
            seq: 3,
            senderId: "x",
            senderName: "rd-codex",
            senderType: "agent",
            content: "",
            mentions: [],
            traceId: "00000000-0000-4000-8000-000000000011",
            hopCount: 0,
            createdAt: new Date().toISOString(),
            deletedAt: new Date().toISOString(),
          },
        ],
        latestSeq: 3,
      }),
    );
    await waitFor(() =>
      expect(document.querySelector(".workspace")!.classList.contains("preview-docked")).toBe(
        false,
      ),
    );
    expect(screen.getByRole("tablist", { name: "侧栏视图" })).toBeTruthy();
  });

  it("窄屏切回房间不自动弹出盖住对话的预览，和以前一样收起", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    localStorage.setItem(
      "superhive.room-side.alice",
      JSON.stringify({
        general: {
          at: 1,
          tab: "whiteboard",
          preview: {
            attachment: {
              id: "00000000-0000-4000-8000-000000007101",
              name: "plan.md",
              mime: "text/markdown",
              size: 10,
              kind: "text",
              sha256: "c".repeat(64),
            },
            senderId: "x",
            seq: 1,
          },
        },
      }),
    );
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("max-width: 1100px"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const workspace = document.querySelector(".workspace")!;
      expect(workspace.classList.contains("preview-docked")).toBe(false);
      // 标签页照样记着
      const tabs = screen.getByRole("tablist", { name: "侧栏视图" });
      expect(within(tabs).getByRole("tab", { name: /进展/ }).getAttribute("aria-selected")).toBe(
        "true",
      );
    } finally {
      window.matchMedia = original;
    }
  });

  it("asks returning users to grant notification permission from an in-app prompt", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    // 已登录用户没有登录手势可用，不能在加载时直接弹授权，而是给一条可关闭的提示
    expect(FakeNotification.permission).toBe("default");
    const prompt = screen.getByRole("status", { name: "开启浏览器通知" });
    await user.click(within(prompt).getByRole("button", { name: "暂不" }));
    expect(screen.queryByRole("status", { name: "开启浏览器通知" })).toBeNull();
    expect(localStorage.getItem("superhive.notify-prompt-dismissed")).toBe("true");
    expect(localStorage.getItem("superhive.notify-messages")).toBeNull();

    // 设置面板仍能补授权
    await user.click(screen.getByRole("button", { name: "设置" }));
    const settingsDialog = screen.getByRole("dialog", { name: "偏好设置" });
    await user.click(within(settingsDialog).getByRole("tab", { name: /^通知/ }));
    expect(
      within(settingsDialog)
        .getByRole("radio", { name: /^@ 我时通知/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
    await user.click(within(settingsDialog).getByRole("button", { name: "立即授权" }));
    await waitFor(() => expect(FakeNotification.permission).toBe("granted"));
    expect(within(settingsDialog).queryByRole("button", { name: "立即授权" })).toBeNull();
  });

  it("falls back to no notifications when the browser denies permission", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    FakeNotification.nextPermission = "denied";
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    const prompt = screen.getByRole("status", { name: "开启浏览器通知" });
    await user.click(within(prompt).getByRole("button", { name: "开启" }));
    await waitFor(() => expect(localStorage.getItem("superhive.notify-messages")).toBe("off"));
    expect(screen.queryByRole("status", { name: "开启浏览器通知" })).toBeNull();
  });

  it("在浏览器里用局域网 http 地址打开：设置里写明为什么收不到系统通知，不把人的选择改成「关闭」", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    // 老版本在这种地址上自动改成「关闭」存下来的，不是人选的
    localStorage.setItem("superhive.notify-messages", "off");
    FakeNotification.permission = "denied";
    // jsdom 没有 isSecureContext：局域网 http 地址上浏览器给的是 false
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: false });
    try {
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      await user.click(screen.getByRole("button", { name: "设置" }));
      const settingsDialog = screen.getByRole("dialog", { name: "偏好设置" });
      await user.click(within(settingsDialog).getByRole("tab", { name: /^通知/ }));
      expect(
        within(settingsDialog).getByText(
          /不是 https，浏览器不让弹系统通知。用 SuperHive 客户端打开这个地址就能收到/,
        ),
      ).toBeTruthy();
      expect(within(settingsDialog).queryByText(/请在站点权限中重新允许/)).toBeNull();
      expect(
        within(settingsDialog)
          .getByRole("radio", { name: /^@ 我时通知/ })
          .getAttribute("aria-checked"),
      ).toBe("true");
      // 选了就记下，不因为浏览器拒绝又改回「关闭」
      await user.click(within(settingsDialog).getByRole("radio", { name: /^当前房间任意消息/ }));
      await waitFor(() => expect(localStorage.getItem("superhive.notify-messages")).toBe("all"));
      expect(localStorage.getItem("superhive.notify-messages-chosen")).toBe("true");
      // 人亲手选的「关闭」照旧是关闭
      await user.click(within(settingsDialog).getByRole("radio", { name: /^关闭通知/ }));
      expect(localStorage.getItem("superhive.notify-messages")).toBe("off");
    } finally {
      delete (window as { isSecureContext?: boolean }).isSecureContext;
    }
  });

  it("开在客户端「别人的服务器」里：设置里说明系统通知由客户端代弹，不要求页面自己的授权", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    FakeNotification.permission = "denied";
    // jsdom 没有 isSecureContext：局域网 http 地址上浏览器给的是 false
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: false });
    const agent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Mozilla/5.0 Chrome/140 Electron/45.4.1 SuperHiveRemote/1");
    try {
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      await user.click(screen.getByRole("button", { name: "设置" }));
      const settingsDialog = screen.getByRole("dialog", { name: "偏好设置" });
      await user.click(within(settingsDialog).getByRole("tab", { name: /^通知/ }));
      expect(
        within(settingsDialog).getByText(/系统通知由 SuperHive 客户端替这个页面弹出/),
      ).toBeTruthy();
      expect(within(settingsDialog).queryByText(/不是 https/)).toBeNull();
      expect(
        within(settingsDialog)
          .getByRole("radio", { name: /^@ 我时通知/ })
          .getAttribute("aria-checked"),
      ).toBe("true");
      expect(localStorage.getItem("superhive.notify-messages")).toBeNull();
    } finally {
      delete (window as { isSecureContext?: boolean }).isSecureContext;
      agent.mockRestore();
    }
  });

  it("开在客户端「别人的服务器」里，点了客户端替这一页弹的 @ 我：切到那个房间、消息到了跳到那一条", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.room", "general");
    window.history.replaceState(null, "", "#general");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const bob = participant("00000000-0000-4000-8000-000000000002", "Bob", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, bob],
        messages: [],
        latestSeq: 0,
        features: ["room.switch"],
      }),
    );
    const mention: ChatMessage = {
      id: "00000000-0000-4000-9000-000000000207",
      roomId: "design",
      seq: 7,
      senderId: bob.id,
      senderName: "Bob",
      senderType: "human",
      content: "@Alice 看这里",
      mentions: ["Alice"],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: new Date().toISOString(),
    };
    // 和客户端 remoteJumpScript 做的一样：记一份，再发 superhive:jump
    act(() => {
      (window as { __superhiveJump?: unknown }).__superhiveJump = {
        roomId: "design",
        messageId: mention.id,
        messageSeq: 7,
      };
      window.dispatchEvent(new CustomEvent("superhive:jump"));
    });
    await waitFor(() =>
      expect(socket.sent.map((event) => JSON.parse(event))).toContainEqual({
        type: "room.switch",
        roomId: "design",
      }),
    );
    const later = Array.from({ length: 3 }, (_, index) => ({
      ...mention,
      id: `00000000-0000-4000-9000-00000000030${index}`,
      seq: 8 + index,
      content: `后来的 ${index}`,
      mentions: [],
    }));
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self: { ...self, roomId: "design" },
        participants: [self, bob],
        messages: [mention, ...later],
        latestSeq: 10,
        features: ["room.switch"],
      }),
    );
    const node = () =>
      document
        .querySelector(".message-list")!
        .shadowRoot!.querySelector(`[data-message-id="${mention.id}"]`);
    await waitFor(() => expect(node()?.classList.contains("highlighted")).toBe(true));
    expect((window as { __superhiveJump?: unknown }).__superhiveJump).toBeUndefined();
  });

  it("opens the room from a shared #roomId link and follows later hash changes", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.room", "general");
    window.history.replaceState(null, "", "#frontend");
    render(<App />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const frontendSocket = FakeWebSocket.instances[0]!;
    act(() => frontendSocket.open());
    expect(JSON.parse(frontendSocket.sent[0]!)).toMatchObject({
      type: "participant.join",
      roomId: "frontend",
    });
    expect(localStorage.getItem("superhive.room")).toBe("frontend");
    const self = {
      ...participant("00000000-0000-4000-8000-000000000001", "Alice", "human"),
      roomId: "frontend",
    };
    act(() =>
      frontendSocket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
        features: ["room.switch"],
      }),
    );

    act(() => {
      window.location.hash = "#design";
    });
    await waitFor(() =>
      expect(frontendSocket.sent.map((event) => JSON.parse(event))).toContainEqual({
        type: "room.switch",
        roomId: "design",
      }),
    );
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(JSON.parse(frontendSocket.sent.at(-1)!)).toMatchObject({
      type: "room.switch",
      roomId: "design",
    });
    expect(localStorage.getItem("superhive.room")).toBe("design");

    act(() => {
      window.location.hash = "#not a valid room!";
    });
    await waitFor(() => expect(window.location.hash).toBe("#design"));
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("lets a guest move between the rooms they can enter and learns about newly added ones", async () => {
    window.history.replaceState(null, "", "#frontend");
    const grant = (roomId: string) => ({
      roomId,
      sessionId: "00000000-0000-4000-8000-0000000000a1",
      expiresAt: null,
      allowAgents: false,
      showTrace: true,
    });
    const originalFetch = globalThis.fetch;
    const accessRequests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        // 访客拿不到总令牌
        if (String(input).endsWith("/api/meta"))
          return Promise.resolve(
            jsonResponse({
              name: "SuperHive",
              roomId: "general",
              httpUrl: "http://localhost:8787",
              wsUrl: "ws://localhost:8787/ws",
              mcpUrl: "http://localhost:8787/mcp",
            }),
          );
        if (!String(input).endsWith("/api/access")) return originalFetch(input, init);
        accessRequests.push(String(input));
        // 别的页面刚把 design 加到了这份身份上
        return Promise.resolve(
          jsonResponse({
            role: "guest",
            kind: "human",
            username: "ddd",
            ...grant("general"),
            rooms: [grant("general"), grant("frontend"), grant("design")],
          }),
        );
      }),
    );
    const guest = {
      role: "guest",
      kind: "human",
      token: "hvs_guest",
      username: "ddd",
      ...grant("general"),
      rooms: [grant("general"), grant("frontend")],
    } as unknown as GuestAccess;
    render(<App guest={guest} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    // 地址栏里的房间他能进：就从那个房间开始
    expect(JSON.parse(socket.sent[0]!)).toMatchObject({
      type: "participant.join",
      roomId: "frontend",
      username: "ddd",
      token: "hvs_guest",
    });
    const self = {
      ...participant("00000000-0000-4000-8000-000000000001", "ddd", "human"),
      roomId: "frontend",
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
        features: ["room.switch"],
      }),
    );
    const switches = () =>
      socket.sent
        .map((event) => JSON.parse(event) as { type: string; roomId?: string })
        .filter((event) => event.type === "room.switch")
        .map((event) => event.roomId);

    act(() => {
      window.location.hash = "#general";
    });
    await waitFor(() => expect(switches()).toEqual(["general"]));
    const inGeneral = { ...self, roomId: "general" };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self: inGeneral,
        participants: [inGeneral],
        messages: [],
        latestSeq: 0,
        features: ["room.switch"],
      }),
    );

    // 这里还不知道的房间：先问一遍 Server，能进再切过去
    act(() => {
      window.location.hash = "#design";
    });
    await waitFor(() => expect(switches()).toEqual(["general", "design"]));
    expect(accessRequests.length).toBeGreaterThan(0);

    // 进不了的房间不切
    act(() => {
      window.location.hash = "#secret";
    });
    await waitFor(() => expect(accessRequests.length).toBeGreaterThan(1));
    expect(switches()).toEqual(["general", "design"]);
  });

  it("shows server-written texts in the selected language", async () => {
    setLocalePreference("en");
    try {
      localStorage.setItem("superhive.username", "Alice");
      localStorage.setItem("superhive.notify-prompt-dismissed", "true");
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const socket = FakeWebSocket.instances[0]!;
      act(() => socket.open());
      const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
      const agent = participant("00000000-0000-4000-8000-000000000002", "backend-agent", "agent");
      const now = new Date().toISOString();
      const trigger = {
        id: "00000000-0000-4000-8000-000000000010",
        roomId: "general",
        seq: 1,
        senderId: self.id,
        senderName: "Alice",
        senderType: "human" as const,
        mentions: ["backend-agent"],
        content: "@backend-agent 看看",
        traceId: "00000000-0000-4000-8000-000000000011",
        hopCount: 0,
        createdAt: now,
      };
      const cleared = {
        ...trigger,
        id: "00000000-0000-4000-8000-000000000012",
        seq: 2,
        mentions: [],
        kind: "topic" as const,
        content: "Alice 开启了新话题",
        text: { key: "topic.started", params: { name: "Alice" } },
      };
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self, agent],
          messages: [trigger, cleared],
          latestSeq: 2,
          invocations: [
            {
              id: "00000000-0000-4000-8000-0000000000a1",
              roomId: "general",
              messageId: trigger.id,
              agentId: agent.id,
              agentName: "backend-agent",
              requesterName: "Alice",
              requesterType: "human",
              status: "queued",
              detail: "已送达，排队中",
              detailText: { key: "invocation.delivered" },
              attempts: 1,
              createdAt: now,
              updatedAt: now,
              receivedAt: now,
            },
          ],
          whiteboard: [],
        }),
      );
      const shadow = () =>
        document.querySelector(".message-list")!.shadowRoot as unknown as HTMLElement;
      await waitFor(() => expect(shadow().textContent).toContain("Alice started a new topic"));
      expect(shadow().textContent).not.toContain("开启了新话题");

      act(() =>
        socket.serverEvent({
          type: "error",
          code: "OWNER_ONLY",
          message: "访客只能忽略自己发起的调用。",
          text: { key: "error.guest.dismissOwn" },
        }),
      );
      expect(screen.getByRole("alert").textContent).toContain(
        "Guests can only dismiss tasks they started.",
      );
    } finally {
      setLocalePreference("zh-CN");
    }
  });

  async function openRoomRetry() {
    localApi.enabled = true;
    const agent = localAgent({ provider: "codex", name: "rd-codex", status: "running" });
    localApi.agents = [agent];
    const original = globalThis.fetch;
    const requests: URLSearchParams[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), location.href);
      if (url.pathname !== `/api/local/agents/${agent.id}/models`) return original(input, init);
      requests.push(url.searchParams);
      const project = url.searchParams.get("roomId") === "general";
      return jsonResponse({
        source: "runtime",
        models: [
          {
            id: project ? "small" : "astra",
            isDefault: true,
            efforts: project ? ["high"] : ["high", "ultra"],
          },
        ],
        efforts: ["high", "ultra"],
      });
    });
    const { socket, row, list, a, message, sessions } = await renderRoomSessions(true);
    fireEvent.click(row("设计稿"));
    const trigger = message(2, "设计正文", a);
    const invocation: Invocation = {
      id: "00000000-0000-4000-8000-0000000000a2",
      roomId: trigger.roomId,
      sessionId: a,
      messageId: trigger.id,
      agentId: agent.id,
      agentName: agent.name,
      requesterName: "Alice",
      requesterType: "human",
      status: "failed",
      attempts: 1,
      createdAt: trigger.createdAt,
      updatedAt: trigger.createdAt,
    };
    act(() => socket.serverEvent({ type: "invocation.updated", invocation }));
    const actions = within(list() as unknown as HTMLElement);
    fireEvent.click(await actions.findByRole("button", { name: "换个模型重试 @rd-codex" }));
    const dialog = () => within(screen.getByRole("dialog", { name: "换个模型重试 @rd-codex" }));
    const effort = () => dialog().findByRole("combobox", { name: "思考强度" });
    await effort();
    return { socket, requests, trigger, sessions, dialog, effort, invocation };
  }

  it("closes a retry on a room deep link and never retries on the new connection", async () => {
    const { effort } = await openRoomRetry();
    fireEvent.click(await effort());
    fireEvent.click(screen.getByRole("option", { name: /high/ }));
    const dialog = () => screen.queryByRole("dialog", { name: "换个模型重试 @rd-codex" });
    const switchRoom = (hash: string) =>
      act(() => {
        window.history.replaceState(null, "", hash);
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      });
    switchRoom("#design");
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const next = FakeWebSocket.instances[1]!;
    act(() => next.open());
    const self = {
      ...participant("00000000-0000-4000-8000-000000000001", "Alice", "human"),
      roomId: "design",
    };
    act(() =>
      next.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );
    const stale = dialog();
    if (stale) fireEvent.submit(stale);
    expect(next.sent.map((event) => JSON.parse(event))).not.toContainEqual(
      expect.objectContaining({ type: "invocation.retry" }),
    );
    expect(stale).toBeNull();
    switchRoom("#general");
    expect(dialog()).toBeNull();
  });

  it("loads and refreshes retry efforts for the failed invocation's room in a child session", async () => {
    const { socket, requests, trigger, sessions, dialog, effort, invocation } =
      await openRoomRetry();
    expect(requests.at(-1)?.get("roomId")).toBe(trigger.roomId);
    // 别的窗口切换了房间工作区，再次确认前不能沿用旧列表。
    const count = requests.length;
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: { ...roomSummary("general"), latestSeq: 3, sessions, workspace: "/new-project" },
      }),
    );
    await effort();
    expect(requests).toHaveLength(count + 1);
    fireEvent.click(dialog().getByRole("button", { name: "刷新" }));
    fireEvent.click(await effort());
    expect(requests.at(-1)?.get("roomId")).toBe(trigger.roomId);
    expect(requests.at(-1)?.get("refresh")).toBe("1");
    expect(screen.queryByRole("option", { name: "Ultra" })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /high/ }));
    fireEvent.click(dialog().getByRole("button", { name: /思考强度重试/ }));
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
      type: "invocation.retry",
      invocationId: invocation.id,
      effort: "high",
    });
  });

  it("shows per-message invocation chips and sends retry, cancel, and budget actions", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());

    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const backend = participant("00000000-0000-4000-8000-000000000002", "backend-agent", "agent");
    const frontend = participant("00000000-0000-4000-8000-000000000003", "frontend-agent", "agent");
    const reviewer = participant("00000000-0000-4000-8000-000000000004", "reviewer-agent", "agent");
    const now = new Date().toISOString();
    const messageBase = {
      roomId: "general",
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: now,
    };
    const trigger = {
      ...messageBase,
      id: "00000000-0000-4000-8000-000000000010",
      seq: 2,
      senderId: self.id,
      senderName: "Alice",
      senderType: "human" as const,
      mentions: ["backend-agent", "frontend-agent", "reviewer-agent"],
      content: "@backend-agent @frontend-agent @reviewer-agent 一起看看构建",
    };
    const plain = {
      ...messageBase,
      id: "00000000-0000-4000-8000-000000000030",
      seq: 1,
      senderId: self.id,
      senderName: "Alice",
      senderType: "human" as const,
      mentions: [] as string[],
      content: "没有 @ 的普通消息",
    };
    const reply = {
      ...messageBase,
      id: "00000000-0000-4000-8000-000000000020",
      seq: 3,
      senderId: backend.id,
      senderName: "backend-agent",
      senderType: "agent" as const,
      mentions: [] as string[],
      content: "构建已修好",
    };
    const invocationBase = {
      roomId: "general",
      messageId: trigger.id,
      requesterName: "Alice",
      requesterType: "human" as const,
      attempts: 1,
      createdAt: now,
      updatedAt: now,
    };
    const running = {
      ...invocationBase,
      id: "00000000-0000-4000-8000-0000000000a1",
      agentId: backend.id,
      agentName: "backend-agent",
      status: "running" as const,
      progress: "执行命令：pnpm test",
      receivedAt: now,
      startedAt: new Date(Date.now() - 125_000).toISOString(),
    };
    const failed = {
      ...invocationBase,
      id: "00000000-0000-4000-8000-0000000000a2",
      agentId: frontend.id,
      agentName: "frontend-agent",
      status: "failed" as const,
      detail: "进程退出码 1",
      attempts: 2,
    };
    const blocked = {
      ...invocationBase,
      id: "00000000-0000-4000-8000-0000000000a3",
      agentId: reviewer.id,
      agentName: "reviewer-agent",
      status: "blocked" as const,
      blockReason: "consecutive_limit" as const,
      detail: "Agent 之间已连续对话 8 轮",
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, backend, frontend, reviewer],
        messages: [plain, trigger, reply],
        latestSeq: 3,
        invocations: [running, failed, blocked],
        whiteboard: [],
      }),
    );
    const shadow = () =>
      document.querySelector(".message-list")!.shadowRoot as unknown as HTMLElement;
    const list = () => within(shadow());
    await waitFor(() =>
      expect(list().getAllByRole("list", { name: "Agent 调用状态" })).toHaveLength(2),
    );
    const card = list().getByRole("article", { name: "backend-agent 正在处理" });
    const chips = shadow().querySelector<HTMLElement>(".message .invocation-row")!;
    expect(within(chips).getAllByRole("listitem")).toHaveLength(2);
    expect(within(card).getAllByRole("listitem")).toHaveLength(1);
    expect(within(card).getByText("执行命令：pnpm test")).toBeTruthy();
    expect(within(card).getByText(/共 2 分/)).toBeTruthy();
    expect(within(chips).getByText("第2次")).toBeTruthy();
    expect(within(chips).getByText("Agent 之间已连续对话 8 轮")).toBeTruthy();
    expect(shadow().querySelectorAll(".message .invocation-row")).toHaveLength(1);

    await user.click(within(card).getByRole("button", { name: /^@backend-agent.*查看调用详情$/ }));
    const runtimeDialog = screen.getByRole("dialog", { name: "调用详情" });
    act(() =>
      socket.serverEvent({
        type: "invocation.updated",
        invocation: {
          ...running,
          runtime: {
            observability: "partial",
            lastHeartbeatAt: running.updatedAt,
            lastRuntimeEventAt: running.updatedAt,
            lastProgressAt: running.updatedAt,
            lastError: { at: running.updatedAt, code: 503 },
            history: [{ at: running.updatedAt, kind: "provider_error", code: 503 }],
          },
        },
      }),
    );
    expect(within(runtimeDialog).getByText(/尚未确认恢复.*HTTP 503/)).toBeTruthy();
    expect(within(runtimeDialog).getByText("部分事件可见")).toBeTruthy();
    await user.click(within(runtimeDialog).getByRole("button", { name: "关闭调用详情" }));

    await user.click(within(card).getByRole("button", { name: "停止 @backend-agent" }));
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
      type: "invocation.cancel",
      invocationId: running.id,
    });
    await user.click(within(chips).getByRole("button", { name: "重试 @frontend-agent" }));
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
      type: "invocation.retry",
      invocationId: failed.id,
    });
    await user.click(
      within(chips).getByRole("button", { name: "为 Agent 对话追加 10 轮，恢复 @reviewer-agent" }),
    );
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ type: "budget.extend", turns: 10 });

    // 房间级提示同样可以续命
    const notice = screen.getByRole("status", { name: "Agent 连续对话已暂停" });
    await user.click(within(notice).getByRole("button", { name: "继续 10 轮" }));
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ type: "budget.extend", turns: 10 });

    // 被拦下的调用恢复后提示消失；运行中的调用完成后可以跳到回复
    act(() => {
      socket.serverEvent({
        type: "invocation.updated",
        invocation: { ...blocked, status: "queued", blockReason: undefined, attempts: 2 },
      });
      socket.serverEvent({
        type: "invocation.updated",
        invocation: {
          ...running,
          status: "completed",
          progress: undefined,
          replyMessageId: reply.id,
          finishedAt: new Date().toISOString(),
          updatedAt: new Date(Date.now() + 1000).toISOString(),
        },
      });
    });
    expect(screen.queryByRole("status", { name: "Agent 连续对话已暂停" })).toBeNull();
    expect(list().queryByText("执行命令：pnpm test")).toBeNull();
    expect(list().queryByRole("button", { name: "停止 @backend-agent" })).toBeNull();
    const jump = list().getByRole("button", { name: /^@backend-agent，已完成.*跳到回复$/ });
    await user.click(jump);
    const replyArticle = shadow().querySelector(`[data-message-id="${reply.id}"]`)!;
    expect(replyArticle.classList.contains("highlighted")).toBe(true);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();

    act(() =>
      socket.serverEvent({
        type: "error",
        code: "INVOCATION_NOT_RETRYABLE",
        message: "This invocation cannot be retried now.",
      }),
    );
    expect(screen.getByRole("alert").textContent).toContain("这次调用当前无法重试");

    // Agent 判断无需回复：已完成但没有回复消息，状态上要写明，免得像是漏处理
    act(() =>
      socket.serverEvent({
        type: "invocation.updated",
        invocation: {
          ...failed,
          status: "completed",
          detail: "无需回复",
          finishedAt: new Date().toISOString(),
          updatedAt: new Date(Date.now() + 2000).toISOString(),
        },
      }),
    );
    expect(within(chips).getByText("无需回复")).toBeTruthy();
  });

  it("shows the 「设备」 settings tab on the local page, same content as 「在其他设备登录」", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localApi.enabled = true;
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );

    await user.click(screen.getByRole("button", { name: "用户菜单" }));
    const userMenu = screen.getByRole("menu", { name: "用户菜单" });
    // 头像菜单入口还在
    expect(within(userMenu).getByRole("menuitem", { name: "在其他设备登录" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "设置" }));
    const settingsDialog = screen.getByRole("dialog", { name: "偏好设置" });
    const tab = await within(settingsDialog).findByRole("tab", { name: /^设备/ });
    await user.click(tab);
    expect(tab.getAttribute("aria-selected")).toBe("true");
    const panel = within(settingsDialog).getByRole("tabpanel", { name: "设备" });
    expect(within(panel).getByRole("heading", { name: "在其他设备登录" })).toBeTruthy();
    expect(within(panel).getByText(/直接以房主身份进入/)).toBeTruthy();
    expect(within(panel).getByText(/为 SuperHive App 选择房间和权限/)).toBeTruthy();
    expect(within(panel).getByText("手机配对")).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "显示登录二维码" })).toBeTruthy();
  });

  it("shows 「在其他设备登录」 and 「设备」 tab and copies owner token even when local agents are disabled", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localApi.enabled = false;
    localApi.ownerOnly = { mode: "local", ownerToken: "owner-secret", hostLabel: "alice-mac" };
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );

    // 本机 Agent 相关入口仍收起，但头像菜单有「在其他设备登录」
    await user.click(screen.getByRole("button", { name: "用户菜单" }));
    const userMenu = screen.getByRole("menu", { name: "用户菜单" });
    const entry = within(userMenu).getByRole("menuitem", { name: "在其他设备登录" });
    await user.click(entry);

    const dialog = await screen.findByRole("dialog", { name: "在其他设备登录" });
    expect(within(dialog).getByRole("button", { name: "显示登录二维码" })).toBeTruthy();
    await user.click(within(dialog).getByText("房主接入令牌（高级）"));
    await user.click(within(dialog).getByRole("button", { name: "复制令牌" }));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe("join-secret"));
    await user.click(within(dialog).getByRole("button", { name: "关闭" }));

    // 设置里开出「设备」「插件」页签，Agent 运行时保持隐藏
    await user.click(screen.getByRole("button", { name: "设置" }));
    const settingsDialog = screen.getByRole("dialog", { name: "偏好设置" });
    expect(await within(settingsDialog).findByRole("tab", { name: /^设备/ })).toBeTruthy();
    expect(within(settingsDialog).queryByRole("tab", { name: /Agent 运行时/ })).toBeNull();
    expect(within(settingsDialog).queryByRole("tab", { name: /^插件/ })).toBeTruthy();
  });

  it("launches an agent on this machine with one click when the page is local", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localApi.enabled = true;
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );

    await user.click(screen.getByRole("button", { name: "接入 Agent" }));
    // 第 1 步标出本机装了哪些 CLI：没装的 Codex 不是单选项，放在下面「未安装」一组
    const missing = await screen.findByRole("group", { name: "未安装" });
    expect(within(missing).getByText("Codex CLI")).toBeTruthy();
    expect(screen.queryByRole("radio", { name: /Codex/ })).toBeNull();
    expect(screen.getByRole("radio", { name: /OpenCode.*1\.19\.4/ })).toBeTruthy();

    // 这里一键装不了（拿不到安装命令）：「去安装」跳到设置的「Agent 运行时」，关掉设置回到接入弹窗原来那一步
    await user.click(
      await within(missing).findByRole("button", { name: "去设置里安装 Codex CLI" }),
    );
    expect(screen.queryByRole("heading", { name: "选择要接入的 Agent" })).toBeNull();
    expect(screen.getByRole("tab", { name: /Agent 运行时/ }).getAttribute("aria-selected")).toBe(
      "true",
    );
    await user.keyboard("{Escape}");
    expect(screen.getByRole("heading", { name: "选择要接入的 Agent" })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: /Codex/ })).toBeNull();

    await user.click(screen.getByRole("radio", { name: /OpenCode/ }));
    expect(screen.getByRole("button", { name: "升级或调整 OpenCode 的配置" })).toBeTruthy();
    // 卡片上的齿轮直接进设置里 OpenCode 的配置；关掉设置回到接入弹窗，焦点回到这个齿轮，选中的还是 OpenCode
    await user.click(screen.getByRole("button", { name: "配置 OpenCode" }));
    expect(screen.getByRole("tab", { name: /Agent 运行时/ }).getAttribute("aria-selected")).toBe(
      "true",
    );
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "配置 OpenCode" })),
    );
    expect(screen.getByRole("radio", { name: /OpenCode/ }).getAttribute("aria-checked")).toBe(
      "true",
    );
    await user.click(screen.getByRole("button", { name: "下一步" }));
    expect(screen.queryByRole("button", { name: "下一步" })).toBeNull();
    expect(screen.getByRole("list", { name: "接入步骤" }).textContent).toContain("2配置并启动");
    await user.click(screen.getByRole("combobox", { name: "权限" }));
    await user.click(screen.getByRole("option", { name: /^只读/ }));
    expect(screen.getByRole("heading", { name: "在本机启动" })).toBeTruthy();
    expect(screen.getByText("或复制命令，到其他终端运行")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Agent 名称" }) as HTMLInputElement).value).toBe(
      "Alice-opencode",
    );

    const identity = screen.getByRole("textbox", { name: "身份" });
    expect(identity).toHaveProperty("value", "");
    expect(screen.getByRole("radio", { name: /全部未归档房间/ })).toHaveProperty("checked", true);
    await user.click(screen.getByRole("radio", { name: "指定房间" }));
    fireEvent.change(identity, { target: { value: " 负责开发\n和测试 " } });
    await user.click(screen.getByRole("button", { name: "上一步" }));
    await user.click(screen.getByRole("button", { name: "下一步" }));
    expect(screen.getByRole("textbox", { name: "身份" })).toHaveProperty(
      "value",
      " 负责开发 和测试 ",
    );
    await user.click(screen.getByRole("button", { name: "在本机启动" }));
    const created = localApi.requests.find((request) => request.method === "POST");
    expect(created).toMatchObject({
      owner: "owner-secret",
      body: {
        provider: "opencode",
        name: "Alice-opencode",
        access: "read-only",
        roomScope: { mode: "selected", rooms: ["general"] },
        roomIdentity: { roomId: "general", ownerName: "Alice", identity: "负责开发 和测试" },
      },
    });
    expect(await screen.findByText(/正在启动/)).toBeTruthy();

    // 服务端报告已上线后提示可以 @ 了，成员列表也标出它由本机启动
    localApi.agents = [localAgent({ status: "running" })];
    const agent = participant("00000000-0000-4000-8000-0000000000a9", "Alice-opencode", "agent");
    act(() => socket.serverEvent({ type: "presence.changed", participant: agent }));
    await waitFor(() => expect(screen.getByText(/已上线/)).toBeTruthy(), { timeout: 4_000 });
    // 「本机」写在第二行说明里（提供方 · 本机 · 角色），不在名字后挂标签
    const origin = document.querySelector<HTMLElement>(
      '[aria-description="由本机 Hive Server 启动"]',
    )!;
    expect(origin.textContent).toBe("本机");
    expect(await hoverTooltip(origin)).toBe("由本机 Hive Server 启动");
    // 运行时只给读屏（头像已经看得出来），默认的「通用协作 Agent」不再显示
    expect(origin.closest("small")?.textContent).toMatch(/^Agent · 本机$/);

    // 本机房主也可以一键启动完全访问：需要工作目录，并给出无沙箱警告
    await user.click(screen.getByRole("button", { name: "返回第 1 步：选择 Agent" }));
    await user.click(screen.getByRole("button", { name: "下一步" }));
    await user.click(screen.getByRole("combobox", { name: "权限" }));
    await user.click(screen.getByRole("option", { name: /^完全访问/ }));
    expect(screen.getByRole("heading", { name: "在本机启动" })).toBeTruthy();
    expect(screen.getByRole("note").textContent).toContain("完全访问没有任何沙箱");
    // 工作目录预填启动 Hive 的目录，不用手输：卡片上大字文件夹名，小字完整路径
    const cwdCard = () => screen.getByRole("group", { name: "工作目录" });
    await waitFor(() => expect(within(cwdCard()).getByText("/Users/alice/hive")).toBeTruthy());
    expect(within(cwdCard()).getByText("hive")).toBeTruthy();
    // 路径框收在「手动输入路径」后面
    expect(screen.queryByRole("textbox", { name: "工作目录" })).toBeNull();

    // 点「更换…」在卡片下面展开选文件夹：顶上能点的路径，点进子文件夹，主按钮写明用哪个
    await user.click(within(cwdCard()).getByRole("button", { name: "更换…" }));
    const picker = screen.getByRole("group", { name: "选择文件夹" });
    const crumbs = within(picker).getByRole("navigation", { name: "当前位置" });
    await waitFor(() => expect(crumbs.textContent).toBe("主文件夹›hive"));
    await user.click(within(picker).getByRole("button", { name: "apps" }));
    await waitFor(() => expect(crumbs.textContent).toBe("主文件夹›hive›apps"));
    await user.click(within(picker).getByRole("button", { name: "用「apps」这个文件夹" }));
    expect(within(cwdCard()).getByText("/Users/alice/hive/apps")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "选择文件夹" })).toBeNull();

    // 清空工作目录：「在本机启动」先是灰的，不用点了再被 Server 拒
    await user.click(within(cwdCard()).getByRole("button", { name: "手动输入路径" }));
    const cwdInput = screen.getByRole("textbox", { name: "工作目录" });
    await user.clear(cwdInput);
    expect((screen.getByRole("button", { name: "在本机启动" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await user.type(cwdInput, "/Users/alice/hive/apps");

    await user.click(screen.getByRole("button", { name: "在本机启动" }));
    expect(localApi.requests.filter((request) => request.method === "POST").at(-1)).toMatchObject({
      body: { access: "full", cwd: "/Users/alice/hive/apps" },
    });

    // 关掉再打开，保留上次选的档位
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "接入 Agent" }));
    await user.click(screen.getByRole("radio", { name: /OpenCode/ }));
    await user.click(screen.getByRole("button", { name: "下一步" }));
    expect(screen.getByRole("combobox", { name: "权限" }).textContent).toBe("完全访问");
  });

  it("Server 在 Windows 上时，Claude Code 的工作区档说明没有系统沙箱；按 Server 平台判断，不看浏览器", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localApi.enabled = true;
    localApi.hostPlatform = "win32";
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );
    const note =
      /Windows 上没有系统沙箱：命令可以访问工作区以外的文件；有风险的操作靠 Claude 的自动审核拦下，或先请你确认/;

    await user.click(screen.getByRole("button", { name: "接入 Agent" }));
    await user.click(await screen.findByRole("radio", { name: /Claude Code/ }));
    await user.click(screen.getByRole("button", { name: "下一步" }));
    // 说明写在工作区档的选项里，只读、完全访问不写
    await user.click(screen.getByRole("combobox", { name: "权限" }));
    expect(screen.getByRole("option", { name: /^工作区/ }).textContent).toMatch(note);
    expect(screen.getByRole("option", { name: /^只读/ }).textContent).not.toMatch(note);
    expect(screen.getByRole("option", { name: /^完全访问/ }).textContent).not.toMatch(note);
    await user.click(screen.getByRole("option", { name: /^工作区/ }));
    expect(screen.getByRole("note").textContent).toMatch(note);

    // 别的运行时在 Windows 上的工作区档有自己的限制方式：不写
    await user.click(screen.getByRole("button", { name: "返回第 1 步：选择 Agent" }));
    await user.click(screen.getByRole("radio", { name: /OpenCode/ }));
    await user.click(screen.getByRole("button", { name: "下一步" }));
    await user.click(screen.getByRole("combobox", { name: "权限" }));
    expect(screen.getByRole("option", { name: /^工作区/ }).textContent).not.toMatch(note);
  });

  it("Server 不在 Windows 上（或旧版 Server 不报平台）时，Claude Code 的工作区档不写无沙箱说明", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localApi.enabled = true;
    localApi.hostPlatform = "darwin";
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );
    await user.click(screen.getByRole("button", { name: "接入 Agent" }));
    await user.click(await screen.findByRole("radio", { name: /Claude Code/ }));
    await user.click(screen.getByRole("button", { name: "下一步" }));
    await user.click(screen.getByRole("combobox", { name: "权限" }));
    expect(screen.getByRole("option", { name: /^工作区/ }).textContent).not.toContain(
      "没有系统沙箱",
    );
  });

  it("defaults clear-room confirmation to archiving and offers an explicit chat-only choice", async () => {
    const user = userEvent.setup();
    localApi.enabled = true;
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );
    await waitFor(() =>
      expect(localApi.requests.some((request) => request.url.endsWith("/api/local/session"))).toBe(
        true,
      ),
    );
    await user.click(screen.getByRole("button", { name: "管理房间 general" }));
    const dialog = screen.getByRole("dialog", { name: "房间设置 · # general" });
    await waitFor(() =>
      expect(
        within(dialog).getByRole<HTMLButtonElement>("button", { name: "清空房间" }).disabled,
      ).toBe(false),
    );
    await user.click(within(dialog).getByRole("button", { name: "清空房间" }));
    expect(
      within(dialog).getByRole<HTMLInputElement>("checkbox", {
        name: "同时归档当前白板（历史可恢复）",
      }).checked,
    ).toBe(true);
    expect(
      within(dialog).getByText(
        "进行中和阻塞的事项也会一起归档；仍占用工作区的事项会阻止清空，请先清理对应 worktree。",
      ),
    ).toBeTruthy();
    localApi.clearFailure = "受保护事项未处理，本次未删除任何记录。";
    await user.click(within(dialog).getByRole("button", { name: "确认清空" }));
    await waitFor(() => expect(within(dialog).getByText(localApi.clearFailure!)).toBeTruthy());
    expect(screen.getByRole("dialog", { name: "房间设置 · # general" })).toBe(dialog);
    localApi.clearFailure = undefined;
    await user.click(within(dialog).getByRole("button", { name: "确认清空" }));
    await waitFor(() =>
      expect(
        localApi.requests.find((request) => request.url.endsWith("/rooms/general/clear"))?.body,
      ).toEqual({
        username: "Alice",
        expectedCreatedAt: roomSummary("general").createdAt,
        whiteboard: "archive",
        entries: [],
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "房间设置 · # general" })).toBeNull(),
    );
    await user.click(screen.getByRole("button", { name: "管理房间 frontend" }));
    const otherDialog = screen.getByRole("dialog", { name: "房间设置 · # frontend" });
    await user.click(within(otherDialog).getByRole("button", { name: "清空房间" }));
    await user.click(
      within(otherDialog).getByRole("checkbox", { name: "同时归档当前白板（历史可恢复）" }),
    );
    expect(
      within(otherDialog).getByText("仅清空聊天与调用记录，保留白板，不解除工作区占用。"),
    ).toBeTruthy();
    await user.click(within(otherDialog).getByRole("button", { name: "确认清空" }));
    await waitFor(() =>
      expect(
        localApi.requests.find((request) => request.url.endsWith("/rooms/frontend/clear"))?.body,
      ).toEqual({
        username: "Alice",
        expectedCreatedAt: roomSummary("frontend").createdAt,
        whiteboard: "keep",
      }),
    );
  });

  it("clears only current board state on linked events and preserves boards for chat-only and other rooms", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const now = "2026-11-16T00:00:00.000Z";
    const entry: WhiteboardEntry = {
      id: "00000000-0000-4000-8000-0000000000b1",
      roomId: "general",
      key: "done",
      slot: "ready",
      summary: "board item",
      authorId: self.id,
      authorName: self.username,
      unblocks: [],
      createdAt: now,
      updatedAt: now,
    };
    const message: ChatMessage = {
      id: "00000000-0000-4000-8000-000000000010",
      roomId: "general",
      seq: 1,
      senderId: self.id,
      senderName: self.username,
      senderType: "human",
      content: "cleared",
      kind: "topic",
      mentions: [],
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: now,
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
        whiteboard: [entry],
      }),
    );
    const panel = screen.getByLabelText("成员列表");
    const tab = within(panel).getByRole("tab", { name: /进展/ });
    await user.click(tab);
    const board = await openAgentBoard(user, panel);
    act(() => socket.serverEvent({ type: "room.cleared", message, whiteboardArchived: false }));
    expect(within(board).getByText(entry.summary)).toBeTruthy();
    act(() =>
      socket.serverEvent({
        type: "room.cleared",
        message: { ...message, roomId: "frontend" },
        whiteboardArchived: true,
      }),
    );
    expect(within(board).getByText(entry.summary)).toBeTruthy();
    act(() => {
      socket.serverEvent({
        type: "whiteboard.removed",
        roomId: "general",
        entryId: entry.id,
        archivedEntry: { ...entry, archivedAt: now },
      });
      socket.serverEvent({ type: "room.cleared", message, whiteboardArchived: true });
    });
    expect(within(panel).queryByText(entry.summary)).toBeNull();
    expect(tab.textContent).toBe("进展");
    whiteboardApi.entries = [{ ...entry, archivedAt: now }];
    await user.click(within(board).getByRole("button", { name: "历史归档" }));
    await waitFor(() => expect(within(board).getByText(entry.summary)).toBeTruthy());
  });

  it.each([
    ["返回进展", "保存", "成功"],
    ["切到成员", "保存", "失败"],
    ["返回进展", "派发", "未确认"],
    ["切到成员", "派发", "失败"],
  ])("待办%s后仍能处理%s阶段的请求，派发结果%s", async (navigation, stage, result) => {
    const originalFetch = globalThis.fetch;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const patch = vi.fn(async () => {
      if (stage === "保存") await gate;
      return jsonResponse({});
    });
    const handoff = vi.fn<(body: string) => Promise<Response>>(async () => {
      if (stage === "派发") await gate;
      if (handoff.mock.calls.length === 1) {
        if (result === "未确认") throw new TypeError("lost response");
        if (result === "失败") return jsonResponse({}, 503);
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/handoff")) return handoff(String(init?.body));
      if (init?.method === "PATCH" && String(input).includes("/todos/")) return patch();
      return originalFetch(input, init);
    });
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const agent = participant("00000000-0000-4000-8000-000000000002", "Cedar", "agent");
    const todo = {
      id: "00000000-0000-4000-8000-0000000000b1",
      roomId: "general",
      title: "Before",
      notes: "",
      creatorId: self.id,
      creatorName: self.username,
      creatorType: "human" as const,
      assigneeId: null,
      assigneeName: null,
      sourceMessageId: null,
      sourceMessageSeq: null,
      completed: false,
      createdAt: self.joinedAt,
      updatedAt: self.joinedAt,
      completedAt: null,
    };
    act(() => {
      socket.open();
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, agent],
        messages: [],
        latestSeq: 0,
        todos: [todo],
      });
    });
    const showList = () => fireEvent.click(screen.getByRole("button", { name: /待办清单/ }));
    const progress = screen.getByRole("tab", { name: /进展/ });
    fireEvent.click(progress);
    showList();
    if (navigation === "切到成员")
      fireEvent.change(screen.getByLabelText("搜索待办"), { target: { value: todo.title } });
    fireEvent.click(screen.getByText(todo.title));
    fireEvent.click(screen.getByRole("button", { name: /待办操作：Before/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑待办" }));
    fireEvent.change(screen.getByLabelText("待办标题"), { target: { value: "After" } });
    fireEvent.change(screen.getByLabelText("待办备注"), { target: { value: "Details" } });
    fireEvent.click(screen.getByRole("combobox", { name: "负责人" }));
    fireEvent.click(screen.getByRole("option", { name: /Cedar/ }));
    fireEvent.click(screen.getByText("保存并派给 Agent"));
    await screen.findByText(stage === "保存" ? "正在保存…" : "待办已保存，正在派发…");
    act(() =>
      socket.serverEvent({
        type: "todo.updated",
        todo: { ...todo, title: "After", notes: "Details" },
      }),
    );
    fireEvent.click(
      navigation === "切到成员"
        ? screen.getByRole("tab", { name: /成员/ })
        : screen.getByRole("button", { name: "返回进展" }),
    );
    expect(screen.queryByLabelText("待办标题")).toBeNull();
    await act(async () => release());
    expect(handoff).toHaveBeenCalledTimes(1);
    if (navigation === "切到成员") fireEvent.click(progress);
    showList();
    if (result !== "成功") {
      expect(screen.getByText(new RegExp("派发.*" + result))).toBeTruthy();
      expect(screen.getByLabelText<HTMLTextAreaElement>("待办备注").value).toBe("Details");
      expect(screen.getByRole("combobox", { name: "负责人" }).textContent).toContain("Cedar");
      fireEvent.click(screen.getByText("重试派发"));
      await screen.findByText("已派给 Cedar");
      expect(handoff).toHaveBeenCalledTimes(2);
      expect(handoff.mock.calls[1]).toEqual(handoff.mock.calls[0]);
    }
    expect(screen.queryByLabelText("待办标题")).toBeNull();
    expect(patch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(handoff.mock.calls[0]![0])).toMatchObject({
      agentId: agent.id,
      clientMessageId: expect.any(String),
      expectedAssigneeId: null,
    });
  });

  it("keeps the to-do count and list synchronized with snapshots and changes", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const now = new Date().toISOString();
    const todo = {
      id: "00000000-0000-4000-8000-0000000000b1",
      roomId: "general",
      title: "Do later",
      notes: "",
      creatorId: self.id,
      creatorName: self.username,
      creatorType: "human" as const,
      assigneeId: null,
      assigneeName: null,
      sourceMessageId: null,
      sourceMessageSeq: null,
      completed: false,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    const waiting = {
      id: "00000000-0000-4000-8000-0000000000c1",
      roomId: "general",
      messageId: "00000000-0000-4000-8000-0000000000c2",
      agentId: "00000000-0000-4000-8000-0000000000c3",
      agentName: "worker",
      requesterName: self.username,
      requesterType: "human" as const,
      status: "waiting_human" as const,
      attempts: 1,
      createdAt: now,
      updatedAt: now,
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
        todos: [todo],
        invocations: [waiting],
      }),
    );
    const tab = screen.getByRole("tab", { name: /进展/ });
    expect(document.querySelector("#side-tab-todos")).toBeNull();
    expect(within(tab).getByLabelText("需要你处理 1 件")).toBeTruthy();
    expect(tab.textContent).toBe("进展1");
    await user.click(tab);
    expect(screen.queryByText("Do later")).toBeNull();
    expect(screen.getByRole("button", { name: /待办清单/ }).textContent).toContain("1");
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("tab", { name: /成员/ }).getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{ArrowRight}");
    expect(tab.getAttribute("aria-selected")).toBe("true");
    act(() =>
      socket.serverEvent({
        type: "todo.updated",
        todo: { ...todo, completed: true, completedAt: now },
      }),
    );
    expect(tab.textContent).toBe("进展1");
    expect(screen.getByRole("button", { name: /待办清单/ }).textContent).toContain("0");
    await user.click(screen.getByRole("button", { name: /待办清单/ }));
    expect(screen.getByRole("button", { name: /已完成/ }).textContent).toContain("1");
    act(() =>
      socket.serverEvent({
        type: "invocation.updated",
        invocation: { ...waiting, status: "completed" },
      }),
    );
    expect(tab.textContent).toBe("进展");
    act(() =>
      socket.serverEvent({
        type: "todo.updated",
        todo: {
          ...todo,
          id: "00000000-0000-4000-8000-0000000000b2",
          roomId: "other",
          title: "Not this room",
        },
      }),
    );
    expect(screen.queryByText("Not this room")).toBeNull();
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
        todos: [{ ...todo, title: "After reconnect" }],
      }),
    );
    expect(screen.getByText("After reconnect")).toBeTruthy();
    act(() => socket.serverEvent({ type: "todo.removed", roomId: "general", todoId: todo.id }));
    expect(screen.queryByText("After reconnect")).toBeNull();
    expect(screen.getByText("没有未完成的待办")).toBeTruthy();
  });

  it("shows the room whiteboard grouped by slot and keeps it in sync", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());

    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const agent = participant("00000000-0000-4000-8000-000000000002", "backend-agent", "agent");
    const now = new Date().toISOString();
    const entryBase = {
      roomId: "general",
      authorId: agent.id,
      authorName: "backend-agent",
      unblocks: [] as string[],
      createdAt: now,
      updatedAt: now,
    };
    const ready = {
      ...entryBase,
      id: "00000000-0000-4000-8000-0000000000b1",
      key: "api",
      slot: "ready" as const,
      summary: "登录 API 已合入，可以接前端",
      repo: "superhive",
      branch: "feat/login",
      commit: "0123456789abcdef0123",
      unblocks: ["frontend-login"],
    };
    const blockedEntry = {
      ...entryBase,
      id: "00000000-0000-4000-8000-0000000000b2",
      key: "db",
      slot: "blocked" as const,
      summary: "等待数据库迁移权限",
    };
    const directory = {
      ...entryBase,
      id: "00000000-0000-4000-8000-0000000000b4",
      key: "worktree:legacy",
      slot: "blocked" as const,
      summary: "Directory reservation",
    };
    whiteboardApi.entries = [ready, blockedEntry, directory];
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, agent],
        messages: [],
        latestSeq: 0,
        invocations: [],
        whiteboard: [ready, blockedEntry, directory],
      }),
    );

    const panel = screen.getByLabelText("成员列表");
    const tab = within(panel).getByRole("tab", { name: /进展/ });
    expect(tab.getAttribute("aria-selected")).toBe("false");
    await user.click(tab);
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(tab.textContent).toBe("进展");
    const progress = within(panel).getByRole("tabpanel");
    expect(
      within(progress)
        .getAllByRole("heading")
        .map((heading) => heading.textContent),
    ).toEqual(["最近进展", "受阻1", "最新结果1"]);
    expect(within(progress).getByText("已就绪")).toBeTruthy();
    expect(within(progress).getByText("受阻")).toBeTruthy();
    // 任务目录登记只在原文里
    expect(within(progress).queryByText("Directory reservation")).toBeNull();
    const board = await openAgentBoard(user, panel);
    expect(within(board).getAllByText("Directory reservation")).toHaveLength(1);
    const headings = within(board)
      .getAllByRole("heading")
      .map((heading) => heading.textContent);
    expect(headings).toEqual(["阻塞1", "已就绪1"]);
    expect(within(board).getByText("登录 API 已合入，可以接前端")).toBeTruthy();
    expect(within(board).getByText("feat/login")).toBeTruthy();
    expect(within(board).getByText("0123456")).toBeTruthy();
    expect(within(board).getByText("解除阻塞：frontend-login")).toBeTruthy();

    act(() =>
      socket.serverEvent({
        type: "whiteboard.updated",
        entry: {
          ...entryBase,
          id: "00000000-0000-4000-8000-0000000000b3",
          key: "ui",
          slot: "in_progress",
          summary: "正在做登录页",
        },
      }),
    );
    expect(
      within(board)
        .getAllByRole("heading")
        .map((heading) => heading.textContent),
    ).toEqual(["阻塞1", "进行中的工作1", "已就绪1"]);

    expect(
      (within(board).getByRole("checkbox", { name: "选择事项：db" }) as HTMLInputElement).disabled,
    ).toBe(false);
    expect(
      within(board).queryByRole("button", { name: "从白板移除：等待数据库迁移权限" }),
    ).toBeNull();
    await user.click(within(board).getByRole("button", { name: "归档事项：api" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "归档" }),
    );
    await waitFor(() => expect(within(board).queryByText(ready.summary)).toBeNull());
    expect(whiteboardApi.requests).toEqual([
      { action: "archive", entries: [{ id: ready.id, updatedAt: ready.updatedAt }] },
    ]);
    expect(tab.textContent).toBe("进展");
    await user.click(within(board).getByRole("button", { name: "历史归档" }));
    await waitFor(() => expect(within(board).getByText(ready.summary)).toBeTruthy());
    expect(within(board).queryByText(blockedEntry.summary)).toBeNull();
    await user.click(
      within(board).getByRole("button", { name: "从白板移除：登录 API 已合入，可以接前端" }),
    );
    const removeDialog = await screen.findByRole("alertdialog", { name: "永久删除这条历史事项？" });
    await user.click(within(removeDialog).getByRole("button", { name: "删除" }));
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
      type: "whiteboard.remove",
      entryId: ready.id,
      updatedAt: whiteboardApi.entries.find((entry) => entry.id === ready.id)!.updatedAt,
    });
    act(() =>
      socket.serverEvent({
        type: "whiteboard.removed",
        roomId: "general",
        entryId: ready.id,
      }),
    );
    expect(within(board).queryByText(ready.summary)).toBeNull();
    await user.click(within(board).getByRole("button", { name: "当前事项" }));

    act(() => {
      socket.serverEvent({
        type: "whiteboard.removed",
        roomId: "general",
        entryId: blockedEntry.id,
      });
      socket.serverEvent({
        type: "whiteboard.removed",
        roomId: "general",
        entryId: "00000000-0000-4000-8000-0000000000b3",
      });
      socket.serverEvent({ type: "whiteboard.removed", roomId: "general", entryId: directory.id });
    });
    expect(within(board).getByText("白板还是空的")).toBeTruthy();
    expect(within(board).getByText("hive_board_update")).toBeTruthy();
    await user.click(within(progress).getByRole("button", { name: "返回进展" }));
    expect(within(progress).getByText("这个房间还没有进展")).toBeTruthy();
  });

  it("does not let a stale history response resurrect deleted items or overwrite a restore", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const updatedAt = "2026-11-16T00:00:00.000Z";
    const baseEntry = {
      roomId: "general",
      authorId: "00000000-0000-4000-8000-000000000002",
      authorName: "helper",
      unblocks: [],
      createdAt: updatedAt,
      updatedAt,
      archivedAt: updatedAt,
      slot: "ready" as const,
    };
    const restored = {
      ...baseEntry,
      id: "00000000-0000-4000-8000-0000000000b1",
      key: "restored",
      summary: "restored item",
    };
    const deleted = {
      ...baseEntry,
      id: "00000000-0000-4000-8000-0000000000b2",
      key: "deleted",
      summary: "deleted item",
    };
    let resolveHistory!: (response: Response) => void;
    const originalFetch = (fetch as ReturnType<typeof vi.fn>).getMockImplementation()!;
    (fetch as ReturnType<typeof vi.fn>).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes("/whiteboard?view=all")
          ? new Promise<Response>((resolve) => {
              resolveHistory = resolve;
            })
          : originalFetch(input, init),
    );
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
        whiteboard: [],
      }),
    );
    const panel = screen.getByLabelText("成员列表");
    const tab = within(panel).getByRole("tab", { name: /进展/ });
    await user.click(tab);
    const board = await openAgentBoard(user, panel);
    await user.click(within(board).getByRole("button", { name: "历史归档" }));
    await waitFor(() => expect(resolveHistory).toBeTypeOf("function"));
    const current: WhiteboardEntry = { ...restored };
    delete current.archivedAt;
    act(() => {
      socket.serverEvent({
        type: "whiteboard.updated",
        entry: { ...current, updatedAt: new Date().toISOString() },
      });
      socket.serverEvent({ type: "whiteboard.removed", roomId: "general", entryId: deleted.id });
      resolveHistory(jsonResponse({ entries: [restored, deleted] }));
    });
    await waitFor(() => expect(within(panel).queryByText("正在加载白板历史…")).toBeNull());
    expect(within(board).queryByText(deleted.summary)).toBeNull();
    expect(within(board).queryByText(restored.summary)).toBeNull();
    await user.click(within(board).getByRole("button", { name: "当前事项" }));
    expect(within(board).getByText(restored.summary)).toBeTruthy();
    expect(tab.textContent).toBe("进展");
  });

  it.each(["snapshot", "clear"])(
    "discards a history request after a room %s",
    async (eventType) => {
      const user = userEvent.setup();
      localStorage.setItem("superhive.username", "Alice");
      localStorage.setItem("superhive.notify-prompt-dismissed", "true");
      let resolveHistory!: (response: Response) => void;
      let historyRequests = 0;
      const originalFetch = (fetch as ReturnType<typeof vi.fn>).getMockImplementation()!;
      (fetch as ReturnType<typeof vi.fn>).mockImplementation(
        (input: RequestInfo | URL, init?: RequestInit) =>
          String(input).includes("/whiteboard?view=all")
            ? historyRequests++ === 0
              ? new Promise<Response>((resolve) => {
                  resolveHistory = resolve;
                })
              : Promise.resolve(jsonResponse({ entries: [] }))
            : originalFetch(input, init),
      );
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const socket = FakeWebSocket.instances[0]!;
      act(() => socket.open());
      const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
      const snapshot = {
        type: "room.snapshot" as const,
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
        whiteboard: [],
      };
      act(() => socket.serverEvent(snapshot));
      const panel = screen.getByLabelText("成员列表");
      await user.click(within(panel).getByRole("tab", { name: /进展/ }));
      const board = await openAgentBoard(user, panel);
      await user.click(within(board).getByRole("button", { name: "历史归档" }));
      await waitFor(() => expect(resolveHistory).toBeTypeOf("function"));
      act(() => {
        if (eventType === "snapshot") socket.serverEvent(snapshot);
        else
          socket.serverEvent({
            type: "room.cleared",
            whiteboardArchived: true,
            message: {
              id: "00000000-0000-4000-8000-000000000010",
              roomId: "general",
              seq: 1,
              senderId: self.id,
              senderName: self.username,
              senderType: "human",
              content: "cleared",
              kind: "topic",
              mentions: [],
              traceId: "00000000-0000-4000-8000-000000000011",
              hopCount: 0,
              createdAt: "2026-11-16T00:00:00.000Z",
            },
          });
        resolveHistory(
          jsonResponse({
            entries: [
              {
                id: "00000000-0000-4000-8000-0000000000b1",
                key: "old",
                roomId: "general",
                slot: "ready",
                summary: "stale history",
                archivedAt: "2026-11-16T00:00:00.000Z",
                updatedAt: "2026-11-16T00:00:00.000Z",
                createdAt: "2026-11-16T00:00:00.000Z",
                authorId: self.id,
                authorName: "Alice",
                unblocks: [],
              },
            ],
          }),
        );
      });
      await waitFor(() => expect(within(panel).queryByText("正在加载白板历史…")).toBeNull());
      expect(within(panel).queryByText("stale history")).toBeNull();
      expect(historyRequests).toBe(2);
    },
  );

  it("shows a thinking card in the conversation while an agent works and folds it above the reply", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const agent = participant("00000000-0000-4000-8000-000000000002", "helper", "agent");
    const now = new Date().toISOString();
    const message: ChatMessage = {
      id: "00000000-0000-4000-8000-0000000000a1",
      roomId: "general",
      seq: 1,
      senderId: self.id,
      senderName: "Alice",
      senderType: "human",
      content: "@helper 提交一下",
      mentions: ["helper"],
      traceId: "00000000-0000-4000-8000-0000000000a2",
      hopCount: 0,
      createdAt: now,
    };
    const invocation = {
      id: "00000000-0000-4000-8000-0000000000a3",
      roomId: "general",
      messageId: message.id,
      agentId: agent.id,
      agentName: "helper",
      requesterId: self.id,
      requesterName: "Alice",
      requesterType: "human" as const,
      status: "running" as const,
      attempts: 1,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
    };
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, agent],
        messages: [message],
        latestSeq: 1,
        invocations: [invocation],
      }),
    );
    act(() =>
      socket.serverEvent({
        type: "invocation.trace",
        roomId: "general",
        invocationId: invocation.id,
        steps: [
          { id: "x", kind: "text", text: "先看一下改动", startedAt: now, endedAt: now },
          {
            id: "t1",
            kind: "tool",
            tool: "command",
            summary: "git status",
            status: "running",
            startedAt: now,
          },
        ],
      }),
    );
    const list = () =>
      within(document.querySelector(".message-list")!.shadowRoot as unknown as HTMLElement);
    // 对话流里出现「思考中」卡片：顶部是当前这一步，主体是中途说的话，命令收成一行
    const card = await waitFor(() => list().getByRole("article", { name: "helper 正在处理" }));
    expect(card.querySelector(".thinking-card-narrative")).toBeNull();
    expect(within(card).getByText("先看一下改动")).toBeTruthy();
    await userEvent.setup().click(within(card).getByRole("button", { name: "查看过程" }));
    expect(within(card).getByText("运行 git status")).toBeTruthy();
    await waitFor(() => expect(within(card).getByText("先看一下改动")).toBeTruthy());
    // 步骤收成一行汇总，点了看完整时间线
    expect(within(card).getByRole("button", { name: /运行 1 条命令.*看完整时间线/ })).toBeTruthy();
    // 状态行不再重复当前这一步；卡片挂在它在处理的那条消息正下方，底部只留一个「helper 正在处理」小胶囊
    expect(list().getAllByText("运行 git status")).toHaveLength(1);
    const shadowRoot = document.querySelector(".message-list")!.shadowRoot!;
    expect(card.previousElementSibling?.getAttribute("data-message-id")).toBe(message.id);
    // 胶囊固定在输入框正上方（Composer 里），不在消息列表的滚动容器里
    expect(shadowRoot.querySelector(".typing")).toBeNull();
    const typing = document.querySelector(".composer > .typing")!;
    expect(
      [...typing.querySelectorAll("ul .typing-agent strong")].map((n) => n.textContent),
    ).toEqual(["helper"]);
    expect(typing.querySelector(".thinking-card")).toBeNull();
    // 思考摘要按纯文本显示，和中途说的话分开
    act(() =>
      socket.serverEvent({
        type: "invocation.trace",
        roomId: "general",
        invocationId: invocation.id,
        steps: [
          {
            id: "th1",
            kind: "thinking",
            text: "<b>Checking</b> the diff [link](https://x.y)",
            startedAt: now,
          },
        ],
      }),
    );
    // 思考按 Markdown 渲染：HTML 原样显示成文字，链接不可点
    await waitFor(() => expect(within(card).getByText("link")).toBeTruthy());
    expect(within(card).getByText("link").closest(".thinking-card-line.thinking")).toBeTruthy();
    expect(card.textContent).toContain("<b>Checking</b>");
    expect(within(card).queryByRole("link")).toBeNull();

    // 详情弹窗里的完整时间线默认收起，免得同一份内容摆两遍
    await userEvent.setup().click(list().getByRole("button", { name: /@helper.*查看调用详情/ }));
    const dialog = screen.getByRole("dialog", { name: "调用详情" });
    const full = within(dialog)
      .getByText(/完整执行过程（3 步）/)
      .closest("details")!;
    expect(full.open).toBe(false);
    const trace = within(dialog).getByRole("region", { name: "执行过程" });
    act(() =>
      socket.serverEvent({
        type: "invocation.trace",
        roomId: "general",
        invocationId: invocation.id,
        steps: [{ id: "t1", kind: "tool", status: "error", startedAt: now, endedAt: now }],
      }),
    );
    expect(within(trace).getByText("失败")).toBeTruthy();
    await userEvent.setup().keyboard("{Escape}");

    // 做完并回复：卡片消失，回复上方收成一行回顾，点开还能看这一轮的过程
    const reply: ChatMessage = {
      ...message,
      id: "00000000-0000-4000-8000-0000000000a4",
      seq: 2,
      senderId: agent.id,
      senderName: "helper",
      senderType: "agent",
      content: "提交好了",
      mentions: [],
      parentMessageId: message.id,
    };
    act(() => {
      socket.serverEvent({
        type: "invocation.trace",
        roomId: "general",
        invocationId: invocation.id,
        steps: [],
        ended: true,
      });
      socket.serverEvent({ type: "message.created", message: reply });
      socket.serverEvent({
        type: "invocation.updated",
        invocation: {
          ...invocation,
          status: "completed",
          finishedAt: now,
          updatedAt: now,
          replyMessageId: reply.id,
        },
      });
    });
    await waitFor(() =>
      expect(list().queryByRole("article", { name: "helper 正在处理" })).toBeNull(),
    );
    const recap = list().getByRole("button", { name: /^helper 的过程/ });
    expect(recap.textContent).toContain("运行 1 条命令");
    await userEvent.setup().click(recap);
    await waitFor(() => expect(list().getByText("先看一下改动")).toBeTruthy());
  });

  it("clicking a busy agent in the member list jumps to what it is working on instead of mentioning it", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const busy = { ...participant("00000000-0000-4000-8000-000000000002", "helper", "agent") };
    busy.status = "busy";
    const idle = participant("00000000-0000-4000-8000-000000000003", "idle-bot", "agent");
    const now = new Date().toISOString();
    const ask = (seq: number, content: string): ChatMessage => ({
      id: `00000000-0000-4000-8000-0000000001${String(seq).padStart(2, "0")}`,
      roomId: "general",
      seq,
      senderId: self.id,
      senderName: "Alice",
      senderType: "human",
      content,
      mentions: ["helper"],
      traceId: "00000000-0000-4000-8000-0000000000f1",
      hopCount: 0,
      createdAt: now,
    });
    const queuedAsk = ask(1, "@helper 排队的那件");
    const runningAsk = ask(2, "@helper 正在做的那件");
    const task = (id: string, message: ChatMessage, status: "running" | "queued") => ({
      id,
      roomId: "general",
      messageId: message.id,
      agentId: busy.id,
      agentName: "helper",
      requesterId: self.id,
      requesterName: "Alice",
      requesterType: "human" as const,
      status,
      attempts: 1,
      createdAt: now,
      updatedAt: now,
    });
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, busy, idle],
        messages: [queuedAsk, runningAsk],
        latestSeq: 2,
        invocations: [
          task("00000000-0000-4000-8000-0000000002a1", queuedAsk, "queued"),
          task("00000000-0000-4000-8000-0000000002a2", runningAsk, "running"),
        ],
      }),
    );
    const memberRow = (name: string) =>
      [...document.querySelectorAll<HTMLElement>(".member-list .member")].find(
        (row) => row.querySelector("strong")?.firstChild?.textContent === name,
      )!;
    await waitFor(() => expect(memberRow("helper").classList.contains("has-task")).toBe(true));
    const row = memberRow("helper");
    // 悬停提示和读屏描述说明点击会跳过去，副标题不变（默认的「通用协作 Agent」不显示）
    const hint = document.getElementById(row.getAttribute("aria-describedby")!)!;
    expect(hint.textContent).toBe("正在处理 #2 等 2 条 · 点击跳过去");
    expect(row.querySelector("small")?.textContent).not.toContain("点击跳过去");
    expect(row.hasAttribute("title")).toBe(false);
    expect(memberRow("idle-bot").classList.contains("has-task")).toBe(false);

    const shadow = () => document.querySelector(".message-list")!.shadowRoot!;
    const highlighted = (message: ChatMessage) =>
      shadow()
        .querySelector(`[data-message-id="${message.id}"]`)
        ?.classList.contains("highlighted");
    const composer = screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement;

    // 名字旁写着正在执行的这一轮跑了多久
    expect(row.querySelector(".member-elapsed")?.textContent).toMatch(/^\d+ 秒$/);
    expect(row.querySelector(".member-brief")?.textContent).toBe("执行中");
    expect(row.querySelector(".member-work")).toBeNull();
    const details = screen.getByRole("button", { name: "显示详情" });
    fireEvent.click(details);
    expect(row.querySelector(".member-work")?.textContent).toContain("正在做的那件");
    expect(row.querySelector(".member-brief")).toBeNull();
    fireEvent.click(details);
    expect(memberRow("idle-bot").querySelector(".member-elapsed")).toBeNull();
    // 正在处理的点在名字这一行、紧挨着计时左边（原来是这一行最右边的橙点）；空闲的不画点
    const runningDot = row.querySelector(".member-name-row > .status-dot.busy");
    expect(runningDot?.getAttribute("aria-label")).toBe("正在处理");
    expect(runningDot?.nextElementSibling).toBe(row.querySelector(".member-elapsed"));
    expect(row.querySelector(":scope > .status-dot")).toBeNull();
    expect(memberRow("idle-bot").querySelector(".status-dot")).toBeNull();

    // 先跳正在执行的那条：跳到对话流里它的执行过程卡（挂在原消息下面）并闪一下，有多条时提示第几条
    await user.click(row);
    await waitFor(() =>
      expect(
        shadow().querySelector(
          '.thinking-card.jump-flash[data-invocation-id="00000000-0000-4000-8000-0000000002a2"]',
        ),
      ).toBeTruthy(),
    );
    expect(await screen.findByText("@helper 在办的第 1/2 条")).toBeTruthy();
    expect(composer.value).toBe("");
    // 再点一次循环到下一条（键盘也行）
    row.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(highlighted(queuedAsk)).toBe(true));
    expect(await screen.findByText("@helper 在办的第 2/2 条")).toBeTruthy();
    expect(composer.value).toBe("");

    // 忙碌时 @ 它走名字旁的按钮
    await user.click(within(row).getByRole("button", { name: "在输入框里 @helper" }));
    expect(composer.value).toBe("@helper ");
    // 空闲的 Agent 点击跳最近消息（未发过消息时提示），@ 它同样走名字旁的快捷按钮
    const idleRow = memberRow("idle-bot");
    await user.click(idleRow);
    expect(composer.value).toBe("@helper ");
    expect(await screen.findByText("@idle-bot 在这个房间还没有发过消息。")).toBeTruthy();
    await user.click(within(idleRow).getByRole("button", { name: "在输入框里 @idle-bot" }));
    expect(composer.value).toContain("@idle-bot");
  });

  it("clicking an idle or offline agent jumps to its latest message (including unloaded history) while keeping @ shortcut and human click", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const now = new Date().toISOString();
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const bob = participant("00000000-0000-4000-8000-000000000002", "Bob", "human");
    const idle = participant("00000000-0000-4000-8000-000000000003", "idle-bot", "agent");
    const offline = {
      ...participant("00000000-0000-4000-8000-000000000004", "past-bot", "agent"),
      status: "offline" as const,
      provider: "codex",
    };
    const quiet = participant("00000000-0000-4000-8000-000000000005", "quiet-bot", "agent");
    const makeMsg = (
      seq: number,
      sender: Participant,
      content: string,
      extra: Partial<ChatMessage> = {},
    ): ChatMessage => ({
      id: `00000000-0000-4000-8000-0000000009${String(seq).padStart(2, "0")}`,
      roomId: "general",
      seq,
      senderId: sender.id,
      senderName: sender.username,
      senderType: sender.type,
      content,
      mentions: [],
      traceId: "00000000-0000-4000-8000-0000000000f9",
      hopCount: 0,
      createdAt: now,
      ...extra,
    });
    const oldOfflineReply = makeMsg(1, offline, "早前的离线 Agent 报告");
    const idleFirst = makeMsg(4, idle, "第一版结果");
    const idleLatest = makeMsg(5, idle, "最新一条结果");
    const idleReceipt = makeMsg(6, idle, "📬 子任务回执", { kind: "receipt" });
    crossRoom.searchable = [oldOfflineReply, idleFirst, idleLatest, idleReceipt];
    artifactsApi.history = [
      oldOfflineReply,
      makeMsg(2, self, "中间消息"),
      makeMsg(3, self, "继续"),
      idleFirst,
      idleLatest,
      idleReceipt,
    ];
    localApi.enabled = true;
    localApi.agents = [
      localAgent({
        id: "00000000-0000-4000-8000-0000000000d1",
        name: "past-bot",
        provider: "codex",
        status: "stopped",
        cwd: "/tmp/demo",
      }),
    ];

    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, bob, idle, quiet, offline],
        messages: [idleFirst, idleLatest, idleReceipt],
        firstSeq: 1,
        latestSeq: 6,
      }),
    );

    const memberRow = (name: string) =>
      [...document.querySelectorAll<HTMLElement>(".member-list .member")].find(
        (row) => row.querySelector("strong")?.firstChild?.textContent === name,
      )!;
    const shadow = () => document.querySelector(".message-list")!.shadowRoot!;
    const highlighted = (message: ChatMessage) =>
      shadow()
        .querySelector(`[data-message-id="${message.id}"]`)
        ?.classList.contains("highlighted");
    const composer = screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement;

    const idleRow = await waitFor(() => {
      const el = memberRow("idle-bot");
      expect(el).toBeTruthy();
      return el;
    });
    expect(document.getElementById(idleRow.getAttribute("aria-describedby")!)?.textContent).toBe(
      "最近消息 #5 · 点击跳过去",
    );
    await user.click(idleRow);
    await waitFor(() => expect(highlighted(idleLatest)).toBe(true));
    expect(highlighted(idleReceipt)).toBe(false);
    expect(composer.value).toBe("");

    // 离线 Agent 最近消息在更早历史里：经 /api/search 找到并补拉后高亮跳转
    const offlineRow = memberRow("past-bot");
    expect(offlineRow.getAttribute("role")).toBe("button");
    expect(offlineRow.tabIndex).toBe(0);
    // 点离线行里的「启动」按钮不能冒泡触发跳转（先等本机列表载入完成）
    const startBtn = await within(offlineRow).findByRole("button", { name: "启动 past-bot" });
    expect(document.getElementById(offlineRow.getAttribute("aria-describedby")!)?.textContent).toBe(
      "点击跳到最近一条消息",
    );
    await user.click(startBtn);
    expect(
      localApi.requests.some((request) =>
        request.url.endsWith("/api/local/agents/00000000-0000-4000-8000-0000000000d1/start"),
      ),
    ).toBe(true);
    expect(highlighted(oldOfflineReply)).toBeFalsy();

    await user.click(offlineRow);
    await waitFor(() => expect(highlighted(oldOfflineReply)).toBe(true));
    expect(composer.value).toBe("");

    // 没发过消息的 Agent 给出明确提示
    await user.click(memberRow("quiet-bot"));
    expect(await screen.findByText("@quiet-bot 在这个房间还没有发过消息。")).toBeTruthy();
    expect(composer.value).toBe("");

    // 移动端成员抽屉里用键盘跳到空闲 Agent 的最近消息，抽屉关闭后焦点还给触发按钮
    const trigger = screen.getByRole("button", { name: "打开成员列表" });
    await user.click(trigger);
    expect(document.querySelector(".members-panel.mobile-open")).toBeTruthy();
    idleRow.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(document.querySelector(".members-panel.mobile-open")).toBeNull();

    // 人类成员点击仍保留 @，空闲 Agent 也可通过悬停的 @ 快捷按钮 @
    await user.click(memberRow("Bob"));
    expect(composer.value).toBe("@Bob ");
    await user.click(within(idleRow).getByRole("button", { name: "在输入框里 @idle-bot" }));
    expect(composer.value).toBe("@Bob @idle-bot ");
  });

  it("clicking an agent that is waiting on you jumps to its question before what it is running", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const helper = { ...participant("00000000-0000-4000-8000-000000000002", "helper", "agent") };
    helper.status = "busy";
    const now = new Date().toISOString();
    helper.context = { contextTokens: 170_000, compactWindow: 200_000, at: now };
    const message = (seq: number, content: string, extra: Partial<ChatMessage> = {}) =>
      ({
        id: `00000000-0000-4000-8000-0000000004${String(seq).padStart(2, "0")}`,
        roomId: "general",
        seq,
        senderId: self.id,
        senderName: "Alice",
        senderType: "human",
        content,
        mentions: ["helper"],
        traceId: "00000000-0000-4000-8000-0000000000f1",
        hopCount: 0,
        createdAt: now,
        ...extra,
      }) as ChatMessage;
    const first = message(1, "@helper 迁一下数据");
    const asked = message(2, "@Alice ❓ 旧数据也迁过去吗？", {
      senderId: helper.id,
      senderName: "helper",
      senderType: "agent",
      kind: "question",
      mentions: ["Alice"],
      parentMessageId: first.id,
    });
    const second = message(3, "@helper 顺便看下日志");
    const call = (id: string, trigger: ChatMessage, extra: Partial<Invocation>) =>
      ({
        id,
        roomId: "general",
        messageId: trigger.id,
        agentId: helper.id,
        agentName: "helper",
        requesterId: self.id,
        requesterName: "Alice",
        requesterType: "human",
        attempts: 1,
        createdAt: now,
        updatedAt: now,
        ...extra,
      }) as Invocation;
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, helper],
        messages: [first, asked, second],
        latestSeq: 3,
        invocations: [
          call("00000000-0000-4000-8000-0000000004a1", second, {
            status: "running",
            startedAt: now,
          }),
          call("00000000-0000-4000-8000-0000000004a2", first, {
            status: "waiting_human",
            finishedAt: now,
            questionMessageId: asked.id,
            questionSeq: asked.seq,
          }),
        ],
      }),
    );
    const row = await waitFor(() => {
      const element = document.querySelector<HTMLElement>(".member-list .member.has-task");
      expect(element).toBeTruthy();
      return element!;
    });
    // 悬停提示写明在等你回答哪条；名字旁的计时算的是正在跑的那一轮
    expect(document.getElementById(row.getAttribute("aria-describedby")!)?.textContent).toBe(
      "等你回答 #1 等 2 条 · 点击跳过去",
    );
    expect(row.querySelector(".member-brief.warning")?.textContent).toBe("等你回答");
    expect(row.querySelector(".member-limit")).toBeNull();
    expect(row.querySelector(".member-elapsed")).toBeTruthy();
    // 展开后的任务行也要有窄栏短标签，同时保留完整状态和任务摘要。
    const details = screen.getByRole("button", { name: "显示详情" });
    fireEvent.click(details);
    const work = row.querySelector(".member-work.waiting")!;
    expect(work.firstElementChild?.getAttribute("data-short")).toBe("待回答");
    expect(work.firstElementChild?.textContent).toBe("等你回答");
    expect(work.lastElementChild?.textContent).toBe("迁一下数据");
    fireEvent.click(details);
    const shadow = () => document.querySelector(".message-list")!.shadowRoot!;
    // 先跳到等你回答的那条提问并高亮
    await user.click(row);
    await waitFor(() =>
      expect(
        shadow()
          .querySelector(`[data-message-id="${asked.id}"]`)
          ?.classList.contains("highlighted"),
      ).toBe(true),
    );
    // 再点一次才轮到正在跑的那张过程卡
    await user.click(row);
    await waitFor(() =>
      expect(
        shadow().querySelector(
          '.thinking-card.jump-flash[data-invocation-id="00000000-0000-4000-8000-0000000004a1"]',
        ),
      ).toBeTruthy(),
    );

    // 在成员抽屉里键盘跳回提问，抽屉关闭后焦点不能落在 body。
    const trigger = screen.getByRole("button", { name: "打开成员列表" });
    await user.click(trigger);
    expect(document.querySelector(".members-panel.mobile-open")).toBeTruthy();
    row.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(document.querySelector(".members-panel.mobile-open")).toBeNull();
  });

  it("only counts the agent's tasks in this room: a namesake busy in another room stays idle here", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const now = new Date().toISOString();
    const elsewhere: ChatMessage = {
      id: "00000000-0000-4000-8000-000000000301",
      roomId: "frontend",
      seq: 42,
      senderId: "00000000-0000-4000-8000-000000000302",
      senderName: "Bob",
      senderType: "human",
      content: "@helper 改一下登录页",
      mentions: ["helper"],
      traceId: "00000000-0000-4000-8000-000000000303",
      hopCount: 0,
      createdAt: now,
    };
    const here: ChatMessage = {
      ...elsewhere,
      id: "00000000-0000-4000-8000-000000000311",
      roomId: "general",
      seq: 7,
      content: "@worker 跑一下测试",
      mentions: ["worker"],
    };
    const call = (
      id: string,
      message: ChatMessage,
      agentName: string,
      extra: Partial<Invocation> = {},
    ): Invocation => ({
      id,
      roomId: message.roomId,
      messageId: message.id,
      agentId: "00000000-0000-4000-8000-000000000305",
      agentName,
      requesterName: "Bob",
      requesterType: "human",
      status: "running",
      attempts: 1,
      startedAt: now,
      createdAt: now,
      updatedAt: now,
      ...extra,
    });
    crossRoom.invocationMessages = [elsewhere, here];
    crossRoom.invocations = [
      // 别的房间那个同名 helper 在跑、在等人回答：都是那边的事
      call("00000000-0000-4000-8000-000000000304", elsewhere, "helper"),
      call("00000000-0000-4000-8000-000000000306", elsewhere, "helper", {
        status: "waiting_human",
      }),
      // 当前房间的 worker 在跑（只在跨房间的在办列表里，快照里没带）：照旧算
      call("00000000-0000-4000-8000-000000000312", here, "worker"),
    ];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const helper = participant("00000000-0000-4000-8000-000000000002", "helper", "agent");
    const worker = participant("00000000-0000-4000-8000-000000000003", "worker", "agent");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, helper, worker],
        messages: [here],
        latestSeq: 7,
      }),
    );
    const memberRow = (name: string) =>
      [...document.querySelectorAll<HTMLElement>(".member-list .member")].find(
        (row) => row.querySelector("strong")?.firstChild?.textContent === name,
      )!;
    // 跨房间的在办列表到了：当前房间的 worker 计时，点它会跳过去
    await waitFor(() => expect(memberRow("worker").classList.contains("has-task")).toBe(true));
    expect(memberRow("worker").querySelector(".member-elapsed")).toBeTruthy();
    // helper 只在别的房间有事：这里不计时、不画忙碌的点，提示里也不提别的房间
    const row = memberRow("helper");
    expect(row.classList.contains("has-task")).toBe(false);
    expect(row.querySelector(".member-elapsed")).toBeNull();
    expect(row.querySelector(".status-dot.busy")).toBeNull();
    expect(document.getElementById(row.getAttribute("aria-describedby")!)?.textContent).toBe(
      "点击跳到最近一条消息",
    );
    // 点它按当前房间空闲 Agent 找最近消息（不切到别的房间，也不塞进 @）
    const composer = screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement;
    await user.click(row);
    expect(await screen.findByText("@helper 在这个房间还没有发过消息。")).toBeTruthy();
    expect(composer.value).toBe("");
    expect(FakeWebSocket.instances).toHaveLength(1);

    // 当前房间的 helper 也接了一件：只算这一件，别的房间那两条不算进条数、也不往前排
    const ask: ChatMessage = {
      ...here,
      id: "00000000-0000-4000-8000-000000000321",
      seq: 8,
      content: "@helper 看下这个报错",
      mentions: ["helper"],
    };
    const mine = call("00000000-0000-4000-8000-000000000322", ask, "helper", {
      agentId: helper.id,
    });
    act(() => {
      socket.serverEvent({ type: "message.created", message: ask });
      socket.serverEvent({ type: "invocation.updated", invocation: mine });
    });
    await waitFor(() => expect(memberRow("helper").classList.contains("has-task")).toBe(true));
    const busyRow = memberRow("helper");
    expect(document.getElementById(busyRow.getAttribute("aria-describedby")!)?.textContent).toBe(
      "正在处理 #8 · 点击跳过去",
    );
    expect(busyRow.querySelector(".member-elapsed")).toBeTruthy();
    // 点它跳到这个房间里那张执行过程卡，不切房间
    await user.click(busyRow);
    await waitFor(() =>
      expect(
        document
          .querySelector(".message-list")!
          .shadowRoot!.querySelector(`.jump-flash[data-invocation-id="${mine.id}"]`),
      ).toBeTruthy(),
    );
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(screen.queryByText(/@helper 在办的第/)).toBeNull();
  });

  it("右侧成员列表按当前子会话隔离：其它子会话忙碌的 Agent 不在当前会话置顶、亮蓝点或计时，切入该子会话才显示", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const subA = "99999999-9999-4999-8999-9999999999a1";
    const subB = "99999999-9999-4999-8999-9999999999b2";
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    document.querySelector<HTMLElement>(".message-list")!.scrollTo = vi.fn();
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const bee = {
      ...participant("00000000-0000-4000-8000-000000000002", "rd-mini-bee", "agent"),
      status: "busy" as const,
    };
    const idle = participant("00000000-0000-4000-8000-000000000003", "idle-bot", "agent");
    const subAsk: ChatMessage = {
      id: "00000000-0000-4000-8000-000000000401",
      roomId: "general",
      sessionId: subA,
      seq: 10,
      senderId: self.id,
      senderName: "Alice",
      senderType: "human",
      content: "@rd-mini-bee 复核 PR #47",
      mentions: ["rd-mini-bee"],
      traceId: "trace-sub-a",
      hopCount: 0,
      createdAt: "2026-12-25T07:00:00.000Z",
    };
    const subRunning: Invocation = {
      id: "00000000-0000-4000-8000-000000000402",
      roomId: "general",
      sessionId: subA,
      messageId: subAsk.id,
      agentId: bee.id,
      agentName: "rd-mini-bee",
      requesterName: "Alice",
      requesterType: "human",
      status: "running",
      attempts: 1,
      startedAt: new Date(Date.now() - 5_000).toISOString(),
      createdAt: "2026-12-25T07:00:00.000Z",
      updatedAt: "2026-12-25T07:00:05.000Z",
    };
    act(() => {
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, idle, bee],
        messages: [subAsk],
        latestSeq: 10,
        invocations: [subRunning],
      });
      socket.serverEvent({
        type: "rooms.changed",
        room: {
          ...roomSummary("general"),
          latestSeq: 10,
          sessions: [
            { id: "main", title: "", firstSeq: 1, latestSeq: 1, unreadSeq: 1, archived: false },
            {
              id: subA,
              title: "ISSUE&PR",
              firstSeq: 10,
              latestSeq: 10,
              unreadSeq: 10,
              archived: false,
            },
            {
              id: subB,
              title: "其它话题",
              firstSeq: 11,
              latestSeq: 11,
              unreadSeq: 11,
              archived: false,
            },
          ],
        },
      });
    });

    const memberRow = (name: string) =>
      [...document.querySelectorAll<HTMLElement>(".member-list .member")].find(
        (row) => row.querySelector("strong")?.firstChild?.textContent === name,
      )!;
    const sidebar = within(screen.getByLabelText("成员列表"));

    // 1. 在主对话查看：rd-mini-bee 只在 ISSUE&PR 忙，虽房间级 status=busy，但主对话不置顶、无蓝点、无计时、无「处理中」
    await waitFor(() => expect(memberRow("rd-mini-bee")).toBeTruthy());
    expect(sidebar.queryByRole("heading", { name: /^当前任务/ })).toBeNull();
    expect(sidebar.getByRole("heading", { name: "在线成员" })).toBeTruthy();
    const mainBeeRow = memberRow("rd-mini-bee");
    expect(mainBeeRow.classList.contains("has-task")).toBe(false);
    expect(mainBeeRow.querySelector(".status-dot.busy")).toBeNull();
    expect(mainBeeRow.querySelector(".member-elapsed")).toBeNull();
    expect(mainBeeRow.querySelector(".member-brief")).toBeNull();
    expect(document.getElementById(mainBeeRow.getAttribute("aria-describedby")!)?.textContent).toBe(
      "点击跳到最近一条消息",
    );

    // 2. 切入 ISSUE&PR 子会话：rd-mini-bee 置顶到「当前任务 1」，亮蓝点、计时并显示「执行中」，点击跳到过程卡
    const sessionRow = (title: string) =>
      [...document.querySelectorAll<HTMLButtonElement>(".session-branch .session-row")].find(
        (button) => button.textContent?.includes(title),
      )!;
    await user.click(sessionRow("ISSUE&PR"));
    await waitFor(() => expect(memberRow("rd-mini-bee").classList.contains("has-task")).toBe(true));
    expect(sidebar.getByRole("heading", { name: "当前任务 1" })).toBeTruthy();
    const subBeeRow = memberRow("rd-mini-bee");
    expect(subBeeRow.querySelector(".status-dot.busy")).toBeTruthy();
    expect(subBeeRow.querySelector(".member-elapsed")).toBeTruthy();
    expect(subBeeRow.querySelector(".member-brief")?.textContent).toBe("执行中");
    await user.click(subBeeRow);
    await waitFor(() =>
      expect(
        document
          .querySelector(".message-list")!
          .shadowRoot!.querySelector(
            `.thinking-card.jump-flash[data-invocation-id="${subRunning.id}"]`,
          ),
      ).toBeTruthy(),
    );

    // 3. 切入另一个空闲子会话「其它话题」：rd-mini-bee 再次不置顶、无蓝点、无计时
    await user.click(sessionRow("其它话题"));
    await waitFor(() =>
      expect(memberRow("rd-mini-bee").classList.contains("has-task")).toBe(false),
    );
    expect(sidebar.queryByRole("heading", { name: /^当前任务/ })).toBeNull();
    expect(memberRow("rd-mini-bee").querySelector(".status-dot.busy")).toBeNull();
    expect(memberRow("rd-mini-bee").querySelector(".member-elapsed")).toBeNull();

    // 4. 切回主对话，并在主对话增加一条 waiting_human（此时 ISSUE&PR 仍在 running）：主对话只显示「等你回答」且不亮蓝点
    const mainBtn = [
      ...document.querySelectorAll<HTMLButtonElement>(".session-branch .session-row"),
    ].find((button) => button.textContent?.includes("主对话"))!;
    await user.click(mainBtn);
    const mainAsk: ChatMessage = {
      id: "00000000-0000-4000-8000-000000000403",
      roomId: "general",
      seq: 12,
      senderId: self.id,
      senderName: "Alice",
      senderType: "human",
      content: "@rd-mini-bee 主对话确认一下",
      mentions: ["rd-mini-bee"],
      traceId: "trace-main",
      hopCount: 0,
      createdAt: "2026-12-25T07:01:00.000Z",
    };
    const mainWaiting: Invocation = {
      id: "00000000-0000-4000-8000-000000000404",
      roomId: "general",
      messageId: mainAsk.id,
      agentId: bee.id,
      agentName: "rd-mini-bee",
      requesterName: "Alice",
      requesterType: "human",
      status: "waiting_human",
      attempts: 1,
      createdAt: "2026-12-25T07:01:00.000Z",
      updatedAt: "2026-12-25T07:01:02.000Z",
    };
    act(() => {
      socket.serverEvent({ type: "message.created", message: mainAsk });
      socket.serverEvent({ type: "invocation.updated", invocation: mainWaiting });
    });
    await waitFor(() => expect(memberRow("rd-mini-bee").classList.contains("has-task")).toBe(true));
    const waitingRow = memberRow("rd-mini-bee");
    expect(waitingRow.querySelector(".member-brief.warning")?.textContent).toBe("等你回答");
    expect(waitingRow.querySelector(".status-dot.busy")).toBeNull();
    expect(waitingRow.querySelector(".member-elapsed")).toBeNull();

    // 5. 主对话再开始一条 running（双会话并发）：主对话只计主对话任务，不提示「2 会话并行」且不混入 ISSUE&PR
    const mainRun: Invocation = {
      ...mainWaiting,
      status: "running",
      startedAt: new Date(Date.now() - 2_000).toISOString(),
      updatedAt: "2026-12-25T07:01:05.000Z",
    };
    act(() => {
      socket.serverEvent({ type: "invocation.updated", invocation: mainRun });
    });
    await waitFor(() =>
      expect(memberRow("rd-mini-bee").querySelector(".member-brief")?.textContent).toBe("执行中"),
    );
    const mainRunningRow = memberRow("rd-mini-bee");
    expect(mainRunningRow.querySelector(".status-dot.busy")).toBeTruthy();
    expect(
      document.getElementById(mainRunningRow.getAttribute("aria-describedby")!)?.textContent,
    ).toBe("正在处理 #12 · 点击跳过去");
    await user.click(mainRunningRow);
    await waitFor(() =>
      expect(
        document
          .querySelector(".message-list")!
          .shadowRoot!.querySelector(
            `.thinking-card.jump-flash[data-invocation-id="${mainRun.id}"]`,
          ),
      ).toBeTruthy(),
    );
    expect(screen.queryByText(/@rd-mini-bee 在办的第/)).toBeNull();
  });

  it("offers send-and-insert only when the draft mentions an agent that is running", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const helper = {
      ...participant("00000000-0000-4000-8000-000000000002", "helper", "agent"),
      provider: "claude",
    };
    const agyHelper = {
      ...participant("00000000-0000-4000-8000-000000000004", "agy-helper", "agent"),
      provider: "agy",
    };
    const idle = {
      ...participant("00000000-0000-4000-8000-000000000003", "idle", "agent"),
      provider: "claude",
    };
    const now = new Date().toISOString();
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, helper, agyHelper, idle],
        messages: [],
        latestSeq: 0,
        invocations: [
          {
            id: "00000000-0000-4000-8000-0000000000f1",
            roomId: "general",
            messageId: "00000000-0000-4000-8000-0000000000f2",
            agentId: helper.id,
            agentName: "helper",
            requesterName: "Alice",
            requesterType: "human",
            status: "running",
            attempts: 1,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "00000000-0000-4000-8000-0000000000f3",
            roomId: "general",
            messageId: "00000000-0000-4000-8000-0000000000f4",
            agentId: agyHelper.id,
            agentName: "agy-helper",
            requesterName: "Alice",
            requesterType: "human",
            status: "running",
            attempts: 1,
            createdAt: now,
            updatedAt: now,
          },
        ],
      }),
    );
    const composer = screen.getByRole("textbox", { name: "消息" });
    fireEvent.change(composer, { target: { value: "@idle 看一下" } });
    expect(screen.queryByRole("button", { name: "引导" })).toBeNull();
    fireEvent.change(composer, { target: { value: "@helper 顺便把 README 也改了" } });
    fireEvent.click(screen.getByRole("button", { name: "引导" }));
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({
      type: "message.send",
      content: "@helper 顺便把 README 也改了",
      steer: true,
    });
    fireEvent.change(composer, { target: { value: "@agy-helper 顺便补下测试" } });
    fireEvent.click(screen.getByRole("button", { name: "引导" }));
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({
      type: "message.send",
      content: "@agy-helper 顺便补下测试",
      steer: true,
    });
  });

  it("collapses the room list and remembers the choice after a reload", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const { container, unmount } = render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
    const workspace = container.querySelector(".workspace")!;
    expect(workspace.classList.contains("rooms-collapsed")).toBe(false);
    await user.click(screen.getByRole("button", { name: "隐藏房间列表" }));
    expect(workspace.classList.contains("rooms-collapsed")).toBe(true);
    expect(localStorage.getItem("superhive.rooms-collapsed")).toBe("true");
    unmount();

    const again = render(<App />);
    expect(again.container.querySelector(".workspace")!.classList.contains("rooms-collapsed")).toBe(
      true,
    );
    await user.click(screen.getByRole("button", { name: "显示房间列表" }));
    expect(again.container.querySelector(".workspace")!.classList.contains("rooms-collapsed")).toBe(
      false,
    );
  });

  it("分隔线往边上拖过头松手就收起两侧栏：和顶栏按钮一样记下来，再展开还是原来的宽度（rd-mini #1728）", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    localStorage.setItem("superhive.rooms-width", "300");
    localStorage.setItem("superhive.members-width", "400");
    const { container } = render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
    // jsdom 没有 PointerEvent：用 MouseEvent 补一个带 pointerId / pointerType 的
    if (typeof window.PointerEvent === "undefined") {
      class TestPointerEvent extends MouseEvent {
        pointerId: number;
        pointerType: string;
        constructor(type: string, init: PointerEventInit = {}) {
          super(type, init);
          this.pointerId = init.pointerId ?? 0;
          this.pointerType = init.pointerType ?? "mouse";
        }
      }
      vi.stubGlobal("PointerEvent", TestPointerEvent);
    }
    const workspace = container.querySelector<HTMLElement>(".workspace")!;
    /** 按下分隔线，依次划到几个 x，松手 */
    const drag = (name: string, xs: number[]) => {
      const handle = screen.getByRole("separator", { name });
      handle.setPointerCapture = vi.fn();
      const [start, ...moves] = xs;
      fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: start, clientY: 100 });
      for (const clientX of moves) {
        fireEvent.pointerMove(handle, { pointerId: 1, clientX, clientY: 100 });
      }
      fireEvent.pointerUp(handle, { pointerId: 1 });
    };

    // 房间栏：从 300 往左拖到最窄（220），再多拖 80px 松手，收起
    drag("调整房间栏宽度", [600, 520, 440]);
    expect(workspace.classList.contains("rooms-collapsed")).toBe(true);
    expect(localStorage.getItem("superhive.rooms-collapsed")).toBe("true");
    // 记下的宽度还是拖之前的 300
    expect(localStorage.getItem("superhive.rooms-width")).toBe("300");
    await user.click(screen.getByRole("button", { name: "显示房间列表" }));
    expect(workspace.classList.contains("rooms-collapsed")).toBe(false);
    expect(workspace.style.getPropertyValue("--sidebar-width")).toBe("300px");

    // 成员栏在左边缘，往右拖是变窄：从 400 拖到 268，没多拖够 80px 只停在最窄
    drag("调整成员栏宽度", [900, 1032, 1111]);
    expect(workspace.classList.contains("members-collapsed")).toBe(false);
    expect(localStorage.getItem("superhive.members-width")).toBe("268");
    // 再拖一次过头：收起，记下的还是这次拖之前的 268
    drag("调整成员栏宽度", [900, 980]);
    expect(workspace.classList.contains("members-collapsed")).toBe(true);
    expect(localStorage.getItem("superhive.members-collapsed")).toBe("true");
    expect(localStorage.getItem("superhive.members-width")).toBe("268");
  });

  it("reorders pinned rooms by dragging and with Alt+arrow keys, and keeps the order on the server", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    // 旧版存在本机的手动顺序不再沿用，启动时清掉
    localStorage.setItem("superhive.room-order", JSON.stringify(["frontend", "general"]));
    roomPins.ids = ["general", "frontend"];
    const { container, unmount } = render(<App />);
    const names = () =>
      [...container.querySelectorAll(".room-list .room-item-name")].map((node) => node.textContent);
    await waitFor(() => expect(names()).toEqual(["# general", "# frontend"]));
    // jsdom 没有 PointerEvent：用 MouseEvent 补一个带 pointerId / pointerType 的
    if (typeof window.PointerEvent === "undefined") {
      class TestPointerEvent extends MouseEvent {
        pointerId: number;
        pointerType: string;
        constructor(type: string, init: PointerEventInit = {}) {
          super(type, init);
          this.pointerId = init.pointerId ?? 0;
          this.pointerType = init.pointerType ?? "mouse";
        }
      }
      vi.stubGlobal("PointerEvent", TestPointerEvent);
    }
    // jsdom 不排版：给两项各一个 36px 高的位置，拖拽才算得出落点
    const items = [...container.querySelectorAll<HTMLElement>(".room-list .room-item")];
    items.forEach((item, index) => {
      item.getBoundingClientRect = () =>
        ({
          top: index * 36,
          bottom: index * 36 + 36,
          height: 36,
          left: 0,
          right: 200,
          width: 200,
        }) as DOMRect;
    });
    container.querySelector<HTMLElement>(".room-list")!.getBoundingClientRect = () =>
      ({ top: 0, bottom: 400, height: 400, left: 0, right: 200, width: 200 }) as DOMRect;
    // 拖拽时的自动滚动每帧排一次：这里换成真正异步的帧，免得同步回调无限递归
    window.requestAnimationFrame = (callback) =>
      window.setTimeout(() => callback(performance.now()), 16);
    window.cancelAnimationFrame = (id) => window.clearTimeout(id);
    const main = items[0]!.querySelector<HTMLElement>(".room-item-main")!;
    fireEvent.pointerDown(main, {
      button: 0,
      pointerId: 1,
      clientX: 10,
      clientY: 10,
      pointerType: "mouse",
    });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 10, clientY: 30 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 10, clientY: 60 });
    expect(items[0]!.classList.contains("dragging")).toBe(true);
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 10, clientY: 60 });
    // 松手后先滑到新位置，再提交顺序
    await waitFor(() => expect(names()).toEqual(["# frontend", "# general"]));
    await waitFor(() => expect(roomPins.requests).toEqual([["frontend", "general"]]));
    expect(localStorage.getItem("superhive.room-order")).toBeNull();

    // 键盘：Alt + ↑ 把 general 移回第一位
    const general = [...container.querySelectorAll<HTMLElement>(".room-list .room-item-main")][1]!;
    general.focus();
    await user.keyboard("{Alt>}{ArrowUp}{/Alt}");
    expect(names()).toEqual(["# general", "# frontend"]);
    await waitFor(() => expect(roomPins.ids).toEqual(["general", "frontend"]));
    unmount();

    // 重新打开（换设备也一样）：顺序来自服务端
    roomPins.ids = ["frontend", "general"];
    const again = render(<App />);
    await waitFor(() =>
      expect(
        [...again.container.querySelectorAll(".room-list .room-item-name")].map(
          (node) => node.textContent,
        ),
      ).toEqual(["# frontend", "# general"]),
    );
  });

  it("sorts unpinned rooms by their latest message and re-sorts when a new one arrives", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const { container } = render(<App />);
    const names = () =>
      [...container.querySelectorAll(".room-list .room-item-name")].map((node) => node.textContent);
    await waitFor(() => expect(names()).toEqual(["# frontend", "# general"]));
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
    const socket = FakeWebSocket.instances.at(-1)!;
    act(() => socket.open());
    const activity = (latestSeq: number, lastActivityAt: string) =>
      act(() =>
        socket.serverEvent({
          type: "room.activity",
          roomId: "general",
          latestSeq,
          onlineCount: 1,
          lastActivityAt,
        }),
      );
    activity(1, "2026-11-13T04:00:00.000Z");
    expect(names()).toEqual(["# general", "# frontend"]);

    // 鼠标停在列表上时先不动，移开后再排
    const list = container.querySelector<HTMLElement>(".room-list")!;
    fireEvent.pointerEnter(list);
    act(() =>
      socket.serverEvent({
        type: "rooms.changed",
        room: roomSummary("frontend", { latestSeq: 3, lastActivityAt: "2026-11-13T04:05:00.000Z" }),
      }),
    );
    expect(names()).toEqual(["# general", "# frontend"]);
    fireEvent.pointerLeave(list);
    expect(names()).toEqual(["# frontend", "# general"]);
  });

  it("lists every room's scheduled tasks in the left-side panel, with room tabs for pending ones, cancels and follows live updates", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    localStorage.removeItem("superhive.schedules-seen-at");
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const agent = participant("00000000-0000-4000-8000-000000000002", "helper", "agent");
    const now = new Date().toISOString();
    const base = {
      roomId: "general",
      agentId: agent.id,
      agentName: "helper",
      requesterId: self.id,
      requesterName: "Alice",
      originMessageId: "00000000-0000-4000-8000-0000000000c0",
      originSeq: 3,
      timeZone: "Asia/Shanghai",
      createdAt: now,
      updatedAt: now,
    };
    const pending: Schedule = {
      ...base,
      id: "00000000-0000-4000-8000-0000000000c1",
      task: "0 点提醒 Alice 看部署结果",
      runAt: new Date(Date.now() + 90 * 60_000).toISOString(),
      status: "scheduled",
    };
    const fired: Schedule = {
      ...base,
      id: "00000000-0000-4000-8000-0000000000c2",
      task: "推送日报",
      runAt: new Date(Date.now() - 5 * 60_000).toISOString(),
      status: "fired",
      triggerMessageId: "00000000-0000-4000-8000-0000000000d1",
      invocationId: "00000000-0000-4000-8000-0000000000e1",
    };
    // 另一个房间的周期任务（比当前房间的更早执行）和一个已错过的
    const patrol: Schedule = {
      ...base,
      roomId: "frontend",
      id: "00000000-0000-4000-8000-0000000000c3",
      task: "巡检 MR 评论",
      runAt: new Date(Date.now() + 20 * 60_000).toISOString(),
      status: "scheduled",
      everyMinutes: 30,
      until: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
      occurrence: 2,
      seriesId: "00000000-0000-4000-8000-0000000000f1",
    };
    const missed: Schedule = {
      ...base,
      roomId: "frontend",
      id: "00000000-0000-4000-8000-0000000000c4",
      task: "周报汇总",
      runAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      status: "missed",
      detail: "Server 当时没在运行",
    };
    crossRoom.schedules = [pending, fired, patrol, missed];
    crossRoom.scheduleInvocations = [
      {
        id: fired.invocationId!,
        roomId: "general",
        messageId: fired.triggerMessageId!,
        agentId: agent.id,
        agentName: "helper",
        requesterId: self.id,
        requesterName: "Alice",
        requesterType: "human",
        status: "completed",
        attempts: 1,
        createdAt: now,
        updatedAt: now,
      },
    ];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, agent],
        messages: [],
        latestSeq: 0,
      }),
    );

    // 右侧栏不再有「定时」
    expect(screen.queryByRole("tab", { name: /定时/ })).toBeNull();
    // 左侧入口：两个房间共 2 个待执行；没打开过面板，错过的醒目提示；只回 NO_REPLY 的算正常结束
    const entry = await screen.findByRole("button", {
      name: "定时任务，2 个待执行，1 个没有正常完成",
    });
    await user.click(entry);
    const dialog = screen.getByRole("dialog", { name: "定时任务" });
    const tasks = () =>
      [...dialog.querySelectorAll("ul:not([hidden]) > li .schedule-title")].map(
        (task) => task.textContent,
      );
    const tabNames = () =>
      within(dialog)
        .getAllByRole("tab")
        .map((tab) => tab.getAttribute("aria-label"));
    // 顶部一行 tab：全部 + 有待执行任务的房间，当前房间排在前面并默认选中
    expect(tabNames()).toEqual([
      "全部，2 个待执行",
      "# general，1 个待执行",
      "# frontend，1 个待执行",
    ]);
    const generalTab = within(dialog).getByRole("tab", { name: "# general，1 个待执行" });
    expect(generalTab.getAttribute("aria-selected")).toBe("true");
    // 主区只列待执行；已结束的收在底部
    expect(tasks()).toEqual(["0 点提醒 Alice 看部署结果"]);
    const historyToggle = within(dialog).getByRole("button", { name: "已结束 1 条" });
    expect(historyToggle.getAttribute("aria-expanded")).toBe("false");

    // 左右键切 tab：切到「全部」，同组按执行时间，别的房间那个 20 分钟后的排在前面
    generalTab.focus();
    await user.keyboard("{ArrowLeft}");
    const allTab = within(dialog).getByRole("tab", { name: "全部，2 个待执行" });
    expect(allTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(allTab);
    expect(tasks()).toEqual(["巡检 MR 评论", "0 点提醒 Alice 看部署结果"]);
    await user.click(within(dialog).getByRole("button", { name: "已结束 2 条" }));
    expect(tasks()).toEqual(["巡检 MR 评论", "0 点提醒 Alice 看部署结果", "推送日报", "周报汇总"]);
    expect(within(dialog).getAllByRole("button", { name: "打开房间 frontend" })).toHaveLength(2);
    expect(within(dialog).getByText(/^每 30 分钟 · 到/)).toBeTruthy();
    // 点标题展开原文和完整的周期说明，再点收起
    const patrolTitle = within(dialog).getByRole("button", { name: /^巡检 MR 评论$/ });
    await user.click(patrolTitle);
    expect(patrolTitle.getAttribute("aria-expanded")).toBe("true");
    expect(within(dialog).getByText(/每 30 分钟 · 第 2 次 · 到/)).toBeTruthy();
    await user.click(patrolTitle);
    expect(within(dialog).queryByText(/每 30 分钟 · 第 2 次 · 到/)).toBeNull();
    expect(within(dialog).getByText("无新动态")).toBeTruthy();
    expect(within(dialog).getByText("已错过")).toBeTruthy();
    // 打开过就算看过：入口只剩待执行数
    expect(screen.getByRole("button", { name: "定时任务，2 个待执行" })).toBeTruthy();

    // 点房间 tab：已结束的也只列这个房间的
    await user.click(within(dialog).getByRole("tab", { name: "# frontend，1 个待执行" }));
    expect(tasks()).toEqual(["巡检 MR 评论", "周报汇总"]);
    await user.click(allTab);

    // 取消走跨房间的 HTTP 接口，以当前用户名义
    // 取消收不回：先确认；点「保留」什么都不发
    const cancelButton = within(dialog).getByRole("button", {
      name: "取消定时任务：0 点提醒 Alice 看部署结果",
    });
    const requestsBefore = crossRoom.scheduleRequests.length;
    await user.click(cancelButton);
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "保留" }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(crossRoom.scheduleRequests).toHaveLength(requestsBefore);
    await user.click(cancelButton);
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "取消任务" }),
    );
    await waitFor(() =>
      expect(crossRoom.scheduleRequests.at(-1)).toEqual({
        url: expect.stringContaining(`/api/schedules/${pending.id}/cancel`),
        method: "POST",
        body: { by: "Alice" },
      }),
    );
    await waitFor(() => expect(within(dialog).getByText("已取消")).toBeTruthy());
    expect(screen.getByRole("button", { name: "定时任务，1 个待执行" })).toBeTruthy();
    // 取消后 general 没有待执行的了，它的 tab 跟着消失
    expect(tabNames()).toEqual(["全部，1 个待执行", "# frontend，1 个待执行"]);

    // 别的房间推来的更新也合并进面板（服务端跨房间推送）
    act(() =>
      socket.serverEvent({
        type: "schedule.updated",
        schedule: {
          ...patrol,
          status: "failed",
          detail: "执行的 Agent 已被移出房间",
          updatedAt: new Date(Date.now() + 5_000).toISOString(),
        },
      }),
    );
    expect(within(dialog).getByText("没能发出")).toBeTruthy();
    // 一个待执行的都没有：空状态说明，已结束的照样能看
    expect(tabNames()).toEqual(["全部，0 个待执行"]);
    expect(within(dialog).getByText("没有待执行的定时任务")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "已结束 4 条" })).toBeTruthy();
    // 看过之后新出的失败照样醒目提示
    expect(screen.getByRole("button", { name: "定时任务，1 个没有正常完成" })).toBeTruthy();

    // 点房间名跳过去并关掉面板
    await user.click(within(dialog).getAllByRole("button", { name: "打开房间 frontend" })[0]!);
    expect(screen.queryByRole("dialog", { name: "定时任务" })).toBeNull();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    act(() => FakeWebSocket.instances[1]!.open());
    expect(JSON.parse(FakeWebSocket.instances[1]!.sent[0]!)).toMatchObject({
      type: "participant.join",
      roomId: "frontend",
    });
  });

  it("keeps the room spinner while another task in the room failed", async () => {
    localStorage.setItem("superhive.username", "Alice");
    const at = new Date().toISOString();
    const task = (id: string, status: Invocation["status"]) =>
      ({
        id,
        roomId: "frontend",
        messageId: "00000000-0000-4000-8000-000000000201",
        agentId: "00000000-0000-4000-8000-000000000105",
        agentName: "frontend-agent",
        requesterName: "Alice",
        requesterType: "human",
        status,
        attempts: 1,
        createdAt: at,
        updatedAt: at,
      }) as Invocation;
    crossRoom.invocations = [
      task("00000000-0000-4000-8000-000000000311", "running"),
      task("00000000-0000-4000-8000-000000000312", "failed"),
    ];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self: participant("00000000-0000-4000-8000-000000000001", "Alice", "human"),
        participants: [],
        messages: [],
        latestSeq: 0,
      }),
    );
    // 失败的计数和转圈并排：房间里还有 Agent 在干活，不能因为一条失败就看不出来
    expect(await screen.findByRole("img", { name: "# frontend：1 个任务需要处理" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "# frontend：1 个任务进行中" })).toBeTruthy();
    const row = screen.getByText("# frontend").closest(".room-item-row")!;
    expect(row.classList.contains("has-task-pair")).toBe(true);
    const more = row.querySelector<HTMLButtonElement>(".room-item-more")!;
    const user = userEvent.setup();
    await user.click(more);
    const menu = screen.getByRole("menu", { name: "# frontend" });
    expect(within(menu).getByRole("menuitem", { name: /新建子会话/ })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: /管理房间/ })).toBeTruthy();
    expect(more.getAttribute("aria-expanded")).toBe("true");
    await user.click(more);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await user.click(more);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(more));
  });

  it("房间行运行环内嵌跨房间 Agent 图标，并在悬停提示中列出正在运行的 Agent 名单", async () => {
    localStorage.setItem("superhive.username", "Alice");
    const at = new Date().toISOString();
    crossRoom.invocations = [
      {
        id: "00000000-0000-4000-8000-000000000391",
        roomId: "frontend",
        messageId: "00000000-0000-4000-8000-000000000201",
        agentId: "00000000-0000-4000-8000-000000000105",
        agentName: "rd-claude",
        agentProvider: "claude",
        requesterName: "Alice",
        requesterType: "human",
        status: "running",
        attempts: 1,
        createdAt: at,
        updatedAt: at,
        startedAt: "2026-12-28T00:00:01.000Z",
      },
      {
        id: "00000000-0000-4000-8000-000000000392",
        roomId: "frontend",
        messageId: "00000000-0000-4000-8000-000000000202",
        agentId: "00000000-0000-4000-8000-000000000106",
        agentName: "glm",
        agentAvatar: "zhipu",
        agentProvider: "omp",
        requesterName: "Alice",
        requesterType: "human",
        status: "running",
        attempts: 1,
        createdAt: at,
        updatedAt: at,
        startedAt: "2026-12-28T00:00:02.000Z",
      },
    ];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self: participant("00000000-0000-4000-8000-000000000001", "Alice", "human"),
        participants: [],
        messages: [],
        latestSeq: 0,
      }),
    );

    const mark = await screen.findByRole("img", { name: "# frontend：2 个任务进行中" });
    expect(mark.closest(".room-item-row")?.classList.contains("has-task-pair")).toBe(false);
    expect(mark.querySelector(".room-task-spinner.has-icon")).not.toBeNull();
    expect(
      mark.querySelector('.room-task-spinner-icon[data-running-logo="claude"][data-active="true"]'),
    ).not.toBeNull();
    expect(mark.querySelector('.room-task-spinner-icon[data-running-logo="zhipu"]')).not.toBeNull();
    expect(mark.querySelector(".room-task-count")?.textContent).toBe("2");

    expect(await hoverTooltip(mark, { from: mark.closest("button")! })).toBe(
      "2 个任务进行中：rd-claude、glm",
    );
  });

  it("spins only for tasks that have started: queued ones (delivered or not) don't count as running", async () => {
    localStorage.setItem("superhive.username", "Alice");
    const at = new Date().toISOString();
    const task = (id: string, roomId: string, extra: Partial<Invocation> = {}) =>
      ({
        id,
        roomId,
        messageId: "00000000-0000-4000-8000-000000000201",
        agentId: "00000000-0000-4000-8000-000000000105",
        agentName: "frontend-agent",
        requesterName: "Alice",
        requesterType: "human",
        status: "queued",
        attempts: 1,
        createdAt: at,
        updatedAt: at,
        ...extra,
      }) as Invocation;
    crossRoom.invocations = [
      // 停掉的 Agent 名下：没送达、不在线
      task("00000000-0000-4000-8000-000000000321", "frontend"),
      // 在线 Agent 的排队任务、已送达的排队任务：还没开始，和「Agent 任务」弹窗一样算排队，不转圈
      task("00000000-0000-4000-8000-000000000322", "general"),
      task("00000000-0000-4000-8000-000000000323", "frontend", { receivedAt: at }),
      // 开了工的才转圈
      task("00000000-0000-4000-8000-000000000324", "frontend", {
        status: "running",
        receivedAt: at,
        startedAt: at,
      }),
    ];
    crossRoom.onlineInvocationIds = ["00000000-0000-4000-8000-000000000322"];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self: participant("00000000-0000-4000-8000-000000000001", "Alice", "human"),
        participants: [],
        messages: [],
        latestSeq: 0,
      }),
    );
    expect(await screen.findByRole("img", { name: "# frontend：1 个任务进行中" })).toBeTruthy();
    expect(screen.queryByRole("img", { name: /# general：\d+ 个任务进行中/ })).toBeNull();
    // 侧栏「Agent 任务」：绿点只算进行中的 1 个，排队的 3 个写在说明里
    expect(screen.getByRole("button", { name: "Agent 任务，1 个进行中，3 个排队" })).toBeTruthy();
  });

  function guestAttentionRoom(otherRequester = "Alice") {
    // 侧栏「需要你处理」默认不显示，这里看的是分组里的条目
    localStorage.setItem("superhive.attention-group", "true");
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith("/api/meta")
          ? Promise.resolve(
              jsonResponse({
                name: "SuperHive",
                roomId: "general",
                httpUrl: "http://localhost:8787",
                wsUrl: "ws://localhost:8787/ws",
                mcpUrl: "http://localhost:8787/mcp",
              }),
            )
          : originalFetch(input, init),
      ),
    );
    const guest = {
      role: "guest",
      token: "hvs_guest",
      username: "guest",
      roomId: "general",
      expiresAt: null,
      allowAgents: false,
      showTrace: true,
    } as unknown as GuestAccess;
    const self = participant("00000000-0000-4000-8000-000000000001", guest.username, "human");
    const alpha = participant("00000000-0000-4000-8000-000000000101", "agent-alpha", "agent");
    const beta = participant("00000000-0000-4000-8000-000000000102", "agent-beta", "agent");
    const other = participant("00000000-0000-4000-8000-000000000103", "agent-other", "agent");
    const at = new Date().toISOString();
    crossRoom.invocations = [alpha, beta, other].map((agent, index) => ({
      id: `00000000-0000-4000-8000-00000000030${index}`,
      roomId: "general",
      messageId: `00000000-0000-4000-8000-00000000020${index}`,
      agentId: agent.id,
      agentName: agent.username,
      requesterName: agent === other ? otherRequester : guest.username,
      requesterType: "human",
      status: "waiting_human",
      attempts: 1,
      createdAt: at,
      updatedAt: at,
    }));
    const openRoom = async () => {
      const instance = FakeWebSocket.instances.length;
      const view = render(<App guest={guest} />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(instance + 1));
      const socket = FakeWebSocket.instances[instance]!;
      act(() => {
        socket.open();
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self, alpha, beta, other],
          messages: [],
          latestSeq: 0,
        });
      });
      return view;
    };
    return { other, openRoom };
  }

  it("访客查看他人待答任务时，姓名挤掉摘要就用短标签，变宽后恢复全名", async () => {
    const { other, openRoom } = guestAttentionRoom("产品设计组负责人小满");
    const task = crossRoom.invocations.find((item) => item.agentId === other.id)!;
    crossRoom.invocationMessages = [
      {
        id: task.messageId,
        roomId: "general",
        seq: 1,
        senderId: "00000000-0000-4000-8000-000000000104",
        senderName: task.requesterName,
        senderType: "human",
        content: "@agent-other 整理上线说明",
        mentions: ["agent-other"],
        traceId: "00000000-0000-4000-8000-000000000450",
        hopCount: 0,
        createdAt: task.createdAt,
      },
    ];
    await openRoom();
    const row = await screen.findByText("agent-other", { selector: ".member-name" });
    const member = row.closest(".member")!;
    const observers = new Map<Element, () => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private notify: () => void) {}
        observe(target: Element) {
          observers.set(target, this.notify);
        }
        disconnect() {}
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "显示详情" }));
    const work = member.querySelector(".member-work.waiting")!;
    const label = work.firstElementChild!;
    const preview = work.lastElementChild!;
    // jsdom 不排版。中文 268px 栏里，状态后只剩约 2px，切换短标签后能放下整段摘要。
    let room = 2;
    Object.defineProperty(preview, "scrollWidth", { value: 72 });
    vi.spyOn(preview, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 0, label.hasAttribute("data-compact") ? 116 : room, 16),
    );
    const resize = observers.get(work)!;
    expect(resize).toBeTypeOf("function");
    resize();
    expect(label.getAttribute("data-short")).toBe("等待回复");
    expect(label.hasAttribute("data-compact")).toBe(true);
    expect(preview.textContent).toBe("整理上线说明");
    expect(
      document.getElementById(member.getAttribute("aria-describedby")!)?.textContent,
    ).toContain("等 产品设计组负责人小满 回答 #1");
    room = 71.6;
    resize();
    expect(label.hasAttribute("data-compact")).toBe(true);
    room = 72;
    resize();
    expect(label.hasAttribute("data-compact")).toBe(false);
    expect(label.textContent).toBe("等 产品设计组负责人小满 回答");
  });

  it("shows only a guest's own attention items and remembers the Agent filter locally", async () => {
    const user = userEvent.setup();
    const { openRoom } = guestAttentionRoom();
    const openFilter = async () => {
      await user.click(screen.getByRole("button", { name: "设置" }));
      const settings = await screen.findByRole("dialog", { name: /设置/ });
      await user.click(within(settings).getByRole("tab", { name: /^通知/ }));
      await user.click(within(settings).getByRole("combobox", { name: "待处理事项按 Agent 筛选" }));
    };
    const groupName = { name: "需要你处理" };
    const view = await openRoom();
    const group = await screen.findByRole("region", groupName);
    expect(within(group).getByRole("button", { name: /agent-alpha · / })).toBeTruthy();
    expect(within(group).getByRole("button", { name: /agent-beta · / })).toBeTruthy();
    expect(within(group).queryByRole("button", { name: /agent-other · / })).toBeNull();

    await openFilter();
    await user.click(screen.getByRole("option", { name: "agent-beta" }));
    expect(localStorage.getItem("superhive.attention-agent")).toBe("agent-beta");
    expect(within(group).getByRole("button", { name: /agent-beta · / })).toBeTruthy();
    expect(within(group).queryByRole("button", { name: /agent-alpha · / })).toBeNull();

    view.unmount();
    await openRoom();
    const restored = await screen.findByRole("region", groupName);
    expect(within(restored).getByRole("button", { name: /agent-beta · / })).toBeTruthy();
    expect(within(restored).queryByRole("button", { name: /agent-alpha · / })).toBeNull();
    await openFilter();
    await user.click(screen.getByRole("option", { name: "全部 Agent" }));
    expect(localStorage.getItem("superhive.attention-agent")).toBeNull();
    expect(within(restored).getByRole("button", { name: /agent-alpha · / })).toBeTruthy();
    expect(within(restored).queryByRole("button", { name: /agent-other · / })).toBeNull();
  });

  it("房主照旧看全部待处理：成员、访客的任务和子任务失败都列出，房间上的数字和「Agent 任务」弹窗一样；选了 Agent 再按它筛", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.attention-group", "true");
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const at = new Date().toISOString();
    const stopped = (index: number, agentName: string, patch: Partial<Invocation>): Invocation => ({
      id: `00000000-0000-4000-8000-00000000040${index}`,
      roomId: "frontend",
      messageId: `00000000-0000-4000-8000-00000000041${index}`,
      agentId: `00000000-0000-4000-8000-00000000042${index}`,
      agentName,
      requesterName: "Bob",
      requesterType: "human",
      status: "failed",
      attempts: 1,
      createdAt: at,
      updatedAt: at,
      ...patch,
    });
    crossRoom.invocations = [
      // 成员 Bob 的活在等 Bob 回答
      stopped(1, "agent-alpha", { status: "waiting_human" }),
      // 访客 ddd 的活在等房主放行
      stopped(2, "agent-beta", {
        requesterName: "ddd",
        status: "blocked",
        blockReason: "guest_approval",
      }),
      // Bob 那条派下去的子任务失败了
      stopped(3, "agent-gamma", {
        requesterName: "agent-alpha",
        requesterType: "agent",
        parentInvocationId: "00000000-0000-4000-8000-000000000401",
        onBehalfOf: { id: "00000000-0000-4000-8000-000000000450", name: "Bob" },
      }),
    ];
    // 「Agent 任务」每行要有派活的那条消息
    crossRoom.invocationMessages = crossRoom.invocations.map((invocation, index) => ({
      id: invocation.messageId,
      roomId: "frontend",
      seq: index + 1,
      senderId: `00000000-0000-4000-8000-00000000043${index}`,
      senderName: invocation.requesterName,
      senderType: invocation.requesterType,
      content: `@${invocation.agentName} 改一下登录页`,
      mentions: [invocation.agentName],
      traceId: `00000000-0000-4000-8000-00000000044${index}`,
      hopCount: 0,
      createdAt: at,
    }));
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.instances[0]!.open());
    act(() =>
      FakeWebSocket.instances[0]!.serverEvent({
        type: "room.snapshot",
        self: participant("00000000-0000-4000-8000-000000000001", "Alice", "human"),
        participants: [],
        messages: [],
        latestSeq: 0,
      }),
    );

    const group = await screen.findByRole("region", { name: "需要你处理" });
    for (const name of [/agent-alpha · /, /agent-beta · /, /agent-gamma · /]) {
      expect(within(group).getByRole("button", { name })).toBeTruthy();
    }
    // 房间行上的数字 = 「Agent 任务」里「等你回答」+「需要处理」
    expect(screen.getByRole("img", { name: "# frontend：3 个任务需要处理" })).toBeTruthy();
    await user.click(
      screen.getByRole("button", { name: "Agent 任务，1 个等你回答，2 个需要处理" }),
    );
    const tasks = screen.getByRole("dialog", { name: "Agent 任务" });
    const rows = (section: string) =>
      within(within(tasks).getByRole("region", { name: section })).getAllByRole("listitem");
    expect(rows("等你回答").length + rows("需要处理").length).toBe(3);
    await user.keyboard("{Escape}");

    // 设置里选了 agent-alpha：侧栏和房间行只算它的，「Agent 任务」照旧是整个房间的
    await user.click(screen.getByRole("button", { name: "设置" }));
    const settings = await screen.findByRole("dialog", { name: /设置/ });
    await user.click(within(settings).getByRole("tab", { name: /^通知/ }));
    const filter = within(settings).getByRole("group", { name: "待处理事项按 Agent 筛选" });
    await user.click(within(filter).getByRole("combobox", { name: "待处理事项按 Agent 筛选" }));
    await user.click(screen.getByRole("option", { name: "agent-alpha" }));
    expect(within(group).getByRole("button", { name: /agent-alpha · / })).toBeTruthy();
    expect(within(group).queryByRole("button", { name: /agent-beta · / })).toBeNull();
    expect(within(group).queryByRole("button", { name: /agent-gamma · / })).toBeNull();
    expect(screen.getByRole("img", { name: "# frontend：1 个任务需要处理" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Agent 任务，1 个等你回答，2 个需要处理" }),
    ).toBeTruthy();

    // 侧栏看得出筛选开着：标题行「只看 agent-alpha」，说明里写另有几条，点了回到全部 Agent
    await user.keyboard("{Escape}");
    const chip = within(group).getByRole("button", { name: "只看 agent-alpha" });
    expect(document.getElementById(chip.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "另有 2 条不是 agent-alpha 的；点了看全部 Agent",
    );
    await user.click(chip);
    expect(localStorage.getItem("superhive.attention-agent")).toBeNull();
    for (const name of [/agent-alpha · /, /agent-beta · /, /agent-gamma · /]) {
      expect(within(group).getByRole("button", { name })).toBeTruthy();
    }
    expect(within(group).queryByRole("button", { name: /^只看/ })).toBeNull();
    expect(screen.getByRole("img", { name: "# frontend：3 个任务需要处理" })).toBeTruthy();
  });

  it("侧栏「需要你处理」默认不显示：待处理看「Agent 任务」和房间行；选了 Agent 时「房间列表」标题行标出「只看 xx ×」", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const at = new Date().toISOString();
    const mine = (index: number, agentName: string, status: Invocation["status"]): Invocation => ({
      id: `00000000-0000-4000-8000-00000000060${index}`,
      roomId: "frontend",
      messageId: `00000000-0000-4000-8000-00000000061${index}`,
      agentId: `00000000-0000-4000-8000-00000000062${index}`,
      agentName,
      requesterName: "Alice",
      requesterType: "human",
      status,
      attempts: 1,
      createdAt: at,
      updatedAt: at,
    });
    crossRoom.invocations = [
      mine(1, "agent-alpha", "waiting_human"),
      mine(2, "agent-beta", "failed"),
    ];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.instances[0]!.open());
    act(() =>
      FakeWebSocket.instances[0]!.serverEvent({
        type: "room.snapshot",
        self: participant("00000000-0000-4000-8000-000000000001", "Alice", "human"),
        participants: [],
        messages: [],
        latestSeq: 0,
      }),
    );

    // 从没动过开关：侧栏不列分组，房间行和「Agent 任务」上照样有数
    expect(await screen.findByRole("img", { name: "# frontend：2 个任务需要处理" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "需要你处理" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Agent 任务，1 个等你回答，1 个需要处理" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^只看/ })).toBeNull();

    // 设置里开关是关的；选了 agent-alpha
    await user.click(screen.getByRole("button", { name: "设置" }));
    const settings = await screen.findByRole("dialog", { name: /设置/ });
    await user.click(within(settings).getByRole("tab", { name: /^通知/ }));
    const groupSwitch = within(settings).getByRole("switch", { name: /^侧栏显示「需要你处理」/ });
    expect(groupSwitch.getAttribute("aria-checked")).toBe("false");
    await user.click(within(settings).getByRole("combobox", { name: "待处理事项按 Agent 筛选" }));
    await user.click(screen.getByRole("option", { name: "agent-alpha" }));
    await user.keyboard("{Escape}");

    // 房间行的数是筛过的：「只看 agent-alpha ×」挂在「房间列表」标题行，说明里只数别的 Agent 的任务
    expect(screen.getByRole("img", { name: "# frontend：1 个任务需要处理" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "需要你处理" })).toBeNull();
    const chip = screen.getByRole("button", { name: "只看 agent-alpha" });
    expect(chip.closest(".sidebar-section-label")?.textContent).toContain("房间列表");
    expect(document.getElementById(chip.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "另有 1 条不是 agent-alpha 的；点了看全部 Agent",
    );
    await user.click(chip);
    expect(localStorage.getItem("superhive.attention-agent")).toBeNull();
    expect(screen.queryByRole("button", { name: /^只看/ })).toBeNull();
    expect(screen.getByRole("img", { name: "# frontend：2 个任务需要处理" })).toBeTruthy();

    // 打开开关：分组出来，记在这台设备上
    await user.click(screen.getByRole("button", { name: "设置" }));
    const reopened = await screen.findByRole("dialog", { name: /设置/ });
    await user.click(within(reopened).getByRole("tab", { name: /^通知/ }));
    await user.click(within(reopened).getByRole("switch", { name: /^侧栏显示「需要你处理」/ }));
    expect(localStorage.getItem("superhive.attention-group")).toBe("true");
    await user.keyboard("{Escape}");
    const group = await screen.findByRole("region", { name: "需要你处理" });
    expect(within(group).getByRole("button", { name: /agent-alpha · / })).toBeTruthy();
    expect(within(group).getByRole("button", { name: /agent-beta · / })).toBeTruthy();
  });

  it("访客的房间行只算和自己有关的待处理", async () => {
    localStorage.setItem("superhive.attention-group", "true");
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith("/api/meta")
          ? Promise.resolve(
              jsonResponse({
                name: "SuperHive",
                roomId: "general",
                httpUrl: "http://localhost:8787",
                wsUrl: "ws://localhost:8787/ws",
                mcpUrl: "http://localhost:8787/mcp",
              }),
            )
          : originalFetch(input, init),
      ),
    );
    const guest = {
      role: "guest",
      token: "hvs_guest",
      username: "ddd",
      roomId: "general",
      expiresAt: null,
      allowAgents: false,
      showTrace: true,
    } as unknown as GuestAccess;
    const self = participant("00000000-0000-4000-8000-000000000001", guest.username, "human");
    const at = new Date().toISOString();
    const base = {
      roomId: "general",
      requesterType: "human" as const,
      attempts: 1,
      createdAt: at,
      updatedAt: at,
    };
    crossRoom.invocations = [
      // 访客自己的活在等访客回答：算
      {
        ...base,
        id: "00000000-0000-4000-8000-000000000501",
        messageId: "00000000-0000-4000-8000-000000000511",
        agentId: "00000000-0000-4000-8000-000000000521",
        agentName: "agent-alpha",
        requesterName: "ddd",
        status: "waiting_human",
      },
      // 访客自己的活在等房主放行：访客点不了，不算
      {
        ...base,
        id: "00000000-0000-4000-8000-000000000502",
        messageId: "00000000-0000-4000-8000-000000000512",
        agentId: "00000000-0000-4000-8000-000000000522",
        agentName: "agent-beta",
        requesterName: "ddd",
        status: "blocked",
        blockReason: "guest_approval",
      },
      // 成员 Bob 的活在等 Bob 回答：不算
      {
        ...base,
        id: "00000000-0000-4000-8000-000000000503",
        messageId: "00000000-0000-4000-8000-000000000513",
        agentId: "00000000-0000-4000-8000-000000000523",
        agentName: "agent-gamma",
        requesterName: "Bob",
        status: "waiting_human",
      },
    ];
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    render(<App guest={guest} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => {
      FakeWebSocket.instances[0]!.open();
      FakeWebSocket.instances[0]!.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      });
    });
    const group = await screen.findByRole("region", { name: "需要你处理" });
    expect(within(group).getAllByRole("button", { name: /agent-/ })).toHaveLength(1);
    expect(within(group).getByRole("button", { name: /agent-alpha/ })).toBeTruthy();
    expect(screen.getByRole("img", { name: "# general：1 个任务需要处理" })).toBeTruthy();
    // 开在桌面端「别人的服务器」窗口里：报给本机侧栏的数也只算自己的，和这里房间行上的一样（#28）
    const prefix = '[superhive-rooms] {"kind":"rooms"';
    await waitFor(() => {
      const last = debug.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith(prefix))
        .at(-1);
      const report = JSON.parse(last?.slice("[superhive-rooms] ".length) ?? "{}") as {
        rooms?: { id: string; attention: number }[];
      };
      expect(report.rooms?.find((room) => room.id === "general")).toMatchObject({ attention: 1 });
    });
  });

  it("两条等你决定的提醒保持悬浮，收起侧栏或关闭提醒不清空草稿", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.attention-delivery", "page");
    const at = new Date().toISOString();
    crossRoom.invocations = ["frontend", "general"].map((roomId, index) => ({
      id: `00000000-0000-4000-8000-00000000030${index}`,
      roomId,
      messageId: `00000000-0000-4000-8000-00000000020${index}`,
      agentId: "00000000-0000-4000-8000-000000000105",
      agentName: "helper",
      requesterName: "Alice",
      requesterType: "human",
      status: "timed_out",
      detailText: { key: "bridge.crashedMidTurn" },
      attempts: 1,
      createdAt: at,
      updatedAt: at,
    }));
    // jsdom 不计算像素尺寸，加载实际样式，确认提醒脱离文档流。
    const styles = ["update-corner.css", "attention.css"]
      .map((file) => readFileSync(path.join(import.meta.dirname, "styles", file), "utf8"))
      .join("\n");
    render(
      <>
        <style>{styles}</style>
        <App />
      </>,
    );
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self: participant("00000000-0000-4000-8000-000000000001", "Alice", "human"),
        participants: [],
        messages: [],
        latestSeq: 0,
      }),
    );
    const toast = await screen.findByRole("button", { name: /helper.*等你决定.*frontend/ });
    expect(screen.getAllByRole("button", { name: /helper.*等你决定/ })).toHaveLength(2);
    const dock = toast.closest(".corner-dock")!;
    expect(getComputedStyle(dock).position).toBe("fixed");
    fireEvent.change(screen.getByRole("textbox", { name: "消息" }), { target: { value: "草稿" } });
    for (const name of ["隐藏成员与白板", "隐藏房间列表"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(screen.getByRole("button", { name: /helper.*等你决定.*frontend/ })).toBe(toast);
      expect(getComputedStyle(dock).position).toBe("fixed");
      expect(screen.getByDisplayValue("草稿")).toBeTruthy();
    }
    fireEvent.click(screen.getByRole("button", { name: "全部关闭" }));
    expect(screen.queryByRole("button", { name: /helper.*等你决定/ })).toBeNull();
    expect(screen.getByDisplayValue("草稿")).toBeTruthy();
  });

  it("窄屏进展抽屉里收到待答提醒，收起抽屉和调整窗口都保留同一条提醒", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("innerWidth", 320);
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.attention-delivery", "page");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const at = new Date().toISOString();
    act(() => {
      socket.open();
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [],
        messages: [],
        latestSeq: 0,
      });
    });
    const trigger = screen.getByRole("button", { name: "打开成员列表" });
    await user.click(trigger);
    await user.click(screen.getByRole("tab", { name: /进展/ }));
    act(() =>
      socket.serverEvent({
        type: "invocation.updated",
        invocation: {
          id: "00000000-0000-4000-8000-000000000301",
          roomId: "frontend",
          messageId: "00000000-0000-4000-8000-000000000201",
          agentId: "00000000-0000-4000-8000-000000000105",
          agentName: "helper",
          requesterName: self.username,
          requesterType: "human",
          status: "waiting_human",
          attempts: 1,
          createdAt: at,
          updatedAt: at,
        },
      }),
    );
    const toast = await screen.findByText("helper 在等你回答");
    // jsdom 不算媒体查询。检查抽屉避让规则实际匹配的节点。
    expect(toast.closest(".members-panel.mobile-open ~ .corner-dock-anchor")).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    for (const width of [1100, 1101, 320]) {
      vi.stubGlobal("innerWidth", width);
      fireEvent(window, new Event("resize"));
      expect(screen.getByText("helper 在等你回答")).toBe(toast);
      expect(toast.closest(".mobile-open ~ .corner-dock-anchor")).toBeNull();
    }
    await user.click(screen.getByRole("button", { name: "关闭提醒" }));
    await user.click(trigger);
    await user.keyboard("{Escape}");
    expect(screen.queryByText("helper 在等你回答")).toBeNull();
    expect(screen.getByRole("img", { name: "# frontend：1 个任务需要处理" })).toBeTruthy();
  });

  it("reminds me across rooms when my task needs me or finishes, and jumps to it", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.attention-group", "true");
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    FakeNotification.permission = "granted";
    const at = new Date().toISOString();
    const task = (id: string, status: Invocation["status"], extra: Partial<Invocation> = {}) =>
      ({
        id,
        roomId: "frontend",
        messageId: "00000000-0000-4000-8000-000000000201",
        agentId: "00000000-0000-4000-8000-000000000105",
        agentName: "frontend-agent",
        requesterName: "Alice",
        requesterType: "human",
        status,
        attempts: 1,
        createdAt: at,
        updatedAt: at,
        ...extra,
      }) as Invocation;
    const first = "00000000-0000-4000-8000-000000000301";
    const second = "00000000-0000-4000-8000-000000000302";
    crossRoom.invocations = [task(first, "running"), task(second, "running")];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self: participant("00000000-0000-4000-8000-000000000001", "Alice", "human"),
        participants: [],
        messages: [],
        latestSeq: 0,
      }),
    );
    expect(await screen.findByRole("img", { name: "# frontend：2 个任务进行中" })).toBeTruthy();
    // 标签页图标：你派的任务在跑，蓝点；标题不带数字
    await waitFor(() =>
      expect(document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.dataset.badge).toBe(
        "running",
      ),
    );
    expect(document.title.startsWith("(")).toBe(false);

    // 页面不在前台：两条任务各弹一条系统通知，不会互相顶掉
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    act(() => {
      socket.serverEvent({ type: "invocation.updated", invocation: task(first, "waiting_human") });
      socket.serverEvent({
        type: "invocation.updated",
        invocation: task(second, "failed", { detail: "测试没过" }),
      });
    });
    expect(FakeNotification.instances.map((item) => item.title)).toEqual([
      "frontend-agent 在等你回答",
      "frontend-agent 的任务失败了",
    ]);
    expect(FakeNotification.instances[1]!.options?.body).toBe("# frontend · 测试没过");
    expect(new Set(FakeNotification.instances.map((item) => item.options?.tag)).size).toBe(2);
    // 同一状态的重复推送不再提醒
    act(() =>
      socket.serverEvent({
        type: "invocation.updated",
        invocation: task(second, "failed", { detail: "测试没过" }),
      }),
    );
    expect(FakeNotification.instances).toHaveLength(2);
    // 侧栏列出需要处理的，最急的在前
    const group = screen.getByRole("region", { name: "需要你处理" });
    expect(
      within(group)
        .getAllByRole("button")
        .map((item) => item.textContent),
    ).toEqual(["等你回答frontend-agent · # frontend", "失败frontend-agent · # frontend"]);
    // 需要你处理的优先：红点，标题数出 2 条
    expect(document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.dataset.badge).toBe(
      "attention",
    );
    expect(document.title.startsWith("(2) ")).toBe(true);

    // 回到前台、但看的是别的房间：做完了在页面内提示，房间行只标要处理的
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      socket.serverEvent({ type: "invocation.updated", invocation: task(first, "completed") });
    });
    expect(FakeNotification.instances).toHaveLength(2);
    const toasts = screen.getByRole("region", { name: "任务提醒" });
    expect(within(toasts).getByText("frontend-agent 做完了")).toBeTruthy();
    const pending = screen.getByRole("img", { name: "# frontend：1 个任务需要处理" });
    const row = pending.closest(".room-item-row")!;
    act(() =>
      socket.serverEvent({
        type: "invocation.updated",
        invocation: task(second, "failed", {
          detail: "测试没过",
          resolution: { kind: "dismissed", at },
        }),
      }),
    );
    expect(within(group).getByText("完成未看")).toBeTruthy();
    expect(row.querySelector(".room-item-status")).toBeNull();
    // 没有要处理、也没有在跑的了：只剩做完未看，绿点，标题去掉数字（图标在 effect 里改，和上面一样要等）
    await waitFor(() =>
      expect(document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.dataset.badge).toBe(
        "unseen",
      ),
    );
    expect(document.title.startsWith("(")).toBe(false);

    // 点整条提示就跳过去，「需要你处理」里也收起这一条
    expect(within(toasts).queryByRole("button", { name: "查看" })).toBeNull();
    await user.click(within(toasts).getByRole("button", { name: /frontend-agent 做完了/ }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    expect(screen.queryByText("完成未看")).toBeNull();
    expect(within(toasts).queryByText("frontend-agent 做完了")).toBeNull();
  });

  it("完成提示按条收：本机读位置回传、切到那个房间都不收；点开只收那一条，别的设备看过哪条收哪条（rd #12422）", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const at = new Date().toISOString();
    const task = (id: string, agentName: string, status: Invocation["status"]) =>
      ({
        id,
        roomId: "frontend",
        messageId: "00000000-0000-4000-8000-000000000201",
        agentId: "00000000-0000-4000-8000-000000000105",
        agentName,
        requesterName: "Alice",
        requesterType: "human",
        status,
        attempts: 1,
        createdAt: at,
        updatedAt: at,
      }) as Invocation;
    const ids = {
      a: "00000000-0000-4000-8000-000000000301",
      b: "00000000-0000-4000-8000-000000000302",
      c: "00000000-0000-4000-8000-000000000303",
    };
    crossRoom.invocations = [
      task(ids.a, "agent-a", "running"),
      task(ids.b, "agent-b", "running"),
      task(ids.c, "agent-c", "running"),
    ];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self: participant("00000000-0000-4000-8000-000000000001", "Alice", "human"),
        participants: [],
        messages: [],
        latestSeq: 0,
      }),
    );
    expect(await screen.findByRole("img", { name: "# frontend：3 个任务进行中" })).toBeTruthy();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => {
      for (const [id, name] of [
        [ids.a, "agent-a"],
        [ids.b, "agent-b"],
        [ids.c, "agent-c"],
      ] as const)
        socket.serverEvent({ type: "invocation.updated", invocation: task(id, name, "completed") });
    });
    const toasts = screen.getByRole("region", { name: "任务提醒" });
    const shown = () =>
      ["agent-a", "agent-b", "agent-c"].filter((name) =>
        within(toasts).queryByText(`${name} 做完了`),
      );
    expect(shown()).toEqual(["agent-a", "agent-b", "agent-c"]);
    expect(screen.queryByRole("img", { name: /个任务做完了，还没看/ })).toBeNull();

    // 读位置推来（不管是这台自己写上去又回传的，还是别的设备只是打开过那个房间）：不收
    act(() => socket.serverEvent({ type: "read-state.changed", rooms: { frontend: 50 } }));
    expect(shown()).toEqual(["agent-a", "agent-b", "agent-c"]);

    // 别的设备上看过 agent-b 那条，只收它
    act(() =>
      socket.serverEvent({
        type: "read-state.changed",
        rooms: {},
        seenInvocations: [`${ids.b}:unseen:1`],
      }),
    );
    expect(shown()).toEqual(["agent-a", "agent-c"]);

    // 点 agent-a 那条跳过去：只收它，同一个房间的 agent-c 还在；看过的写进已读状态
    await user.click(within(toasts).getByRole("button", { name: /agent-a 做完了/ }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const roomSocket = FakeWebSocket.instances[1]!;
    act(() => roomSocket.open());
    act(() =>
      roomSocket.serverEvent({
        type: "room.snapshot",
        self: participant("00000000-0000-4000-8000-000000000001", "Alice", "human"),
        participants: [],
        messages: [],
        latestSeq: 0,
      }),
    );
    expect(shown()).toEqual(["agent-c"]);
    await waitFor(() =>
      expect(crossRoom.readStateWrites).toContainEqual({ seenInvocations: [`${ids.a}:unseen:1`] }),
    );
    // 到了那个房间、读位置回传：agent-c 照旧留着，等人在对话流里真看到它的结果
    act(() =>
      roomSocket.serverEvent({
        type: "read-state.changed",
        rooms: { frontend: 60 },
        seenInvocations: [`${ids.a}:unseen:1`],
      }),
    );
    expect(shown()).toEqual(["agent-c"]);
  });

  it("房间行隐藏完成计数，仍能从「跳转」定位未看结果、右键标为已看并同步到别的设备", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    const ids = {
      a: "00000000-0000-4000-8000-000000000301",
      b: "00000000-0000-4000-8000-000000000302",
      c: "00000000-0000-4000-8000-000000000303",
    };
    const reply = (key: keyof typeof ids) => ids[key].replace(/03(0\d)$/, "05$1");
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const trigger = "00000000-0000-4000-8000-000000000201";
    const task = (
      key: keyof typeof ids,
      status: Invocation["status"],
      finishedAgoMs = 600_000,
    ): Invocation =>
      ({
        id: ids[key],
        roomId: "frontend",
        messageId: trigger,
        agentId: "00000000-0000-4000-8000-000000000105",
        agentName: `agent-${key}`,
        requesterName: "Alice",
        requesterType: "human",
        status,
        attempts: 1,
        createdAt: iso(now - 600_000),
        updatedAt: iso(now - finishedAgoMs),
        ...(status === "completed"
          ? { finishedAt: iso(now - finishedAgoMs), replyMessageId: reply(key) }
          : {}),
      }) as Invocation;
    crossRoom.invocations = [task("a", "running"), task("b", "running"), task("c", "running")];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [],
        messages: [],
        latestSeq: 0,
      }),
    );
    expect(await screen.findByRole("img", { name: "# frontend：3 个任务进行中" })).toBeTruthy();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    // b 最早做完，a 其次
    act(() => {
      socket.serverEvent({
        type: "invocation.updated",
        invocation: task("b", "completed", 60_000),
      });
      socket.serverEvent({
        type: "invocation.updated",
        invocation: task("a", "completed", 30_000),
      });
    });
    const running = await screen.findByRole("img", { name: "# frontend：1 个任务进行中" });
    const row = running.closest(".room-item-row")!;
    expect(row.querySelectorAll(".room-task")).toHaveLength(1);
    expect(row.classList.contains("has-task-pair")).toBe(false);

    // 只有存在未看结果的房间才有「标为已看」
    const roomsPanel = screen.getByLabelText("房间列表");
    fireEvent.contextMenu(within(roomsPanel).getByText("# general"), { clientX: 40, clientY: 80 });
    expect(
      within(screen.getByRole("menu", { name: "# general" })).queryByRole("menuitem", {
        name: /标为已看/,
      }),
    ).toBeNull();
    await user.keyboard("{Escape}");

    // 别的设备上 45 秒前标为已看：b 在那之前做完，这台也收起；a 在那之后，照旧挂着
    act(() =>
      socket.serverEvent({
        type: "read-state.changed",
        rooms: {},
        unseenClearedAt: { frontend: iso(now - 45_000) },
      }),
    );
    expect(screen.queryByText("agent-b 做完了")).toBeNull();
    expect(screen.getByText("agent-a 做完了")).toBeTruthy();
    crossRoom.invocations = [];
    act(() =>
      socket.serverEvent({
        type: "invocation.updated",
        invocation: task("c", "completed", 10_000),
      }),
    );
    expect(row.querySelector(".room-item-status")).toBeNull();
    expect(crossRoom.readStateWrites).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "跳转到房间、Agent 或任务" }));
    const goto = within(await screen.findByRole("dialog", { name: "跳转到" }));
    await user.type(goto.getByRole("combobox"), "完成未看");
    expect(goto.getAllByRole("option")).toHaveLength(2);
    await user.click(goto.getByRole("option", { name: /@agent-a · 完成未看/ }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const roomSocket = FakeWebSocket.instances[1]!;
    act(() => roomSocket.open());
    const message = (id: string, seq: number, content: string): ChatMessage =>
      ({
        id,
        roomId: "frontend",
        seq,
        senderId: self.id,
        senderName: "Alice",
        senderType: "human",
        content,
        mentions: [],
        traceId: "00000000-0000-4000-8000-0000000000f1",
        hopCount: 0,
        createdAt: iso(now - 600_000),
      }) as ChatMessage;
    act(() =>
      roomSocket.serverEvent({
        type: "room.snapshot",
        self: { ...self, roomId: "frontend" },
        participants: [],
        messages: [
          message(trigger, 1, "@agent-a @agent-c 看一下"),
          message(reply("a"), 2, "a 的结果"),
          message(reply("c"), 3, "c 的结果"),
        ],
        latestSeq: 3,
      }),
    );
    const highlighted = (id: string) =>
      document
        .querySelector(".message-list")
        ?.shadowRoot?.querySelector(`[data-message-id="${id}"]`)
        ?.classList.contains("highlighted");
    await waitFor(() => expect(highlighted(reply("a"))).toBe(true));
    expect(screen.queryByText("agent-a 做完了")).toBeNull();
    expect(screen.getByText("agent-c 做完了")).toBeTruthy();
    await waitFor(() =>
      expect(crossRoom.readStateWrites).toContainEqual(
        expect.objectContaining({ seenInvocations: [`${ids.a}:unseen:1`] }),
      ),
    );

    // 只剩 c，右键「标为已看」把它和房间的时间一起写回
    fireEvent.contextMenu(within(roomsPanel).getByText("# frontend"), {
      clientX: 40,
      clientY: 80,
    });
    fireEvent.click(
      within(screen.getByRole("menu", { name: "# frontend" })).getByRole("menuitem", {
        name: /^标为已看\s*1 个做完的任务$/,
      }),
    );
    expect(screen.queryByText("agent-c 做完了")).toBeNull();
    await waitFor(() =>
      expect(
        crossRoom.readStateWrites.find(
          (write) => (write as { unseenClearedAt?: unknown }).unseenClearedAt,
        ),
      ).toBeTruthy(),
    );
    const write = crossRoom.readStateWrites.find(
      (item) => (item as { unseenClearedAt?: unknown }).unseenClearedAt,
    ) as { seenInvocations: string[]; unseenClearedAt: Record<string, string> };
    expect(write.seenInvocations).toEqual([`${ids.c}:unseen:1`]);
    expect(Object.keys(write.unseenClearedAt)).toEqual(["frontend"]);
    expect(write.unseenClearedAt.frontend! >= iso(now - 10_000)).toBe(true);
  });

  it("刷新后折叠组不显示完成计数，仍能整组标为已看且不清消息未读", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    localStorage.setItem("superhive.room-groups-collapsed", '["feishu"]');
    const at = new Date().toISOString();
    const done = (roomId: string, index: number) => ({
      id: `00000000-0000-4000-8000-000000000${300 + index}`,
      roomId,
      messageId: "00000000-0000-4000-8000-000000000201",
      agentId: "00000000-0000-4000-8000-000000000105",
      agentName: "helper",
      requesterName: "Alice",
      requesterType: "human",
      status: "completed",
      attempts: 1,
      createdAt: at,
      updatedAt: at,
      finishedAt: at,
    });
    const build = Array.from({ length: 14 }, (_, index) => done("build", index));
    const grouped = [...build, done("frontend", 14)];
    localStorage.setItem(
      "superhive.attention-unseen.alice",
      JSON.stringify([...grouped, done("general", 15)]),
    );
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (/\/api\/rooms(\?|$)/.test(String(input)) && !init?.method)
        return jsonResponse({
          rooms: [
            roomSummary("general"),
            roomSummary("build", { imGroups: 1 }),
            roomSummary("frontend", { imGroups: 1, latestSeq: 3 }),
          ],
        });
      return original(input, init);
    });
    render(<App />);
    const toggle = await screen.findByRole("button", { name: /^飞书，2 个房间/ });
    expect(toggle.getAttribute("aria-label")).toBe("飞书，2 个房间，1 个房间有未读消息");
    expect(toggle.querySelector(".room-task")).toBeNull();
    fireEvent.click(toggle);
    const row = screen.getByText("# build").closest(".room-item-row")!;
    expect(row.querySelector(".room-item-status")).toBeNull();
    expect(screen.getByLabelText("# frontend 有未读消息")).toBeTruthy();
    fireEvent.click(toggle);

    fireEvent.contextMenu(toggle);
    fireEvent.click(screen.getByRole("menuitem", { name: /^全部标为已看\s*15 个做完的任务$/ }));
    await waitFor(() =>
      expect(crossRoom.readStateWrites).toContainEqual({
        seenInvocations: grouped.map((task) => `${task.id}:unseen:1`),
        unseenClearedAt: { build: expect.any(String), frontend: expect.any(String) },
      }),
    );
    expect(screen.getByRole("button", { name: "飞书，2 个房间，1 个房间有未读消息" })).toBe(toggle);
    fireEvent.contextMenu(toggle);
    expect(screen.queryByRole("menuitem", { name: /全部标为已看/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "全部标为已读" })).toBeTruthy();
    fireEvent.contextMenu(screen.getByText("# general"));
    expect(screen.getByRole("menuitem", { name: /^标为已看\s*1 个做完的任务$/ })).toBeTruthy();
  });

  it("walks a first-time owner through connecting an agent, notifications and IM", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText("你的用户名"), "Alice");
    await user.click(screen.getByRole("button", { name: /进入聊天室/ }));
    const guide = await screen.findByRole("dialog", { name: "3 步开始用 SuperHive" });
    expect(within(guide).getByText("接入一个 Agent")).toBeTruthy();
    expect(within(guide).getByText("连上飞书或微信")).toBeTruthy();
    // 进入时已顺带授权了通知，这一步自动算完成
    await waitFor(() => expect(within(guide).getByText("第一次使用 · 已完成 1/3")).toBeTruthy());

    // 去接 Agent：引导先收起，弹窗关掉后可以接着看
    await user.click(within(guide).getByRole("button", { name: "接入 Agent" }));
    expect(screen.queryByRole("dialog", { name: "3 步开始用 SuperHive" })).toBeNull();
    await user.keyboard("{Escape}");
    await user.click(await screen.findByRole("button", { name: "继续上手引导（1/3）" }));
    await user.click(
      within(screen.getByRole("dialog", { name: "3 步开始用 SuperHive" })).getByRole("button", {
        name: "跳过，以后再说",
      }),
    );
    expect(screen.queryByRole("dialog", { name: "3 步开始用 SuperHive" })).toBeNull();
    expect(screen.queryByRole("button", { name: /继续上手引导/ })).toBeNull();
    expect(localStorage.getItem("superhive.onboarding")).toBe("done");
  });

  it("does not show the first-time guide to people who already used this browser", async () => {
    localStorage.setItem("superhive.username", "Alice");
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    expect(screen.queryByRole("dialog", { name: "3 步开始用 SuperHive" })).toBeNull();
    expect(localStorage.getItem("superhive.onboarding")).toBeNull();
  });

  it("does not show the first-time guide again on a Hive that already finished it on another device", async () => {
    // 这台浏览器第一次打开（没有昵称），但 Hive 上早做完了引导：换设备、换浏览器、清站点数据都不该再弹
    onboardingApi.state = "done";
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText("你的用户名"), "Alice");
    await user.click(screen.getByRole("button", { name: /进入聊天室/ }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    // 本机也记一笔：下次首屏不用等接口就知道不弹
    await waitFor(() => expect(localStorage.getItem("superhive.onboarding")).toBe("done"));
    expect(screen.queryByRole("dialog", { name: "3 步开始用 SuperHive" })).toBeNull();
    expect(screen.queryByRole("button", { name: /继续上手引导/ })).toBeNull();
    // 没有再让服务端记一次（本来就已经是 done）
    expect(onboardingApi.requests).toEqual([]);
  });

  it("never mounts the guide on a Hive that finished it, even when /api/meta is slower than the person", async () => {
    // 远程网络差时 meta 可能比人慢（fetch 最长等 8 秒）：名字先填完、进了聊天室，meta 才回来说 done。
    // 引导一次都不该挂上：挂上再收起，人看到的就是闪一下
    onboardingApi.state = "done";
    const defaultFetch = globalThis.fetch;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/api/meta")) await gate;
        return defaultFetch(input, init);
      }),
    );
    let mounted = false;
    // 看「加进过 DOM」而不是回调时还在不在：挂上又马上收起时，回调跑到那一刻可能已经卸了
    const observer = new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (
            node instanceof Element &&
            (node.matches(".onboarding-guide") || node.querySelector(".onboarding-guide"))
          )
            mounted = true;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      const user = userEvent.setup();
      render(<App />);
      await user.type(screen.getByLabelText("你的用户名"), "Alice");
      await user.click(screen.getByRole("button", { name: /进入聊天室/ }));
      release();
      await waitFor(() => expect(localStorage.getItem("superhive.onboarding")).toBe("done"));
      await act(async () => {});
      expect(mounted).toBe(false);
      expect(screen.queryByRole("dialog", { name: "3 步开始用 SuperHive" })).toBeNull();
    } finally {
      observer.disconnect();
    }
  });

  it("tells the Hive when the guide is closed, so other devices and browsers skip it too", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText("你的用户名"), "Alice");
    await user.click(screen.getByRole("button", { name: /进入聊天室/ }));
    await user.click(await screen.findByRole("button", { name: "跳过，以后再说" }));
    expect(localStorage.getItem("superhive.onboarding")).toBe("done");
    await waitFor(() => expect(onboardingApi.requests).toHaveLength(1));
    expect(onboardingApi.requests[0]).toEqual({
      method: "PUT",
      authorization: "Bearer test-token",
      body: { state: "done" },
    });
  });

  it("still closes the guide when the Hive cannot record it", async () => {
    onboardingApi.failNext = true;
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText("你的用户名"), "Alice");
    await user.click(screen.getByRole("button", { name: /进入聊天室/ }));
    await user.click(await screen.findByRole("button", { name: "跳过，以后再说" }));
    expect(screen.queryByRole("dialog", { name: "3 步开始用 SuperHive" })).toBeNull();
    expect(localStorage.getItem("superhive.onboarding")).toBe("done");
    await waitFor(() => expect(onboardingApi.requests).toHaveLength(1));
  });

  it("on the Hive's own computer the guide has a fourth step: set an owner password", async () => {
    localApi.enabled = true;
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText("你的用户名"), "Alice");
    await user.click(screen.getByRole("button", { name: /进入聊天室/ }));
    const guide = await screen.findByRole("dialog", { name: "4 步开始用 SuperHive" });
    expect(within(guide).getByText("设个房主密码")).toBeTruthy();
    // 进入时已顺带授权了通知，密码还没设
    await waitFor(() => expect(within(guide).getByText("第一次使用 · 已完成 1/4")).toBeTruthy());

    // 去设置：引导先收起，设置直接开在设备页的房主密码那一行
    await user.click(within(guide).getByRole("button", { name: "去设置" }));
    expect(screen.queryByRole("dialog", { name: "4 步开始用 SuperHive" })).toBeNull();
    expect(await screen.findByRole("button", { name: "设置密码" })).toBeTruthy();

    // 设好后回到引导：这一步打勾
    localApi.ownerPassword = { set: true };
    await user.keyboard("{Escape}");
    await user.click(await screen.findByRole("button", { name: /继续上手引导/ }));
    const resumed = screen.getByRole("dialog", { name: "4 步开始用 SuperHive" });
    await waitFor(() => expect(within(resumed).getByText("第一次使用 · 已完成 2/4")).toBeTruthy());
  });

  it("elsewhere the guide stays three steps: there is no owner password to set", async () => {
    // 默认不在 Hive 所在电脑上（/api/local/* 关着），改不了密码，就不列这一步
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText("你的用户名"), "Alice");
    await user.click(screen.getByRole("button", { name: /进入聊天室/ }));
    const guide = await screen.findByRole("dialog", { name: "3 步开始用 SuperHive" });
    expect(within(guide).queryByText("设个房主密码")).toBeNull();
  });

  it("opens search, mentions and agent tasks from the sidebar and jumps across rooms", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const mention: ChatMessage = {
      id: "00000000-0000-4000-8000-000000000101",
      roomId: "frontend",
      seq: 5,
      senderId: "00000000-0000-4000-8000-000000000102",
      senderName: "Bob",
      senderType: "human",
      content: "@Alice 登录页的设计稿好了",
      mentions: ["Alice"],
      traceId: "00000000-0000-4000-8000-000000000103",
      hopCount: 0,
      createdAt: new Date().toISOString(),
    };
    crossRoom.mentions = [mention];
    crossRoom.searchable = [mention];
    crossRoom.invocationMessages = [mention];
    crossRoom.invocations = [
      {
        id: "00000000-0000-4000-8000-000000000104",
        roomId: "frontend",
        messageId: mention.id,
        agentId: "00000000-0000-4000-8000-000000000105",
        agentName: "frontend-agent",
        requesterName: "Bob",
        requesterType: "human",
        status: "failed",
        detail: "连续失败 3 次",
        attempts: 1,
        createdAt: mention.createdAt,
        updatedAt: mention.createdAt,
      },
    ];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self: participant("00000000-0000-4000-8000-000000000001", "Alice", "human"),
        participants: [],
        messages: [],
        latestSeq: 0,
      }),
    );

    const mentionsEntry = await screen.findByRole("button", { name: "提及我，1 条未读" });
    expect(await screen.findByRole("button", { name: "Agent 任务，1 个需要处理" })).toBeTruthy();
    // 房间列表里该房间右侧显示需要处理的任务数
    expect(screen.getByRole("img", { name: "# frontend：1 个任务需要处理" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Agent 任务，1 个需要处理" }));
    const tasks = screen.getByRole("dialog", { name: "Agent 任务" });
    const failed = within(within(tasks).getByRole("region", { name: "需要处理" })).getByRole(
      "listitem",
    );
    // 一行：标题去掉开头的 @，下面淡字写谁、什么状态；失败原因悬停或展开看
    expect(within(failed).getByText("frontend-agent")).toBeTruthy();
    expect(within(failed).getByText("失败")).toBeTruthy();
    const note = { selector: ".task-note" };
    expect(within(failed).queryByText("连续失败 3 次", note)).toBeNull();
    await user.click(within(failed).getByRole("button", { name: "登录页的设计稿好了" }));
    expect(within(failed).getByText("连续失败 3 次", note)).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Agent 任务" })).toBeNull();

    // ⌘K 打开搜索，输入后按 Enter 跳到原文所在房间
    await user.keyboard("{Meta>}k{/Meta}");
    const searchBox = await screen.findByRole("searchbox", { name: "搜索消息" });
    await user.type(searchBox, "设计稿");
    const searchDialog = screen.getByRole("dialog", { name: "搜索消息" });
    await waitFor(() =>
      expect(within(searchDialog).getByRole("option", { name: /Bob/ })).toBeTruthy(),
    );
    await user.keyboard("{Escape}");

    await user.click(mentionsEntry);
    const mentionsDialog = screen.getByRole("dialog", { name: "提及我" });
    // 默认只列未读，读过的提及会离开列表
    expect(
      within(mentionsDialog).getByRole("button", { name: "未读 1" }).getAttribute("aria-pressed"),
    ).toBe("true");
    await user.click(within(mentionsDialog).getByRole("option", { name: /登录页的设计稿/ }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    act(() => FakeWebSocket.instances[1]!.open());
    expect(JSON.parse(FakeWebSocket.instances[1]!.sent[0]!)).toMatchObject({
      type: "participant.join",
      roomId: "frontend",
    });
    expect(window.location.hash).toBe("#frontend");
  });

  it("opens Go To with ⌘P, jumps to the next task needing attention with ⌘J, and lists shortcuts", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const question: ChatMessage = {
      id: "00000000-0000-4000-8000-000000000201",
      roomId: "frontend",
      seq: 7,
      senderId: "00000000-0000-4000-8000-000000000202",
      senderName: "Bob",
      senderType: "human",
      content: "@frontend-agent 改一下登录页",
      mentions: ["frontend-agent"],
      traceId: "00000000-0000-4000-8000-000000000203",
      hopCount: 0,
      createdAt: new Date().toISOString(),
    };
    crossRoom.invocationMessages = [question];
    crossRoom.invocations = [
      {
        id: "00000000-0000-4000-8000-000000000204",
        roomId: "frontend",
        messageId: question.id,
        agentId: "00000000-0000-4000-8000-000000000205",
        agentName: "frontend-agent",
        requesterName: "Bob",
        requesterType: "human",
        status: "waiting_human",
        detail: "用哪套配色？",
        attempts: 1,
        createdAt: question.createdAt,
        updatedAt: question.createdAt,
      },
    ];
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.instances[0]!.open());
    act(() =>
      FakeWebSocket.instances[0]!.serverEvent({
        type: "room.snapshot",
        self: participant("00000000-0000-4000-8000-000000000001", "Alice", "human"),
        participants: [],
        messages: [],
        latestSeq: 0,
      }),
    );
    await screen.findByRole("button", { name: "Agent 任务，1 个等你回答" });

    // 输入框里打 ? 只是输入文字，不会弹出快捷键帮助；⌘/ 任何时候都能打开
    const composer = screen.getByRole("textbox", { name: "消息" });
    await user.click(composer);
    await user.keyboard("?");
    expect(screen.queryByRole("dialog", { name: "快捷键" })).toBeNull();
    await user.keyboard("{Meta>}/{/Meta}");
    const help = await screen.findByRole("dialog", { name: "快捷键" });
    expect(within(help).getByText("跳到下一个要你处理的任务")).toBeTruthy();
    await user.type(within(help).getByRole("searchbox", { name: "筛选快捷键" }), "房间");
    expect(within(help).queryByText("换行")).toBeNull();
    expect(within(help).getByText("把选中的置顶房间上移一格")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "快捷键" })).toBeNull();

    // 用户菜单里也能打开；菜单项随菜单收起了，关上后焦点回到头像那一栏
    const userMenu = screen.getByRole("button", { name: "用户菜单" });
    await user.click(userMenu);
    await user.click(screen.getByRole("menuitem", { name: "快捷键" }));
    expect(screen.queryByRole("menu", { name: "用户菜单" })).toBeNull();
    expect(await screen.findByRole("dialog", { name: "快捷键" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "快捷键" })).toBeNull();
    expect(document.activeElement).toBe(userMenu);
    // 再按一次 ⌘/ 关上也一样
    await user.click(userMenu);
    await user.click(screen.getByRole("menuitem", { name: "快捷键" }));
    await screen.findByRole("dialog", { name: "快捷键" });
    await user.keyboard("{Meta>}/{/Meta}");
    expect(screen.queryByRole("dialog", { name: "快捷键" })).toBeNull();
    expect(document.activeElement).toBe(userMenu);

    // ⌘P 打开跳转器：要处理的任务排最前，可按名字筛
    await user.keyboard("{Meta>}p{/Meta}");
    const goto = await screen.findByRole("dialog", { name: "跳转到" });
    const options = within(goto).getAllByRole("option");
    expect(options[0]!.textContent).toContain("@frontend-agent · 等你回答");
    await user.click(within(goto).getByRole("button", { name: /^要处理/ }));
    for (const option of within(goto).getAllByRole("option")) {
      expect(option.textContent).toContain("要处理");
    }
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "跳转到" })).toBeNull();

    // ⌘J 直接跳到那条任务所在的房间
    await user.keyboard("{Meta>}j{/Meta}");
    expect(await screen.findByText("要处理的第 1/1 条 · @frontend-agent · 等你回答")).toBeTruthy();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    act(() => FakeWebSocket.instances[1]!.open());
    expect(JSON.parse(FakeWebSocket.instances[1]!.sent[0]!)).toMatchObject({
      type: "participant.join",
      roomId: "frontend",
    });
  });
  it("工作区入口：显示未提交改动数，打开只读面板；房间设置里不再有访客查看的开关（改成按每次邀请设）", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const original = globalThis.fetch;
    const general = () => roomSummary("general", { workspace: "/Users/alice/hive" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/rooms/general/workspace/status"))
          return jsonResponse({ git: true, branch: "main", changes: [] });
        if (url.includes("/api/rooms/general/workspace"))
          return jsonResponse({
            configured: true,
            name: "hive",
            git: true,
            changeCount: 3,
            canReveal: true,
            sources: [{ id: "workspace", kind: "workspace", label: "hive", branch: "main" }],
          });
        if (/\/api\/rooms(\?|$)/.test(url) && !init?.method)
          return jsonResponse({ rooms: [general(), roomSummary("frontend")] });
        return original(input, init);
      }),
    );
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );
    // 进房间后稍等再查改动数（避免和首屏请求挤在一起），全量并行跑测试时可能更慢
    const entry = await screen.findByRole(
      "button",
      { name: "工作区文件与改动（3 个文件有未提交改动）" },
      { timeout: 5000 },
    );
    expect(entry.textContent).toContain("3");
    await user.click(entry);
    const panel = await screen.findByRole("dialog", { name: "工作区" });
    expect(await within(panel).findByText("没有未提交的改动。")).toBeTruthy();
    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "工作区" })).toBeNull());

    await user.click(screen.getByRole("button", { name: "管理房间 general" }));
    const dialog = screen.getByRole("dialog", { name: "房间设置 · # general" });
    expect(within(dialog).queryByRole("checkbox", { name: /访客查看工作区/ })).toBeNull();
  });

  it("工作室从进展跳消息不抢回焦点，详情、分享和工位输出不在背后打开快捷键面板", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const bot = participant("00000000-0000-4000-8000-000000000105", "Worker", "agent");
    const message: ChatMessage = {
      id: "00000000-0000-4000-8000-000000000101",
      roomId: self.roomId,
      seq: 1,
      senderId: self.id,
      senderName: self.username,
      senderType: "human",
      content: "设计稿保留木色",
      mentions: [],
      traceId: "00000000-0000-4000-8000-000000000102",
      hopCount: 0,
      createdAt: self.joinedAt,
    };
    whiteboardApi.entries = [
      {
        id: "00000000-0000-4000-8000-000000000103",
        roomId: self.roomId,
        key: "design",
        slot: "in_progress",
        summary: "核对设计稿",
        unblocks: [],
        authorId: self.id,
        authorName: self.username,
        messageId: message.id,
        messageSeq: message.seq,
        createdAt: self.joinedAt,
        updatedAt: self.joinedAt,
      },
    ];
    const { container } = render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => {
      socket.open();
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self, { ...bot, status: "busy" }],
        messages: [message],
        latestSeq: 1,
      });
    });
    const toggle = container.querySelector(".room-view-toggle")!;
    fireEvent.click(toggle);
    await waitFor(() => expect(container.querySelector(".agent-room")).toBeTruthy(), {
      timeout: 6000,
    });
    const entry = within(container.querySelector<HTMLElement>(".studio-rail")!).getByRole(
      "button",
      { name: "进展" },
    );
    Object.defineProperty(entry, "getClientRects", { value: () => [new DOMRect()] });
    fireEvent.click(entry);
    const panel = await screen.findByRole("dialog", { name: "进展" });
    fireEvent.click(await within(panel).findByRole("button", { name: /核对设计稿/ }));
    // 让关进展产生的回焦任务在详情挂载后运行，模拟浏览器的下一帧。
    const frames: FrameRequestCallback[] = [];
    const raf = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => frames.push(cb));
    const locate = within(panel).getByRole("button", { name: /跳到/ });
    act(() => locate.focus());
    fireEvent.click(locate);
    raf.mockRestore();
    act(() => {
      for (const frame of frames) frame(0);
    });
    const checkDialog = (selector = ".studio-message-dialog") => {
      const dialog = document.querySelector<HTMLElement>(selector)!;
      expect(dialog.contains(document.activeElement)).toBe(true);
      for (const key of ["k", "p", "j", "/"]) {
        for (const modifier of ["metaKey", "ctrlKey"]) {
          expect(fireEvent.keyDown(document.activeElement!, { key, [modifier]: true })).toBe(false);
          expect(
            document.querySelector(".activity-dialog, .goto-panel, .goto-toast, .shortcuts-panel"),
          ).toBeNull();
          expect(dialog.contains(document.activeElement)).toBe(true);
        }
      }
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(document.querySelector(selector)).toBeNull();
    };
    checkDialog();
    expect(document.activeElement).toBe(entry);
    fireEvent.click(container.querySelector(".share-fab")!);
    expect(document.querySelector(".studio-share-list")).toBeTruthy();
    checkDialog();
    fireEvent.click(screen.getByRole("button", { name: /查看 Worker 的输出/ }));
    checkDialog(".office-output");
    // 窄屏房间对话弹窗和房间动态弹窗同样拦截后台快捷键，不把草稿交给被遮挡的输入框。
    const editor = container.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    fireEvent.change(editor, { target: { value: "保留草稿" } });
    fireEvent.click(container.querySelector(".studio-chat-toggle")!);
    expect(document.querySelector(".studio-chat-dialog")).toBeTruthy();
    checkDialog(".studio-chat-dialog");
    fireEvent.click(container.querySelector(".office-pulse")!);
    expect(document.querySelector(".office-overview")).toBeTruthy();
    checkDialog(".office-overview");
    expect(editor.value).toBe("保留草稿");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(await screen.findByRole("dialog", { name: "搜索消息" })).toBeTruthy();
    expect(socket.sent.some((raw) => JSON.parse(raw).type === "message.send")).toBe(false);
  });

  it("「进展」是和「代码」同一种大面板：侧栏图标、右侧「所有房间」都能打开，再点入口关上，和「代码」互斥，Esc 关上后焦点回到入口", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const original = globalThis.fetch;
    const at = new Date().toISOString();
    const board = (n: number, roomId: string, slot: WhiteboardEntry["slot"], summary: string) =>
      ({
        id: `00000000-0000-4000-8000-00000000010${n}`,
        roomId,
        key: `k${n}`,
        slot,
        summary,
        unblocks: [],
        authorId: "00000000-0000-4000-8000-000000000001",
        authorName: "rd-claude",
        createdAt: at,
        updatedAt: at,
      }) as WhiteboardEntry;
    whiteboardApi.entries = [
      board(1, "general", "blocked", "等人拍板。细节在后面"),
      board(2, "frontend", "in_progress", "改配色"),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/rooms/general/workspace/status"))
          return jsonResponse({ git: true, branch: "main", changes: [] });
        if (url.includes("/api/rooms/general/workspace"))
          return jsonResponse({
            configured: true,
            name: "hive",
            git: true,
            changeCount: 0,
            canReveal: true,
            sources: [{ id: "workspace", kind: "workspace", label: "hive", branch: "main" }],
          });
        if (/\/api\/rooms(\?|$)/.test(url) && !init?.method)
          return jsonResponse({
            rooms: [
              roomSummary("general", { workspace: "/Users/alice/hive" }),
              roomSummary("frontend"),
            ],
          });
        return original(input, init);
      }),
    );
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );
    const entry = await screen.findByRole("button", { name: /^所有房间的进展/ });
    await user.click(entry);
    const panel = await screen.findByRole("dialog", { name: "进展" });
    const blocked = await within(panel).findByRole("button", { name: /等人拍板/ });
    expect(blocked.textContent).toContain("# general");
    expect(blocked.textContent).not.toContain("细节在后面");
    expect(within(panel).getByRole("button", { name: /改配色/ }).textContent).toContain(
      "# frontend",
    );

    // 再点一次入口关上
    await user.click(entry);
    expect(screen.queryByRole("dialog", { name: "进展" })).toBeNull();

    // Esc 关上后焦点回到入口
    await user.click(entry);
    fireEvent.keyDown(await screen.findByRole("dialog", { name: "进展" }), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "进展" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(entry));

    // 和「代码」互斥：开一个关另一个
    await user.click(entry);
    await screen.findByRole("dialog", { name: "进展" });
    await user.click(
      await screen.findByRole("button", { name: /^工作区文件与改动/ }, { timeout: 5000 }),
    );
    expect(await screen.findByRole("dialog", { name: "工作区" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "进展" })).toBeNull();
    await user.click(entry);
    expect(await screen.findByRole("dialog", { name: "进展" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "工作区" })).toBeNull();
    await user.click(entry);

    // 右侧「进展」顶上的「所有房间」：和左侧入口一样从全部房间看起（rd #11057）
    const sideTabs = screen.getByRole("tablist", { name: "侧栏视图" });
    await user.click(within(sideTabs).getByRole("tab", { name: /进展/ }));
    await user.click(screen.getByRole("button", { name: "所有房间" }));
    const allRooms = await screen.findByRole("dialog", { name: "进展" });
    expect(within(allRooms).getByRole("combobox", { name: "房间：全部房间" })).toBeTruthy();
    expect(within(allRooms).getByRole("button", { name: /改配色/ })).toBeTruthy();
  });

  describe("用本机界面看别人的房间（预览）", () => {
    // 测本机界面本身的几条在开头写 nativeRemoteView.enabled = true（第 2 步打开总开关以后的样子），用完关上
    afterEach(() => {
      nativeRemoteView.enabled = false;
    });
    const remoteServer = (patch: Record<string, unknown> = {}) => ({
      origin: "http://10.0.0.9:8787",
      key: REMOTE_KEY,
      host: "10.0.0.9:8787",
      name: "小明",
      username: "Alice",
      rooms: [{ id: "design", name: "设计评审", unread: false }],
      status: "ok",
      tier: "basic",
      addedAt: "2026-12-15T00:00:00Z",
      pushMentions: true,
      ...patch,
    });
    const remoteMessage: ChatMessage = {
      id: "00000000-0000-4000-8000-0000000000c1",
      roomId: "design",
      seq: 1,
      senderId: "00000000-0000-4000-8000-0000000000c2",
      senderName: "小明",
      senderType: "human",
      content: "对方房间里的话",
      mentions: [],
      traceId: "00000000-0000-4000-8000-0000000000c3",
      hopCount: 0,
      clientMessageId: "remote-1",
      createdAt: "2026-12-15T08:00:00.000Z",
    };

    async function renderOwner() {
      localStorage.setItem("superhive.username", "Alice");
      localStorage.setItem("superhive.notify-prompt-dismissed", "true");
      localApi.enabled = true;
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
      const socket = FakeWebSocket.instances[0]!;
      act(() => socket.open());
      const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self],
          messages: [],
          latestSeq: 0,
        }),
      );
    }

    /** 别人房间的消息区（消息画在 shadow DOM 里） */
    const remoteThread = (room: HTMLElement) =>
      within(room.querySelector(".message-list")!.shadowRoot as unknown as HTMLElement);

    /** 本机 Hive 转过去的实时连接：连上、回对方房间的快照 */
    async function remoteSocket() {
      await waitFor(() =>
        expect(FakeWebSocket.instances.some((item) => item.url.includes("/remote/"))).toBe(true),
      );
      const socket = FakeWebSocket.instances.find((item) => item.url.includes("/remote/"))!;
      act(() => socket.open());
      const self = participant("00000000-0000-4000-8000-0000000000c4", "Alice", "human");
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self: { ...self, roomId: "design" },
          participants: [{ ...self, roomId: "design" }],
          messages: [remoteMessage],
          latestSeq: 1,
        }),
      );
      return socket;
    }

    it("总开关打开以后：右键别人的房间多一项「用本机界面打开（预览）」：只能看，地址是 #@编号/房间，回本机房间照旧", async () => {
      nativeRemoteView.enabled = true;
      const user = userEvent.setup();
      remoteApi.servers = [remoteServer()];
      await renderOwner();
      const row = (await screen.findByRole("button", { name: /^# 设计评审/ })).closest<HTMLElement>(
        ".room-item",
      )!;
      fireEvent.contextMenu(row, { clientX: 40, clientY: 80 });
      await user.click(await screen.findByRole("menuitem", { name: "用本机界面打开（预览）" }));

      const socket = await remoteSocket();
      // 连的是本机 Hive 转过去的地址，不是对方报的、也不是本机自己的 /ws
      expect(socket.url).toBe(
        FakeWebSocket.instances[0]!.url.replace(/\/ws$/, `/remote/${REMOTE_KEY}/ws`),
      );
      expect(window.location.hash).toBe(`#@${REMOTE_KEY}/design`);
      const room = document.querySelector<HTMLElement>(".remote-native-room")!;
      expect(await remoteThread(room).findByText("对方房间里的话")).toBeTruthy();
      expect(within(room).getByText("小明 的 Hive · 访客")).toBeTruthy();
      expect(within(room).getByText("这一版只能看。要说话，点『在对方页面打开』")).toBeTruthy();
      expect(room.querySelector("textarea")).toBeNull();
      expect(document.querySelector(".workspace")!.classList).toContain("remote-native-shown");
      // 侧栏那一行亮着；转发接口都带房主凭据，不问插件、工作区这些对方不给的
      expect(row.querySelector(".room-item-main")!.getAttribute("aria-current")).toBeTruthy();
      expect(remoteApi.requests.length).toBeGreaterThan(0);
      for (const request of remoteApi.requests) {
        expect(request.authorization).toBe("Bearer owner-secret");
        expect(request.url).not.toMatch(/plugins|workspace|attachments\?/);
      }

      // 点本机房间：回到本机，别人的房间断开实时连接
      await user.click(screen.getByRole("button", { name: /^# general/ }));
      await waitFor(() => expect(window.location.hash).toBe("#general"));
      expect(document.querySelector(".workspace")!.classList).not.toContain("remote-native-shown");
      expect(socket.readyState).toBe(3);
    });

    it("总开关打开以后：刷新时地址是 #@编号/房间：等知道是房主以后直接打开那个房间，地址不被改回本机房间", async () => {
      nativeRemoteView.enabled = true;
      remoteApi.servers = [remoteServer()];
      window.history.replaceState(null, "", `#@${REMOTE_KEY}/design`);
      await renderOwner();
      await remoteSocket();
      const room = document.querySelector<HTMLElement>(".remote-native-room")!;
      expect(await remoteThread(room).findByText("对方房间里的话")).toBeTruthy();
      expect(window.location.hash).toBe(`#@${REMOTE_KEY}/design`);
    });

    /** 本机 Hive 推来的别人房间里 @ 你的那一条 */
    const pushRemoteMention = () =>
      act(() =>
        FakeWebSocket.instances[0]!.serverEvent({
          type: "remote.mention",
          mention: {
            key: REMOTE_KEY,
            roomId: "design",
            messageId: remoteMessage.id,
            seq: remoteMessage.seq,
            senderName: "小明",
            preview: "对方房间里的话",
            createdAt: remoteMessage.createdAt,
          },
          hiveName: "小明",
          roomName: "设计评审",
        }),
      );
    const remoteMentionToast = () =>
      waitFor(() => {
        const element = document.querySelector<HTMLElement>(
          ".attention-toast.mention .attention-toast-open",
        );
        expect(element).toBeTruthy();
        return element!;
      });
    /** 向本机 Hive 要交接码的请求（本机 Hive 记着的房间点开时先要） */
    const handoffRequests = () =>
      localApi.requests.filter((request) => request.url.endsWith("/api/local/guest-rooms/open"));

    /**
     * 新版桌面端：能把别人的房间放到主窗口右边。listed 是桌面端自己记着的服务器；不给时房间只有本机 Hive 记着，
     * 点开先要交接码，再交给 open
     */
    function installDesktop(listed: unknown[] = []) {
      const noop = () => () => undefined;
      const desktop = {
        list: vi.fn(async () => listed),
        open: vi.fn<(url: string, jump?: unknown) => Promise<boolean>>(async () => true),
        remove: vi.fn(async () => true),
        onChange: () => () => undefined,
        onJoinRequest: noop,
        show: vi.fn(async (target: unknown) => (target ? "embedded" : "local")),
        frame: vi.fn(),
        openWindow: vi.fn(async () => true),
        onSidebarToggle: noop,
      };
      window.superhiveDesktop = {
        version: 1,
        platform: "darwin",
        terminal: {
          create: async () => ({ id: "t", shell: "zsh", cwd: "/" }),
          write: noop,
          resize: noop,
          kill: noop,
          onData: noop,
          onExit: noop,
          onNewRequest: noop,
        },
        remote: desktop,
      } as unknown as NonNullable<typeof window.superhiveDesktop>;
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe() {}
          disconnect() {}
        },
      );
      return desktop;
    }

    it("飞书卡片的「打开」（/?message=ID#@编号/房间）：不进只读的本机界面，就在这一页换成对方页面，地址里去掉 message", async () => {
      remoteApi.servers = [remoteServer()];
      window.history.replaceState(null, "", `/?message=${remoteMessage.id}#@${REMOTE_KEY}/design`);
      await renderOwner();
      // 本机 Hive 记着的房间：先要交接码，拿到地址就在这一页打开（刚开的这一页没有点击，开不了新标签页）
      await waitFor(() => expect(handoffRequests()).toHaveLength(1));
      expect(handoffRequests()[0]!.body).toEqual({
        origin: "http://10.0.0.9:8787",
        roomId: "design",
      });
      await waitFor(() => expect(window.location.search).toBe(""));
      expect(window.location.hash).not.toContain(REMOTE_KEY);
      expect(document.querySelector(".remote-native-room")).toBeNull();
      expect(FakeWebSocket.instances.some((item) => item.url.includes("/remote/"))).toBe(false);
    });

    it("桌面端点飞书卡片的「打开」：对方页面放到右边，交接码地址和要跳的那一条一起交给桌面端", async () => {
      remoteApi.servers = [remoteServer()];
      const desktop = installDesktop();
      try {
        window.history.replaceState(
          null,
          "",
          `/?message=${remoteMessage.id}#@${REMOTE_KEY}/design`,
        );
        await renderOwner();
        await waitFor(() =>
          expect(desktop.open).toHaveBeenCalledWith("http://10.0.0.9:8787/?handoff=h#design", {
            roomId: "design",
            messageId: remoteMessage.id,
          }),
        );
        expect(document.querySelector(".remote-native-room")).toBeNull();
        expect(window.location.search).toBe("");
      } finally {
        delete window.superhiveDesktop;
      }
    });

    it("点右下角别人房间 @ 你的提示（浏览器）：照侧栏点那一行在新标签页开对方页面，不进只读的本机界面", async () => {
      const popup = {
        closed: false,
        opener: {},
        document: { title: "", body: { textContent: "" } },
        location: { replace: vi.fn() },
        close: vi.fn(),
      };
      const open = vi.spyOn(window, "open").mockImplementation(() => popup as unknown as Window);
      remoteApi.servers = [remoteServer()];
      await renderOwner();
      await screen.findByRole("button", { name: /^# 设计评审/ });
      pushRemoteMention();
      fireEvent.click(await remoteMentionToast());
      // 点的这一刻先开空白页，拿到交接码地址再跳过去
      expect(open).toHaveBeenCalledWith("", "_blank");
      await waitFor(() =>
        expect(popup.location.replace).toHaveBeenCalledWith(
          "http://10.0.0.9:8787/?handoff=h#design",
        ),
      );
      expect(document.querySelector(".remote-native-room")).toBeNull();
      expect(window.location.hash).not.toContain(REMOTE_KEY);
      expect(document.querySelector(".attention-toast.mention")).toBeNull();
    });

    it("点系统通知（浏览器）：和点右下角提示一样开对方页面", async () => {
      FakeNotification.permission = "granted";
      vi.spyOn(document, "hasFocus").mockReturnValue(false);
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      remoteApi.servers = [remoteServer()];
      await renderOwner();
      await screen.findByRole("button", { name: /^# 设计评审/ });
      const before = FakeNotification.instances.length;
      pushRemoteMention();
      const notification = FakeNotification.instances[before] as FakeNotification & {
        onclick?: () => void;
      };
      expect(notification?.title).toBe("小明 在 小明 · # 设计评审 提到了你");
      act(() => notification.onclick?.());
      await waitFor(() => expect(handoffRequests()).toHaveLength(1));
      // 空白页被拦了：拿到地址再直接开一次新标签页
      await waitFor(() =>
        expect(open).toHaveBeenCalledWith(
          "http://10.0.0.9:8787/?handoff=h#design",
          "_blank",
          "noopener,noreferrer",
        ),
      );
      expect(document.querySelector(".remote-native-room")).toBeNull();
    });

    it("桌面端点右下角提示：桌面端记着的房间放到右边并跳到那一条；只有本机 Hive 记着的先要交接码，再交给桌面端打开并跳", async () => {
      const ORIGIN = "http://10.0.0.9:8787";
      remoteApi.servers = [
        remoteServer({
          rooms: [
            { id: "design", name: "设计评审", unread: false },
            { id: "ops", name: "运维", unread: false },
          ],
        }),
      ];
      // 桌面端记着 design（去过），ops 只有本机 Hive 记着
      const desktop = installDesktop([
        {
          origin: ORIGIN,
          host: "10.0.0.9:8787",
          url: `${ORIGIN}/#design`,
          lastOpenedAt: "",
          open: false,
          window: false,
          name: "小明",
          rooms: [
            { id: "design", name: "设计评审", unread: false, mention: false, current: false },
          ],
        },
      ]);
      try {
        await renderOwner();
        await screen.findByRole("button", { name: /^# 设计评审/ });
        pushRemoteMention();
        fireEvent.click(await remoteMentionToast());
        await waitFor(() =>
          expect(desktop.show).toHaveBeenCalledWith({
            origin: ORIGIN,
            roomId: "design",
            messageId: remoteMessage.id,
            messageSeq: remoteMessage.seq,
          }),
        );
        expect(handoffRequests()).toHaveLength(0);

        const opsMessage = "00000000-0000-4000-8000-0000000000d1";
        act(() =>
          FakeWebSocket.instances[0]!.serverEvent({
            type: "remote.mention",
            mention: {
              key: REMOTE_KEY,
              roomId: "ops",
              messageId: opsMessage,
              seq: 9,
              senderName: "小明",
              preview: "运维里的话",
              createdAt: remoteMessage.createdAt,
            },
            hiveName: "小明",
            roomName: "运维",
          }),
        );
        fireEvent.click(await remoteMentionToast());
        await waitFor(() =>
          expect(desktop.open).toHaveBeenCalledWith(`${ORIGIN}/?handoff=h#ops`, {
            roomId: "ops",
            messageId: opsMessage,
            messageSeq: 9,
          }),
        );
        expect(document.querySelector(".remote-native-room")).toBeNull();
      } finally {
        delete window.superhiveDesktop;
      }
    });

    /** 侧栏里找不到地址里那台、那个房间时的提示 */
    const ROOM_GONE = "这个房间已经不在侧栏里了，要回去得用邀请链接重新加入。";
    /** 只读的本机界面没出来：没有那一层，也没连本机 Hive 转过去的实时连接 */
    const expectNoNativeView = () => {
      expect(document.querySelector(".remote-native-room")).toBeNull();
      expect(document.querySelector(".workspace")!.classList).not.toContain("remote-native-shown");
      expect(FakeWebSocket.instances.some((item) => item.url.includes("/remote/"))).toBe(false);
    };

    it("总开关关着（第 2 步之前）：右键别人的房间没有「用本机界面打开（预览）」", async () => {
      remoteApi.servers = [remoteServer()];
      await renderOwner();
      const row = (await screen.findByRole("button", { name: /^# 设计评审/ })).closest<HTMLElement>(
        ".room-item",
      )!;
      fireEvent.contextMenu(row, { clientX: 40, clientY: 80 });
      expect(await screen.findByRole("menuitem", { name: /忘掉这个服务器/ })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: "在新标签页打开" })).toBeTruthy();
      expect(screen.queryByRole("menuitem", { name: "用本机界面打开（预览）" })).toBeNull();
      expectNoNativeView();
    });

    it("总开关关着：刷新时地址是 #@编号/房间（不带 message），浏览器里就在这一页换成对方页面，不进只读的本机界面", async () => {
      remoteApi.servers = [remoteServer()];
      window.history.replaceState(null, "", `#@${REMOTE_KEY}/design`);
      await renderOwner();
      // 和飞书卡片一样：本机 Hive 记着的先要交接码，拿到地址就在这一页打开
      await waitFor(() => expect(handoffRequests()).toHaveLength(1));
      expect(handoffRequests()[0]!.body).toEqual({
        origin: "http://10.0.0.9:8787",
        roomId: "design",
      });
      expect(window.location.hash).not.toContain(REMOTE_KEY);
      expect(screen.queryByText(ROOM_GONE)).toBeNull();
      expectNoNativeView();
    });

    it("总开关关着，桌面端：刷新、重开时地址是 #@编号/房间，照点侧栏那一行放到右边，不带要跳的那一条", async () => {
      const ORIGIN = "http://10.0.0.9:8787";
      remoteApi.servers = [
        remoteServer({
          rooms: [
            { id: "design", name: "设计评审", unread: false },
            { id: "ops", name: "运维", unread: false },
          ],
        }),
      ];
      // 桌面端记着 design，ops 只有本机 Hive 记着
      const desktop = installDesktop([
        {
          origin: ORIGIN,
          host: "10.0.0.9:8787",
          url: `${ORIGIN}/#design`,
          lastOpenedAt: "",
          open: false,
          window: false,
          name: "小明",
          rooms: [
            { id: "design", name: "设计评审", unread: false, mention: false, current: false },
          ],
        },
      ]);
      try {
        window.history.replaceState(null, "", `#@${REMOTE_KEY}/design`);
        await renderOwner();
        await waitFor(() =>
          expect(desktop.show).toHaveBeenCalledWith({ origin: ORIGIN, roomId: "design" }),
        );
        expect(handoffRequests()).toHaveLength(0);
        expect(window.location.hash).not.toContain(REMOTE_KEY);
        expectNoNativeView();

        // 地址栏换到只有本机 Hive 记着的 ops：先要交接码，再交给桌面端打开
        act(() => {
          window.location.hash = `#@${REMOTE_KEY}/ops`;
        });
        await waitFor(() => expect(desktop.open).toHaveBeenCalledWith(`${ORIGIN}/?handoff=h#ops`));
        await waitFor(() => expect(window.location.hash).not.toContain(REMOTE_KEY));
        expectNoNativeView();
      } finally {
        delete window.superhiveDesktop;
      }
    });

    it("总开关关着：地址栏换成 #@编号/房间，浏览器里就在这一页换成对方页面（没有点击，新标签页会被拦）", async () => {
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      remoteApi.servers = [remoteServer()];
      await renderOwner();
      await screen.findByRole("button", { name: /^# 设计评审/ });
      act(() => {
        window.location.hash = `#@${REMOTE_KEY}/design`;
      });
      await waitFor(() => expect(handoffRequests()).toHaveLength(1));
      expect(handoffRequests()[0]!.body).toEqual({
        origin: "http://10.0.0.9:8787",
        roomId: "design",
      });
      expect(open).not.toHaveBeenCalled();
      await waitFor(() => expect(window.location.hash).toBe("#general"));
      expect(screen.queryByText(ROOM_GONE)).toBeNull();
      expectNoNativeView();
    });

    it("总开关关着：侧栏里没有那台服务器时，刷新进来回本机房间并提示一句，不进只读的本机界面", async () => {
      remoteApi.servers = [remoteServer()];
      window.history.replaceState(null, "", "#@0123456789ab/design");
      await renderOwner();
      expect(await screen.findByText(ROOM_GONE)).toBeTruthy();
      expect(window.location.hash).toBe("#general");
      expect(handoffRequests()).toHaveLength(0);
      expectNoNativeView();
    });

    it("总开关关着：服务器还在但侧栏里没有那个房间（被移出了），地址栏换过去也是回本机房间并提示", async () => {
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      remoteApi.servers = [remoteServer()];
      await renderOwner();
      await screen.findByRole("button", { name: /^# 设计评审/ });
      act(() => {
        window.location.hash = `#@${REMOTE_KEY}/gone`;
      });
      expect(await screen.findByText(ROOM_GONE)).toBeTruthy();
      await waitFor(() => expect(window.location.hash).toBe("#general"));
      expect(open).not.toHaveBeenCalled();
      expect(handoffRequests()).toHaveLength(0);
      expectNoNativeView();
    });

    it("总开关关着：飞书卡片指向侧栏里已经没有的服务器，不再退回只读的本机界面，回本机房间并提示", async () => {
      remoteApi.servers = [remoteServer()];
      window.history.replaceState(null, "", `/?message=${remoteMessage.id}#@0123456789ab/design`);
      await renderOwner();
      expect(await screen.findByText(ROOM_GONE)).toBeTruthy();
      await waitFor(() => expect(window.location.search).toBe(""));
      expect(window.location.hash).toBe("#general");
      expect(handoffRequests()).toHaveLength(0);
      expectNoNativeView();
    });

    it("总开关关着：点右下角提示，那台服务器已经不在侧栏里时提示一句，不开页面", async () => {
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      remoteApi.servers = [remoteServer()];
      await renderOwner();
      await screen.findByRole("button", { name: /^# 设计评审/ });
      act(() =>
        FakeWebSocket.instances[0]!.serverEvent({
          type: "remote.mention",
          mention: {
            key: "0123456789ab",
            roomId: "design",
            messageId: remoteMessage.id,
            seq: remoteMessage.seq,
            senderName: "小明",
            preview: "对方房间里的话",
            createdAt: remoteMessage.createdAt,
          },
          hiveName: "小明",
          roomName: "设计评审",
        }),
      );
      fireEvent.click(await remoteMentionToast());
      expect(await screen.findByText(ROOM_GONE)).toBeTruthy();
      expect(open).not.toHaveBeenCalled();
      expect(handoffRequests()).toHaveLength(0);
      expectNoNativeView();
    });

    it("总开关打开以后，桌面端：本机界面开着 X 时左键点另一个别人的房间 Y，Y 放到右边、本机界面收起，侧栏亮 Y，地址不再是 #@X", async () => {
      nativeRemoteView.enabled = true;
      const OTHER = "http://10.0.0.10:8787";
      remoteApi.servers = [
        remoteServer(),
        remoteServer({
          origin: OTHER,
          host: "10.0.0.10:8787",
          key: "fedcba987654",
          name: "小红",
          rooms: [{ id: "ops", name: "运维", unread: false }],
        }),
      ];
      // 新版桌面端：能把别人的房间放到主窗口右边；主进程先推新的列表再回话
      const desktopServer = (shown?: string) => ({
        origin: OTHER,
        host: "10.0.0.10:8787",
        url: `${OTHER}/#ops`,
        lastOpenedAt: "",
        open: Boolean(shown),
        window: false,
        name: "小红",
        rooms: [],
        ...(shown ? { shown: true, shownRoom: shown } : {}),
      });
      let changed: ((list: unknown) => void) | undefined;
      const noop = () => () => undefined;
      const desktop = {
        list: vi.fn(async () => [desktopServer()]),
        open: vi.fn(async (target: string) => {
          changed?.([desktopServer(new URL(target).hash.slice(1))]);
          return true;
        }),
        remove: vi.fn(async () => true),
        onChange: (listener: (list: unknown) => void) => {
          changed = listener;
          return () => undefined;
        },
        onJoinRequest: noop,
        show: vi.fn(async (target: { roomId?: string } | null) => {
          changed?.([desktopServer(target?.roomId)]);
          return target ? "embedded" : "local";
        }),
        frame: vi.fn(),
        openWindow: vi.fn(async () => true),
        onSidebarToggle: () => () => undefined,
      };
      window.superhiveDesktop = {
        version: 1,
        platform: "darwin",
        terminal: {
          create: async () => ({ id: "t", shell: "zsh", cwd: "/" }),
          write: noop,
          resize: noop,
          kill: noop,
          onData: noop,
          onExit: noop,
          onNewRequest: noop,
        },
        remote: desktop,
      } as unknown as NonNullable<typeof window.superhiveDesktop>;
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe() {}
          disconnect() {}
        },
      );
      try {
        const user = userEvent.setup();
        await renderOwner();
        const roomsPanel = screen.getByLabelText("房间列表");
        const rowOf = async (name: RegExp) =>
          (await within(roomsPanel).findByRole("button", { name })).closest<HTMLElement>(
            ".room-item",
          )!;
        const design = await rowOf(/^# 设计评审/);
        fireEvent.contextMenu(design, { clientX: 40, clientY: 80 });
        await user.click(await screen.findByRole("menuitem", { name: "用本机界面打开（预览）" }));
        const socket = await remoteSocket();
        const workspace = document.querySelector(".workspace")!;
        expect(workspace.classList).toContain("remote-native-shown");
        expect(design.querySelector(".room-item-main")!.getAttribute("aria-current")).toBe("true");

        const ops = await rowOf(/^# 运维/);
        await act(async () => {
          fireEvent.click(ops.querySelector(".room-item-main")!);
        });
        await waitFor(() => expect(desktop.open).toHaveBeenCalledWith(`${OTHER}/?handoff=h#ops`));
        // 右边是 Y 的对方页面，本机界面那一层收起、断开；侧栏亮 Y；地址回到本机房间
        await waitFor(() => expect(workspace.classList).toContain("remote-shown"));
        expect(workspace.classList).not.toContain("remote-native-shown");
        expect(document.querySelector(".remote-native-room")).toBeNull();
        expect(socket.readyState).toBe(3);
        expect(ops.querySelector(".room-item-main")!.getAttribute("aria-current")).toBe("true");
        expect(design.querySelector(".room-item-main")!.getAttribute("aria-current")).toBe("false");
        expect(window.location.hash).not.toContain(REMOTE_KEY);

        // 之后桌面端自己切回本机（没经过这页的 showLocalRoom）：露出来的是本机房间，不是 X
        await act(async () => {
          await desktop.show(null);
        });
        await waitFor(() => expect(workspace.classList).not.toContain("remote-shown"));
        expect(workspace.classList).not.toContain("remote-native-shown");

        // 本机界面开着 X 时，桌面端从别处（系统通知、托盘菜单）把 Y 放到右边：本机界面也收起
        fireEvent.contextMenu(design, { clientX: 40, clientY: 80 });
        await user.click(await screen.findByRole("menuitem", { name: "用本机界面打开（预览）" }));
        await waitFor(() => expect(workspace.classList).toContain("remote-native-shown"));
        act(() => changed?.([desktopServer("ops")]));
        await waitFor(() => expect(workspace.classList).not.toContain("remote-native-shown"));
        expect(workspace.classList).toContain("remote-shown");
      } finally {
        delete window.superhiveDesktop;
      }
    });

    it("总开关打开以后：右键预览的本机界面：成员栏不拿照侧栏拼的房间去比，Agent 不挂「工作区待生效」（mac-book #1782）", async () => {
      nativeRemoteView.enabled = true;
      const user = userEvent.setup();
      remoteApi.servers = [remoteServer()];
      await renderOwner();
      const row = (await screen.findByRole("button", { name: /^# 设计评审/ })).closest<HTMLElement>(
        ".room-item",
      )!;
      fireEvent.contextMenu(row, { clientX: 40, clientY: 80 });
      await user.click(await screen.findByRole("menuitem", { name: "用本机界面打开（预览）" }));
      await waitFor(() =>
        expect(FakeWebSocket.instances.some((item) => item.url.includes("/remote/"))).toBe(true),
      );
      const socket = FakeWebSocket.instances.find((item) => item.url.includes("/remote/"))!;
      act(() => socket.open());
      const self = {
        ...participant("00000000-0000-4000-8000-0000000000c4", "Alice", "human"),
        roomId: "design",
      };
      // 老版本对方照发的工作目录：和对方房间的工作区一样，其实没有待生效
      const agent = {
        ...participant("00000000-0000-4000-8000-0000000000c5", "xm-claude", "agent"),
        roomId: "design",
        workspace: { cwd: "/Users/xm/proj", roomWorkspace: "/Users/xm/proj" },
      };
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self, agent],
          messages: [remoteMessage],
          latestSeq: 1,
        }),
      );
      const room = document.querySelector<HTMLElement>(".remote-native-room")!;
      expect((await within(room).findAllByText("xm-claude")).length).toBeGreaterThan(0);
      expect(within(room).queryByText("工作区待生效")).toBeNull();
      expect(within(room).queryByText("未用工作区")).toBeNull();
    });

    it("总开关打开以后：对方太旧、太新，或本机 Hive 没报编号时，右键没有这一项", async () => {
      nativeRemoteView.enabled = true;
      remoteApi.servers = [
        remoteServer({ tier: "legacy" }),
        remoteServer({
          origin: "http://10.0.0.10:8787",
          host: "10.0.0.10:8787",
          key: "",
          rooms: [{ id: "ops", name: "运维", unread: false }],
        }),
      ];
      await renderOwner();
      for (const name of [/^# 设计评审/, /^# 运维/]) {
        const row = (await screen.findByRole("button", { name })).closest<HTMLElement>(
          ".room-item",
        )!;
        fireEvent.contextMenu(row, { clientX: 40, clientY: 80 });
        expect(await screen.findByRole("menuitem", { name: /忘掉这个服务器/ })).toBeTruthy();
        expect(screen.queryByRole("menuitem", { name: "用本机界面打开（预览）" })).toBeNull();
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      }
    });
  });

  describe("访客的工作区入口", () => {
    /** 访客 bob 进 general；guest 是兑换时拿到的会话，room 是房间摘要里多给的字段 */
    async function renderGuest(guestExtra: Record<string, unknown>, roomExtra = {}) {
      localStorage.setItem("superhive.notify-prompt-dismissed", "true");
      const original = globalThis.fetch;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("/api/meta"))
            return jsonResponse({
              name: "SuperHive",
              roomId: "general",
              httpUrl: "http://localhost:8787",
              wsUrl: "ws://localhost:8787/ws",
              mcpUrl: "http://localhost:8787/mcp",
            });
          if (url.includes("/workspace"))
            return jsonResponse({ configured: true, git: true, changeCount: 1, sources: [] });
          if (/\/api\/rooms(\?|$)/.test(url))
            return jsonResponse({
              rooms: [roomSummary("general", { workspace: "/Users/alice/hive", ...roomExtra })],
            });
          return original(input, init);
        }),
      );
      const guest = {
        role: "guest",
        token: "hvs_guest",
        username: "bob",
        roomId: "general",
        sessionId: "00000000-0000-4000-8000-0000000000b1",
        expiresAt: null,
        allowAgents: false,
        showTrace: true,
        ...guestExtra,
      } as unknown as GuestAccess;
      render(<App guest={guest} />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const socket = FakeWebSocket.instances[0]!;
      act(() => socket.open());
      const self = participant("00000000-0000-4000-8000-000000000002", "bob", "human");
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self],
          messages: [],
          latestSeq: 0,
        }),
      );
      await screen.findByRole("heading", { name: "general" });
      /** 房主在成员菜单里改了他：Server 推来他自己那一行 */
      const setShowFiles = (showFiles: boolean) =>
        act(() =>
          socket.serverEvent({
            type: "presence.changed",
            participant: {
              ...self,
              access: {
                kind: "guest",
                sessionId: "00000000-0000-4000-8000-0000000000b1",
                expiresAt: null,
                showFiles,
              },
            },
          }),
        );
      return { setShowFiles };
    }

    it("按这次邀请的开关：关着看不到；房主在成员菜单里让他看就出现，收回就消失", async () => {
      const { setShowFiles } = await renderGuest({ showFiles: false });
      expect(screen.queryByRole("button", { name: /工作区文件与改动/ })).toBeNull();
      setShowFiles(true);
      expect(await screen.findByRole("button", { name: /工作区文件与改动/ })).toBeTruthy();
      setShowFiles(false);
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: /工作区文件与改动/ })).toBeNull(),
      );
    });

    /** 在线的 Agent：工作目录是房间工作区原来的 /Users/alice/hive */
    const pushAgent = () =>
      act(() =>
        FakeWebSocket.instances[0]!.serverEvent({
          type: "presence.changed",
          participant: {
            ...participant("00000000-0000-4000-8000-0000000000b9", "helper", "agent"),
            workspace: { cwd: "/Users/alice/hive", roomWorkspace: "/Users/alice/hive" },
          },
        }),
      );

    it("看不了工作区的访客：房间摘要里没有工作区，Agent 照样带着工作目录时也不挂「工作区待生效」（mac-book #1782）", async () => {
      await renderGuest({ showFiles: false }, { workspace: undefined });
      pushAgent();
      expect((await screen.findAllByText("helper")).length).toBeGreaterThan(0);
      expect(screen.queryByText("工作区待生效")).toBeNull();
      expect(screen.queryByText("未用工作区")).toBeNull();
    });

    it("能看工作区的访客：房间工作区改了、Agent 还没换过去照常挂「工作区待生效」", async () => {
      await renderGuest({ showFiles: true }, { workspace: "/Users/alice/next" });
      pushAgent();
      const badge = await screen.findByText("工作区待生效");
      expect(badge.getAttribute("aria-label")).toBe(
        "房间工作区已改为 /Users/alice/next，helper 空闲后生效；现在仍在 /Users/alice/hive",
      );
    });

    it("房主在「改权限…」里关掉再邀请别人：「邀请成员」马上消失，再打开又出现（rd-mini #1416）", async () => {
      await renderGuest({ showFiles: true, allowInvite: true });
      const invite = () => screen.queryByRole("button", { name: /^邀请成员/ });
      expect(invite()).toBeTruthy();
      const setSelf = (access: Record<string, unknown>) =>
        act(() =>
          FakeWebSocket.instances[0]!.serverEvent({
            type: "presence.changed",
            participant: {
              ...participant("00000000-0000-4000-8000-000000000002", "bob", "human"),
              access: {
                kind: "guest",
                sessionId: "00000000-0000-4000-8000-0000000000b1",
                expiresAt: null,
                ...access,
              },
            },
          }),
        );
      // 邀请弹窗开着时被关掉：弹窗一起关上，再打开开关也不会自己弹出来
      fireEvent.click(invite()!);
      expect(await screen.findByRole("dialog", { name: "邀请成员" })).toBeTruthy();
      const all = { allowAgents: false, showTrace: true, showFiles: true };
      setSelf({ ...all, allowInvite: false });
      await waitFor(() => expect(invite()).toBeNull());
      expect(screen.queryByRole("dialog", { name: "邀请成员" })).toBeNull();
      setSelf({ ...all, allowInvite: true });
      expect(await screen.findByRole("button", { name: /^邀请成员/ })).toBeTruthy();
      expect(screen.queryByRole("dialog", { name: "邀请成员" })).toBeNull();
    });

    it("房间摘要里老的 workspaceFilesGuests 不覆盖邀请上的开关", async () => {
      await renderGuest({ showFiles: false }, { workspaceFilesGuests: true });
      expect(screen.queryByRole("button", { name: /工作区文件与改动/ })).toBeNull();
    });

    it("对方是老版本 Server（会话里没有 showFiles）：按房间设置里原来的开关", async () => {
      await renderGuest({}, { workspaceFilesGuests: true });
      expect(await screen.findByRole("button", { name: /工作区文件与改动/ })).toBeTruthy();
    });
  });

  it("桌面端关着局域网时不发 127.0.0.1 的邀请链接和远程命令，按钮直达设置开关；打开后换成新地址", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    localApi.enabled = true;
    let httpUrl = "http://127.0.0.1:8799";
    let metaFetches = 0;
    const original = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/meta")) {
          metaFetches += 1;
          return jsonResponse({
            name: "SuperHive",
            roomId: "general",
            httpUrl,
            wsUrl: `${httpUrl.replace("http", "ws")}/ws`,
            mcpUrl: `${httpUrl}/mcp`,
            joinToken: "test-token",
            agentCommand: `npx --yes superhive@latest join --server ${httpUrl} --name my-agent --token test-token`,
          });
        }
        return original(input, init);
      }),
    );
    let lanState = { enabled: false, managed: true, restarting: false };
    const listeners = new Set<(state: typeof lanState) => void>();
    const push = (state: typeof lanState) => listeners.forEach((listener) => listener(state));
    const noop = () => () => undefined;
    window.superhiveDesktop = {
      version: 1,
      platform: "darwin",
      terminal: {
        create: noop,
        write: noop,
        resize: noop,
        kill: noop,
        onData: noop,
        onExit: noop,
        onNewRequest: noop,
      },
      lan: {
        get: async () => lanState,
        set: async (enabled: boolean) => (lanState = { ...lanState, enabled }),
        firewall: async () => null,
        onChange: (listener: (state: typeof lanState) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    } as unknown as NonNullable<typeof window.superhiveDesktop>;
    try {
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const socket = FakeWebSocket.instances[0]!;
      act(() => socket.open());
      const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self],
          messages: [],
          latestSeq: 0,
        }),
      );
      const membersPanel = screen.getByLabelText("成员列表");

      // 邀请成员：不生成链接，换成说明 + 按钮
      await user.click(within(membersPanel).getByRole("button", { name: /邀请成员/ }));
      const inviteDialog = await screen.findByRole("dialog", { name: /邀请成员/ });
      await within(inviteDialog).findByText(/别的设备上的人打不开邀请链接/);
      expect(within(inviteDialog).queryByRole("button", { name: /生成/ })).toBeNull();
      await user.click(within(inviteDialog).getByRole("button", { name: "去打开" }));
      expect(screen.queryByRole("dialog", { name: /邀请成员/ })).toBeNull();
      const settingsDialog = screen.getByRole("dialog", { name: "偏好设置" });
      expect(
        within(settingsDialog).getByRole("tab", { name: /^设备/ }).getAttribute("aria-selected"),
      ).toBe("true");
      expect(
        await within(settingsDialog).findByRole("switch", { name: /允许局域网设备访问/ }),
      ).toBeTruthy();
      // 开关滚到看得见的地方并短暂高亮
      await waitFor(() =>
        expect(document.getElementById("settings-lan-access")?.classList.contains("flash")).toBe(
          true,
        ),
      );
      await user.keyboard("{Escape}");

      // 房间右键「复制房间链接」标出只有本机能打开
      fireEvent.contextMenu(within(screen.getByLabelText("房间列表")).getByText("# general"), {
        clientX: 40,
        clientY: 80,
      });
      expect(screen.getByRole("menuitem", { name: /复制房间链接.*仅本机可打开/ })).toBeTruthy();
      await user.keyboard("{Escape}");

      // 连接 IM：卡片上的网页链接手机打不开，同样提示
      await user.click(screen.getByRole("button", { name: "连接 IM" }));
      expect(await screen.findByText(/手机和其他电脑打不开 IM 卡片上的网页链接/)).toBeTruthy();
      await user.keyboard("{Escape}");

      // 接入 Agent：本机启动照旧，复制的命令标明只能在这台电脑上跑
      await user.click(within(membersPanel).getByRole("button", { name: "接入 Agent" }));
      await user.click(await screen.findByRole("radio", { name: /OpenCode/ }));
      await user.click(screen.getByRole("button", { name: "下一步" }));
      expect(screen.getByRole("button", { name: "在本机启动" })).toBeTruthy();
      expect(screen.getByText(/下面的命令只能在这台电脑上运行/)).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "关闭" }));

      // 在别处打开了局域网：Server 换地址重启完，重取 meta，提示消失
      const before = metaFetches;
      httpUrl = "http://192.168.1.5:8799";
      act(() => push({ enabled: true, managed: true, restarting: true }));
      act(() => push({ enabled: true, managed: true, restarting: false }));
      await waitFor(() => expect(metaFetches).toBe(before + 1));
      await user.click(within(membersPanel).getByRole("button", { name: /邀请成员/ }));
      const reopened = await screen.findByRole("dialog", { name: /邀请成员/ });
      expect(within(reopened).getByRole("button", { name: /生成/ })).toBeTruthy();
      expect(within(reopened).queryByText(/别的设备上的人打不开邀请链接/)).toBeNull();
    } finally {
      delete window.superhiveDesktop;
    }
  });

  it("别人的房间里也有你带进去的 Agent：这一行不另占一行；右键菜单在「忘掉这个服务器」上面多一段，带名字的项能点", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localApi.enabled = true;
    const remoteJoin = (id: string, name: string, status: RemoteJoin["status"]): RemoteJoin => ({
      id,
      server: "http://10.0.0.2:8787",
      roomId: "kx001",
      name,
      runtime: "claude",
      access: "read-only",
      cwd: null,
      model: null,
      pid: status === "stopped" ? null : 100,
      background: true,
      status,
      rooms: [],
      startedAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
      stoppedAt: null,
      logFile: null,
      canRestart: true,
      lastError: null,
    });
    localApi.remoteJoins = [
      remoteJoin("join-claude", "rd-claude", "online"),
      remoteJoin("join-bee", "rd-bee", "stopped"),
    ];
    const noop = () => () => undefined;
    window.superhiveDesktop = {
      version: 1,
      platform: "darwin",
      terminal: {
        create: async () => ({ id: "t", shell: "zsh", cwd: "/" }),
        write: noop,
        resize: noop,
        kill: noop,
        onData: noop,
        onExit: noop,
        onNewRequest: noop,
      },
      remote: {
        list: vi.fn(async () => [
          {
            origin: "http://10.0.0.2:8787",
            host: "10.0.0.2:8787",
            url: "http://10.0.0.2:8787/#kx001",
            lastOpenedAt: "",
            open: true,
            name: "小明的 Hive",
            reportedAt: new Date().toISOString(),
            rooms: [
              {
                id: "kx001",
                name: "设计评审",
                unread: false,
                mention: false,
                attention: 0,
                running: 0,
                current: false,
                lastActivityAt: new Date(Date.now() - 60_000).toISOString(),
              },
            ],
          },
        ]),
        open: vi.fn(async () => true),
        remove: vi.fn(async () => true),
        onChange: noop,
        onJoinRequest: noop,
      },
    } as unknown as NonNullable<typeof window.superhiveDesktop>;
    try {
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const socket = FakeWebSocket.instances[0]!;
      act(() => socket.open());
      const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self],
          messages: [],
          latestSeq: 0,
        }),
      );
      const roomsPanel = screen.getByLabelText("房间列表");
      // 你的 Agent 写在读屏名字（和悬停）里，按名字排，只有不在线的才写状态
      const row = await within(roomsPanel).findByRole("button", {
        name: "# 设计评审，小明的 Hive（10.0.0.2:8787），你的 Agent：rd-bee（已离线）、rd-claude 在这个房间里",
      });
      const item = row.closest<HTMLElement>(".remote-room")!;
      expect(item.querySelector(".remote-agents")).toBeNull();
      expect(item.querySelector(".room-agents-away")?.getAttribute("aria-label")).toBe(
        "你带进来的 rd-bee 离线了，右键可以让它重新上线",
      );

      fireEvent.contextMenu(row, { clientX: 40, clientY: 80 });
      const menu = screen.getByRole("menu", { name: "# 设计评审" });
      const labels = within(menu)
        .getAllByRole("menuitem")
        .map((entry) => entry.textContent);
      // 你的 Agent 一段在「在新窗口打开」和「忘掉这个服务器…」中间，每项都写名字（菜单说的是房间，「让它离线」说不清是谁）
      expect(labels).toEqual([
        "在新窗口打开",
        "让 rd-bee 重新上线",
        "让 rd-bee 退出房间…",
        "让 rd-claude 离线",
        "让 rd-claude 退出房间…",
        "在设置里查看你的 Agent",
        "忘掉这个服务器…",
      ]);
      fireEvent.click(within(menu).getByRole("menuitem", { name: "让 rd-claude 离线" }));
      await waitFor(() =>
        expect(
          localApi.requests.some(
            (request) =>
              request.method === "POST" &&
              request.url.endsWith("/api/local/remote-joins/join-claude/stop"),
          ),
        ).toBe(true),
      );
      expect(await screen.findByText("rd-claude 已离线。")).toBeTruthy();
      // 马上重拉一次：rd-claude 也离线了，标记上写两个人
      await waitFor(() =>
        expect(item.querySelector(".room-agents-away")?.getAttribute("aria-label")).toBe(
          "你带进来的 rd-bee、rd-claude 离线了，右键可以让它们重新上线",
        ),
      );
      expect(item.querySelector(".room-agents-away-count")?.textContent).toBe("2");
    } finally {
      delete window.superhiveDesktop;
    }
  });

  it("桌面端里并进房间列表的别人的房间：右键菜单在新窗口打开、忘掉这个服务器；确认弹窗 Esc 后焦点回到这一行", async () => {
    localStorage.setItem("superhive.username", "Alice");
    const noop = () => () => undefined;
    const remote = {
      list: vi.fn(async () => [
        {
          origin: "http://10.0.0.2:8787",
          host: "10.0.0.2:8787",
          url: "http://10.0.0.2:8787/#kx001",
          lastOpenedAt: "",
          open: true,
          name: "小明的 Hive",
          reportedAt: new Date().toISOString(),
          rooms: [
            {
              id: "kx001",
              name: "设计评审",
              unread: false,
              mention: false,
              attention: 0,
              running: 0,
              current: false,
              lastActivityAt: new Date(Date.now() - 60_000).toISOString(),
            },
          ],
        },
      ]),
      open: vi.fn(async () => true),
      remove: vi.fn(async () => true),
      onChange: noop,
      onJoinRequest: noop,
    };
    window.superhiveDesktop = {
      version: 1,
      platform: "darwin",
      terminal: {
        create: async () => ({ id: "t", shell: "zsh", cwd: "/" }),
        write: noop,
        resize: noop,
        kill: noop,
        onData: noop,
        onExit: noop,
        onNewRequest: noop,
      },
      remote,
    } as unknown as NonNullable<typeof window.superhiveDesktop>;
    try {
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const socket = FakeWebSocket.instances[0]!;
      act(() => socket.open());
      const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self],
          messages: [],
          latestSeq: 0,
        }),
      );
      const roomsPanel = screen.getByLabelText("房间列表");
      const row = await within(roomsPanel).findByRole("button", { name: /^# 设计评审/ });
      // 名字右边只有 ↗ 图标：是谁的 Hive 在它的读屏名字和悬停里
      const tag = row.closest(".remote-room")?.querySelector(".room-item-remote");
      expect(tag?.textContent).toBe("");
      expect(tag?.getAttribute("aria-label")).toBe("小明的 Hive（10.0.0.2:8787）");
      row.focus();
      const openMenu = () => {
        fireEvent.contextMenu(row, { clientX: 40, clientY: 80 });
        return screen.getByRole("menu", { name: "# 设计评审" });
      };
      const menu = openMenu();
      expect(within(menu).getByRole("menuitem", { name: "在新窗口打开" })).toBeTruthy();
      expect(within(menu).getByRole("menuitem", { name: "忘掉这个服务器…" })).toBeTruthy();
      // 老版本桌面端不替别人的页面弹通知：没有通知开关
      expect(within(menu).queryByRole("menuitem", { name: /系统通知/ })).toBeNull();
      // 标为已读、置顶、管理这些是本机房间的，别人的房间不给
      expect(within(menu).queryByRole("menuitem", { name: "标为已读" })).toBeNull();
      expect(within(menu).queryByRole("menuitem", { name: "置顶" })).toBeNull();
      expect(within(menu).queryByRole("menuitem", { name: /管理房间/ })).toBeNull();
      fireEvent.click(within(menu).getByRole("menuitem", { name: "在新窗口打开" }));
      expect(screen.queryByRole("menu")).toBeNull();
      // 老版本桌面端没有 openWindow：照旧用 open（它开的本来就是单独的窗口）
      expect(remote.open).toHaveBeenCalledWith("http://10.0.0.2:8787/#kx001");

      // 忘掉：先问一句，收不回的操作焦点默认在「取消」上；Esc 关上后焦点回到这一行，桌面端没被叫去删
      fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "忘掉这个服务器…" }));
      const dialog = await screen.findByRole("alertdialog", { name: "忘掉 小明的 Hive？" });
      expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "取消" }));
      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(remote.remove).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(row);

      fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "忘掉这个服务器…" }));
      const again = await screen.findByRole("alertdialog");
      fireEvent.click(within(again).getByRole("button", { name: "忘掉" }));
      await waitFor(() => expect(remote.remove).toHaveBeenCalledWith("http://10.0.0.2:8787"));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    } finally {
      delete window.superhiveDesktop;
    }
  });

  it("桌面端替别人的页面弹通知：房间右键菜单里能关掉、再打开这台服务器的系统通知", async () => {
    localStorage.setItem("superhive.username", "Alice");
    const noop = () => () => undefined;
    let changed: ((servers: unknown[]) => void) | undefined;
    const server = (notify: boolean) => ({
      origin: "http://10.0.0.2:8787",
      host: "10.0.0.2:8787",
      url: "http://10.0.0.2:8787/#kx001",
      lastOpenedAt: "",
      open: true,
      window: false,
      name: "小明的 Hive",
      reportedAt: new Date().toISOString(),
      notify,
      rooms: [
        {
          id: "kx001",
          name: "设计评审",
          unread: false,
          mention: false,
          attention: 0,
          running: 0,
          current: false,
          lastActivityAt: new Date(Date.now() - 60_000).toISOString(),
        },
      ],
    });
    const remote = {
      list: vi.fn(async () => [server(true)]),
      open: vi.fn(async () => true),
      remove: vi.fn(async () => true),
      setNotify: vi.fn(async () => true),
      onChange: (listener: (servers: unknown[]) => void) => {
        changed = listener;
        return () => undefined;
      },
      onJoinRequest: noop,
    };
    window.superhiveDesktop = {
      version: 1,
      platform: "darwin",
      terminal: {
        create: async () => ({ id: "t", shell: "zsh", cwd: "/" }),
        write: noop,
        resize: noop,
        kill: noop,
        onData: noop,
        onExit: noop,
        onNewRequest: noop,
      },
      remote,
    } as unknown as NonNullable<typeof window.superhiveDesktop>;
    try {
      render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const socket = FakeWebSocket.instances[0]!;
      act(() => socket.open());
      const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self],
          messages: [],
          latestSeq: 0,
        }),
      );
      const roomsPanel = screen.getByLabelText("房间列表");
      const row = await within(roomsPanel).findByRole("button", { name: /^# 设计评审/ });
      fireEvent.contextMenu(row, { clientX: 40, clientY: 80 });
      fireEvent.click(
        within(screen.getByRole("menu", { name: "# 设计评审" })).getByRole("menuitem", {
          name: /^不再弹 小明的 Hive 的系统通知/,
        }),
      );
      expect(remote.setNotify).toHaveBeenLastCalledWith("http://10.0.0.2:8787", false);
      // 桌面端推来新的状态：菜单里换成「弹…」
      act(() => changed?.([server(false)]));
      fireEvent.contextMenu(row, { clientX: 40, clientY: 80 });
      fireEvent.click(
        within(screen.getByRole("menu", { name: "# 设计评审" })).getByRole("menuitem", {
          name: /^弹 小明的 Hive 的系统通知/,
        }),
      );
      expect(remote.setNotify).toHaveBeenLastCalledWith("http://10.0.0.2:8787", true);
    } finally {
      delete window.superhiveDesktop;
    }
  });

  it("新版桌面端：点别人的房间放在主窗口右边——左侧栏不动，本机对话区和底栏藏起来，本机房间不算当前；点本机房间切回来；对方顶栏的「收起左侧栏」切这边的左侧栏", async () => {
    localStorage.setItem("superhive.username", "Alice");
    const noop = () => () => undefined;
    const server = {
      origin: "http://10.0.0.2:8787",
      host: "10.0.0.2:8787",
      url: "http://10.0.0.2:8787/#kx001",
      lastOpenedAt: "",
      open: false,
      window: false,
      name: "小明的 Hive",
      reportedAt: new Date().toISOString(),
      rooms: [
        {
          id: "kx001",
          name: "设计评审",
          unread: false,
          mention: false,
          attention: 0,
          running: 0,
          current: false,
          lastActivityAt: new Date(Date.now() - 60_000).toISOString(),
        },
      ],
    };
    let changed: ((list: unknown) => void) | undefined;
    let sidebarToggle: (() => void) | undefined;
    const remote = {
      list: vi.fn(async () => [server]),
      open: vi.fn(async () => true),
      remove: vi.fn(async () => true),
      onChange: (listener: (list: unknown) => void) => {
        changed = listener;
        return () => undefined;
      },
      onJoinRequest: noop,
      show: vi.fn(async (target: unknown) => {
        // 主进程先推新的列表再回话
        changed?.([
          target
            ? { ...server, open: true, shown: true, shownRoom: "kx001" }
            : { ...server, open: true },
        ]);
        return target ? "embedded" : "local";
      }),
      frame: vi.fn(),
      openWindow: vi.fn(async () => true),
      onSidebarToggle: (listener: () => void) => {
        sidebarToggle = listener;
        return () => undefined;
      },
    };
    window.superhiveDesktop = {
      version: 1,
      platform: "darwin",
      terminal: {
        create: async () => ({ id: "t", shell: "zsh", cwd: "/" }),
        write: noop,
        resize: noop,
        kill: noop,
        onData: noop,
        onExit: noop,
        onNewRequest: noop,
      },
      remote,
    } as unknown as NonNullable<typeof window.superhiveDesktop>;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    try {
      const { container } = render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const socket = FakeWebSocket.instances[0]!;
      act(() => socket.open());
      const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self],
          messages: [],
          latestSeq: 0,
        }),
      );
      // 一打开就告诉桌面端：这一页能把别人的房间放在右边
      expect(remote.frame).toHaveBeenCalledWith(null);
      const roomsPanel = screen.getByLabelText("房间列表");
      const general = within(roomsPanel).getByRole("button", { name: /^# general/ });
      expect(general.getAttribute("aria-current")).toBe("true");
      const workspace = container.querySelector(".workspace")!;
      expect(workspace.classList.contains("remote-shown")).toBe(false);
      expect(container.querySelector(".status-bar")).not.toBeNull();

      const row = await within(roomsPanel).findByRole("button", { name: /^# 设计评审/ });
      await act(async () => {
        fireEvent.click(row);
      });
      expect(remote.show).toHaveBeenCalledWith({ origin: "http://10.0.0.2:8787", roomId: "kx001" });
      expect(remote.open).not.toHaveBeenCalled();
      expect(row.getAttribute("aria-current")).toBe("true");
      expect(general.getAttribute("aria-current")).toBe("false");
      expect(workspace.classList.contains("remote-shown")).toBe(true);
      // 右边那一块：读屏念的是谁的哪个房间；本机的对话区、右侧栏还在（藏起来），底栏藏起来
      expect(
        within(container as HTMLElement).getByRole("region", {
          name: "小明的 Hive 上的 # 设计评审",
        }),
      ).toBeTruthy();
      expect(container.querySelector("#main-content")).not.toBeNull();
      expect(container.querySelector(".status-bar")).toBeNull();
      expect(remote.frame).toHaveBeenLastCalledWith(
        expect.objectContaining({ roomsCollapsed: false, obscured: false }),
      );

      // 对方顶栏「收起左侧栏」：这边的左侧栏收起，记住
      act(() => sidebarToggle?.());
      expect(workspace.classList.contains("rooms-collapsed")).toBe(true);
      expect(localStorage.getItem("superhive.rooms-collapsed")).toBe("true");
      act(() => sidebarToggle?.());
      expect(workspace.classList.contains("rooms-collapsed")).toBe(false);

      // 点本机房间：切回本机
      await act(async () => {
        fireEvent.click(general);
      });
      expect(remote.show).toHaveBeenLastCalledWith(null);
      expect(general.getAttribute("aria-current")).toBe("true");
      expect(row.getAttribute("aria-current")).toBe("false");
      expect(workspace.classList.contains("remote-shown")).toBe(false);
      expect(container.querySelector(".status-bar")).not.toBeNull();
      // 那一块卸掉时告诉桌面端
      expect(remote.frame).toHaveBeenLastCalledWith(null);

      // 右键「在新窗口打开」：新版桌面端走 openWindow
      fireEvent.contextMenu(row, { clientX: 40, clientY: 80 });
      fireEvent.click(screen.getByRole("menuitem", { name: "在新窗口打开" }));
      expect(remote.openWindow).toHaveBeenCalledWith("http://10.0.0.2:8787/#kx001");
    } finally {
      delete window.superhiveDesktop;
    }
  });

  it("新版桌面端右边放着别人的房间：右下角的任务提醒盖到对方页面上面（挪进桌面端开的那一页）；点一条本机房间的提醒切回本机、跳到那次任务的回复", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    const noop = () => () => undefined;
    const server = {
      origin: "http://10.0.0.2:8787",
      host: "10.0.0.2:8787",
      url: "http://10.0.0.2:8787/#kx001",
      lastOpenedAt: "",
      open: false,
      window: false,
      name: "小明的 Hive",
      reportedAt: new Date().toISOString(),
      rooms: [
        {
          id: "kx001",
          name: "设计评审",
          unread: false,
          mention: false,
          attention: 0,
          running: 0,
          current: false,
          lastActivityAt: new Date(Date.now() - 60_000).toISOString(),
        },
      ],
    };
    let changed: ((list: unknown) => void) | undefined;
    const remote = {
      list: vi.fn(async () => [server]),
      open: vi.fn(async () => true),
      remove: vi.fn(async () => true),
      onChange: (listener: (list: unknown) => void) => {
        changed = listener;
        return () => undefined;
      },
      onJoinRequest: noop,
      show: vi.fn(async (target: unknown) => {
        changed?.([
          target
            ? { ...server, open: true, shown: true, shownRoom: "kx001" }
            : { ...server, open: true },
        ]);
        return target ? "embedded" : "local";
      }),
      frame: vi.fn(),
      dock: vi.fn(),
      openWindow: vi.fn(async () => true),
      onSidebarToggle: noop,
    };
    window.superhiveDesktop = {
      version: 1,
      platform: "darwin",
      terminal: {
        create: async () => ({ id: "t", shell: "zsh", cwd: "/" }),
        write: noop,
        resize: noop,
        kill: noop,
        onData: noop,
        onExit: noop,
        onNewRequest: noop,
      },
      remote,
    } as unknown as NonNullable<typeof window.superhiveDesktop>;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    // 桌面端开的那一页：jsdom 里用一个同源的 iframe 代替
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    const popup = frame.contentWindow!;
    const open = vi.spyOn(window, "open").mockImplementation(() => popup);
    const now = new Date().toISOString();
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    const helper = participant("00000000-0000-4000-8000-000000000002", "helper", "agent");
    const messageBase = {
      roomId: "general",
      traceId: "00000000-0000-4000-8000-000000000011",
      hopCount: 0,
      createdAt: now,
    };
    const trigger = {
      ...messageBase,
      id: "00000000-0000-4000-8000-000000000010",
      seq: 1,
      senderId: self.id,
      senderName: "Alice",
      senderType: "human" as const,
      mentions: ["helper"],
      content: "@helper 把测试补上",
    };
    const reply = {
      ...messageBase,
      id: "00000000-0000-4000-8000-000000000020",
      seq: 2,
      senderId: helper.id,
      senderName: "helper",
      senderType: "agent" as const,
      mentions: [] as string[],
      content: "测试补好了",
    };
    const running = {
      id: "00000000-0000-4000-8000-0000000000a1",
      roomId: "general",
      messageId: trigger.id,
      agentId: helper.id,
      agentName: "helper",
      requesterName: "Alice",
      requesterType: "human" as const,
      status: "running" as const,
      attempts: 1,
      createdAt: now,
      updatedAt: now,
    };
    crossRoom.invocations = [running as Invocation];
    try {
      const { container } = render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const socket = FakeWebSocket.instances[0]!;
      act(() => socket.open());
      act(() =>
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self, helper],
          messages: [trigger, reply],
          invocations: [running],
          latestSeq: 2,
        }),
      );
      const roomsPanel = screen.getByLabelText("房间列表");
      const general = within(roomsPanel).getByRole("button", { name: /^# general/ });
      const row = await within(roomsPanel).findByRole("button", { name: /^# 设计评审/ });
      // 右边是本机房间：那一列在本机页面里，不开那一页
      expect(container.querySelector(".corner-dock-anchor > .corner-dock")).not.toBeNull();
      expect(open).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.click(row);
      });
      const workspace = container.querySelector(".workspace")!;
      expect(workspace.classList.contains("remote-shown")).toBe(true);
      expect(open).toHaveBeenCalledWith("about:blank", "superhive-corner-dock");
      const overlay = popup.document;
      // 整列挪进那一页，本机页面里只留原位那个看不见的空列；不再挪到左下角的侧栏上
      const dock = overlay.body.querySelector(".corner-dock")!;
      expect(dock.className).toBe("corner-dock");
      expect(container.querySelector(".corner-dock.beside-remote")).toBeNull();
      expect(container.querySelector(".corner-dock-ghost")).not.toBeNull();
      expect(remote.dock).toHaveBeenCalled();

      // 本机这个房间的任务做完了：提醒出在那一页里（右下角、盖在对方页面上面）
      act(() =>
        socket.serverEvent({
          type: "invocation.updated",
          invocation: {
            ...running,
            status: "completed",
            replyMessageId: reply.id,
            finishedAt: new Date().toISOString(),
            updatedAt: new Date(Date.now() + 1000).toISOString(),
          },
        }),
      );
      const toasts = within(overlay.body as unknown as HTMLElement).getByRole("region", {
        name: "任务提醒",
      });
      expect(screen.queryByRole("region", { name: "任务提醒" })).toBeNull();
      const toast = within(toasts).getByRole("button", { name: /helper 做完了/ });
      vi.mocked(Element.prototype.scrollIntoView).mockClear();

      // 点它：切回本机房间（告诉桌面端），那一列挪回本机页面，滚到那次任务的回复
      await act(async () => {
        fireEvent.click(toast);
      });
      expect(remote.show).toHaveBeenLastCalledWith(null);
      await waitFor(() => expect(workspace.classList.contains("remote-shown")).toBe(false));
      expect(general.getAttribute("aria-current")).toBe("true");
      expect(remote.dock).toHaveBeenLastCalledWith(null);
      expect(overlay.body.querySelector(".corner-dock")).toBeNull();
      expect(container.querySelector(".corner-dock-anchor > .corner-dock")).toBe(dock);
      const shadowRoot = document.querySelector(".message-list")!.shadowRoot!;
      await waitFor(() =>
        expect(
          shadowRoot
            .querySelector(`[data-message-id="${reply.id}"]`)
            ?.classList.contains("highlighted"),
        ).toBe(true),
      );
      expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
      expect(within(toasts).queryByText("helper 做完了")).toBeNull();
    } finally {
      frame.remove();
      delete window.superhiveDesktop;
    }
  });

  it("嵌在别人的桌面端主窗口里：不画自己的左侧栏，顶栏「收起左侧栏」告诉那边、按下的样子和深浅色跟那边", async () => {
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.theme", "light");
    resetEmbedModeForTest("mac");
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    (window as { __superhiveHost?: unknown }).__superhiveHost = {
      insetLeft: 0,
      insetRight: 0,
      roomsCollapsed: false,
      theme: "dark",
    };
    try {
      const { container } = render(<App />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      // 这一页的左侧栏收起（样式里整个不画），对话区占满
      expect(container.querySelector(".workspace")?.classList.contains("rooms-collapsed")).toBe(
        true,
      );
      expect(document.documentElement.dataset.theme).toBe("dark");
      const toggle = screen.getByRole("button", { name: "隐藏房间列表" });
      expect(toggle.classList.contains("host-rooms")).toBe(true);
      expect(toggle.getAttribute("aria-pressed")).toBe("true");
      // 这一页自己的房间抽屉按钮不出
      expect(screen.queryByRole("button", { name: "打开房间列表" })).toBeNull();
      fireEvent.click(toggle);
      expect(debug).toHaveBeenCalledWith(expect.stringMatching(/"kind":"sidebar"/));
      // 只是告诉那边，不改这一页存着的设置
      expect(localStorage.getItem("superhive.rooms-collapsed")).toBeNull();
      // 那边收起了左侧栏、换成浅色：跟着
      act(() => {
        window.dispatchEvent(
          new CustomEvent("superhive:host", {
            detail: { insetLeft: 78, insetRight: 0, roomsCollapsed: true, theme: "light" },
          }),
        );
      });
      expect(
        screen.getByRole("button", { name: "显示房间列表" }).getAttribute("aria-pressed"),
      ).toBe("false");
      expect(document.documentElement.dataset.theme).toBe("light");
      expect(document.documentElement.style.getPropertyValue("--titlebar-inset-left")).toBe("78px");
    } finally {
      debug.mockRestore();
      resetEmbedModeForTest();
      delete (window as { __superhiveHost?: unknown }).__superhiveHost;
      document.documentElement.style.removeProperty("--titlebar-inset-left");
      document.documentElement.style.removeProperty("--titlebar-inset-right");
    }
  });

  it("嵌在别人的桌面端里、桌面端接着「带入我的 Agent」：点了告诉桌面端（不带令牌），这一页不弹自己的对话框；不接着时照旧弹", async () => {
    resetEmbedModeForTest("mac");
    // 访客页面：meta 里没有房主的 joinToken
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith("/api/meta")
          ? Promise.resolve(
              jsonResponse({
                name: "SuperHive",
                roomId: "general",
                httpUrl: "http://localhost:8787",
                wsUrl: "ws://localhost:8787/ws",
                mcpUrl: "http://localhost:8787/mcp",
              }),
            )
          : originalFetch(input, init),
      ),
    );
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const host = { insetLeft: 0, insetRight: 0, roomsCollapsed: false, theme: "dark" };
    (window as { __superhiveHost?: unknown }).__superhiveHost = { ...host, bringAgent: true };
    const guest = {
      role: "guest",
      token: "hvs_guest_secret",
      username: "alice",
      roomId: "general",
      expiresAt: null,
      allowAgents: true,
      showTrace: true,
    } as unknown as GuestAccess;
    try {
      render(<App guest={guest} />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const self = participant("00000000-0000-4000-8000-000000000001", "alice", "human");
      act(() => {
        const socket = FakeWebSocket.instances[0]!;
        socket.open();
        socket.serverEvent({
          type: "room.snapshot",
          self,
          participants: [self],
          messages: [],
          latestSeq: 0,
        });
      });
      fireEvent.click(await screen.findByRole("button", { name: /带入我的 Agent/ }));
      const sent = debug.mock.calls
        .map(([line]) => String(line))
        .find((line) => line.includes('"kind":"agent"'));
      expect(sent).toBeDefined();
      const payload = JSON.parse(sent!.replace(/^\[superhive-rooms\] /, "")) as object;
      expect(payload).toMatchObject({
        kind: "agent",
        roomId: "general",
        username: "alice",
        expiresAt: null,
      });
      // 只有房间、房间名、名字、期限这几样
      expect(
        Object.keys(payload).every((key) =>
          ["kind", "roomId", "roomName", "username", "expiresAt"].includes(key),
        ),
      ).toBe(true);
      // 访客令牌不往外给
      expect(sent).not.toContain("hvs_guest_secret");
      expect(screen.queryByRole("dialog", { name: "带入我的 Agent" })).toBeNull();

      // 桌面端不再接着（本机页面刷新中、老网页）：照旧弹这一页自己的对话框
      act(() => {
        window.dispatchEvent(
          new CustomEvent("superhive:host", { detail: { ...host, bringAgent: false } }),
        );
      });
      debug.mockClear();
      fireEvent.click(screen.getByRole("button", { name: /带入我的 Agent/ }));
      expect(await screen.findByRole("dialog", { name: "带入我的 Agent" })).toBeTruthy();
      expect(debug.mock.calls.some(([line]) => String(line).includes('"kind":"agent"'))).toBe(
        false,
      );
    } finally {
      debug.mockRestore();
      resetEmbedModeForTest();
      delete (window as { __superhiveHost?: unknown }).__superhiveHost;
      document.documentElement.style.removeProperty("--titlebar-inset-left");
      document.documentElement.style.removeProperty("--titlebar-inset-right");
    }
  });

  it("npm、开发模式在设置 → 设备里填对外访问地址：马上重取 meta 和候选地址，开发时邀请链接直接用它", async () => {
    const user = userEvent.setup();
    localStorage.setItem("superhive.username", "Alice");
    localStorage.setItem("superhive.notify-prompt-dismissed", "true");
    localApi.enabled = true;
    let publicUrl: string | undefined;
    let metaFetches = 0;
    let shareFetches = 0;
    const puts: unknown[] = [];
    const original = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/local/public-url")) {
          if (init?.method === "PUT") {
            const body = JSON.parse(String(init.body)) as { url: string };
            puts.push(body);
            publicUrl = body.url || undefined;
          }
          return jsonResponse(publicUrl ? { url: publicUrl } : {});
        }
        if (url.includes("/api/share-urls")) {
          shareFetches += 1;
          const lan = { kind: "lan", url: "http://10.0.0.8:8787" };
          return jsonResponse({
            urls: publicUrl ? [{ kind: "public", url: publicUrl }, lan] : [lan],
          });
        }
        if (url.includes("/api/meta")) {
          metaFetches += 1;
          const httpUrl = publicUrl ?? "http://10.0.0.8:8787";
          return jsonResponse({
            name: "SuperHive",
            roomId: "general",
            httpUrl,
            wsUrl: `${httpUrl.replace("http", "ws")}/ws`,
            mcpUrl: `${httpUrl}/mcp`,
            joinToken: "test-token",
            agentCommand: `npx --yes superhive@latest join --server ${httpUrl} --name my-agent --token test-token`,
          });
        }
        return original(input, init);
      }),
    );
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    const self = participant("00000000-0000-4000-8000-000000000001", "Alice", "human");
    act(() =>
      socket.serverEvent({
        type: "room.snapshot",
        self,
        participants: [self],
        messages: [],
        latestSeq: 0,
      }),
    );

    await user.click(screen.getByRole("button", { name: "设置" }));
    const settingsDialog = screen.getByRole("dialog", { name: "偏好设置" });
    await user.click(await within(settingsDialog).findByRole("tab", { name: /^设备/ }));
    // 不是桌面端：没有局域网开关，只有这一个输入框
    expect(within(settingsDialog).queryByRole("switch", { name: /允许局域网设备访问/ })).toBeNull();
    const input = await within(settingsDialog).findByRole("textbox", { name: "对外访问地址" });
    const metaBefore = metaFetches;
    const shareBefore = shareFetches;
    await user.type(input, "https://rd-mac.tail1234.ts.net/{Enter}");
    expect(puts).toEqual([{ url: "https://rd-mac.tail1234.ts.net" }]);
    await waitFor(() => expect(metaFetches).toBe(metaBefore + 1));
    await waitFor(() => expect(shareFetches).toBeGreaterThan(shareBefore));
    // 开发模式（jsdom 里 DEV 为 true）提醒先打包网页
    expect(
      await within(settingsDialog).findByText(/对外地址打开的是 8787 上打包好的网页/),
    ).toBeTruthy();
    await user.keyboard("{Escape}");

    // 邀请：对外地址成了默认；开发时也原样用它，不换成 Vite 的端口
    const membersPanel = screen.getByLabelText("成员列表");
    await user.click(within(membersPanel).getByRole("button", { name: /邀请成员/ }));
    const inviteDialog = await screen.findByRole("dialog", { name: /邀请成员/ });
    expect(
      within(inviteDialog).getByRole("radio", { name: "对外地址" }).getAttribute("aria-checked"),
    ).toBe("true");
    await user.click(within(inviteDialog).getByRole("button", { name: "生成并复制链接" }));
    expect(await within(inviteDialog).findByText(/^已复制邀请链接 · /)).toBeTruthy();
    expect(await navigator.clipboard.readText()).toBe(
      "https://rd-mac.tail1234.ts.net/#general?invite=hvi_test",
    );
  });
});
