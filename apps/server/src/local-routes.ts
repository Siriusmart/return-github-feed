import {
  registerPluginLocalRoutes,
  type PluginMarketService,
  type PluginRegistry,
} from "./plugins.js";
import {
  CLAUDE_COMPACT_WINDOW_DEFAULT,
  canOpenWithDefaultApp,
  isGoogleAgent,
  serverText,
  zhText,
  type ServerText,
} from "@superhive/protocol";
import { errorText, hiveErrorBody } from "./texts.js";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  agentRoomScopeSchema,
  agentJoinsRoom,
  type AgentRoomScope,
  type LocalAgent,
  removeAgentMemberRequestSchema,
  type RemoveAgentMemberRequest,
  withAgentRoom,
  createLocalAgentRequestSchema,
  launchModelsRequestSchema,
  localAgentAutoUpdateSchema,
  localAgentProviderSchema,
  repairWorktreeRequestSchema,
  discardWorktreeRequestSchema,
  cleanupWorktreesRequestSchema,
  manualWorktreeListRequestSchema,
  manualWorktreePreviewRequestSchema,
  type ManualWorktreeContext,
  type ManualWorktreeListRequest,
  removeManualWorktreeRequestSchema,
  type CleanupWorktreesRequest,
  restartLocalAgentRequestSchema,
  updateLocalAgentSettingsRequestSchema,
  updateRemoteAgentSettingsRequestSchema,
  renameLocalAgentRequestSchema,
  keepAwakeSettingsSchema,
  networkProxySettingsSchema,
  updatePublicUrlRequestSchema,
  type PublicUrlState,
  type NetworkProxySettings,
  type NetworkProxyState,
  type KeepAwakeSettings,
  type KeepAwakeState,
  type LocalAgentModelsResponse,
  type LocalSessionResponse,
  type RemoteAgentState,
  resumeCommand,
  roomClearRequestSchema,
  roomIdSchema,
  roomDeleteRequestSchema,
  roomAttachmentQuotaRequestSchema,
  roomAttachmentRollingRequestSchema,
  roomAttachmentDismissRequestSchema,
  type RoomAttachmentSpace,
  roomAttachmentPreviewRequestSchema,
  roomAttachmentPruneRequestSchema,
  type RoomAttachmentPreview,
  type RoomAttachmentPruneRequest,
  type RoomAttachmentPruneScope,
  expectedRoomSchema,
  roomPruneRequestSchema,
  updateRoomRetentionRequestSchema,
  type DataUsage,
  type RoomPrunePreview,
  type RoomPruneResult,
  type RoomRetention,
  type RoomStorage,
  type RoomDeletePreview,
  type RoomDeleteRequest,
  type RoomDeleteResponse,
  type RoomClearOptions,
  runtimeCredentialFieldSchema,
  runtimeCredentialProviderSchema,
  type RuntimeCredentialField,
  type RuntimeCredentialProvider,
  type SlowOperationsResponse,
  incidentActionRequestSchema,
  ruleProposalDecisionRequestSchema,
  updateIncidentSettingsRequestSchema,
  type Incident,
  type IncidentActionRequest,
  type IncidentSettings,
  type IncidentsResponse,
  type RuleProposal,
  type RuleProposalDecisionRequest,
  type UpdateIncidentSettingsRequest,
  updateRuntimeCredentialsRequestSchema,
  newSessionLocalAgentRequestSchema,
  roomSessionScopeSchema,
} from "@superhive/protocol";
import QRCode from "qrcode";
import { HiveError } from "./database.js";
import { registerIncidentSecret } from "./incidents.js";
import { ProxySettingsError } from "./network-proxy.js";
import { PublicUrlError } from "./public-url-setting.js";
import { registerMobileAdmin, type MobileAdmin } from "./mobile-devices.js";
import type { OwnerDevice } from "./owner-devices.js";
import {
  LOCAL_COOKIE_NAME,
  OWNER_HEADER,
  checkLocalOwnerRequest,
  checkLocalRequest,
  constantTimeEqual,
  cookieValue,
  type LocalCheck,
} from "./local-access.js";
import { registerAgentTunnelRoutes } from "./agent-tunnel-routes.js";
import type { AgentTunnelManager } from "./agent-tunnels.js";
import { listDirectories, listDrives } from "./local-directories.js";
import { renderImMessage, type ImMessage } from "./im/im-texts.js";
import { openTerminal, openWithDefaultApp, revealInFolder } from "./open-terminal.js";
import type { RuntimeLoginSpawner } from "./runtime-login.js";
import { placeNamedCopy } from "./attachment-open.js";
import type { LocalAgentSupervisor } from "./local-agents.js";
import type { RuntimeCredentialStore } from "./runtime-credentials.js";
import type { McpHealthPersistence } from "./mcp-health.js";
import type { RuntimeProfileStore } from "./runtime-profiles.js";
import { registerRuntimeConfigRoutes } from "./runtime-config-routes.js";
import { RUNTIME_LABELS } from "./runtime-skills.js";
import type { SkillMarket } from "./skill-market.js";
import { RuntimeConfigStore } from "./runtime-config.js";
import type { AgentCliManager } from "./agent-clis.js";
import { registerAgentCliRoutes } from "./agent-cli-routes.js";
import { registerNpmUpdateRoutes } from "./npm-update-routes.js";
import type { NpmUpdates } from "./npm-updates.js";
import { registerRemoteJoinRoutes, type RunJoinCli } from "./remote-join-routes.js";
import { registerGuestRoomsRoutes, type GuestRoomsRouteHooks } from "./guest-rooms-routes.js";
import type { GuestRooms } from "./guest-rooms.js";
import { registerRemoteRoutes, type RemoteRoutesOptions } from "./remote/relay-routes.js";
import { registerTelemetryRoutes } from "./telemetry-routes.js";
import type { Telemetry } from "./telemetry.js";

/**
 * 本机 Agent 的 HTTP 接口（管理 Hive Server 所在电脑）。请求方必须是下面两种之一：
 * 1. 本机房主：来自 Server 所在电脑（网络层校验 + 启动时生成并写入 local-secret 的本机密钥，
 *    经 HttpOnly/SameSite=Strict 的 cookie 或 X-Hive-Owner 请求头传入；--trust-loopback 时可仅靠网络层）；
 * 2. 房主设备：凭房主凭据（房主密码、接入令牌、本机扫码、飞书卡片）登录的其他设备，
 *    Authorization 携带有效的设备令牌（hod_）。令牌放在请求头里，跨站页面带不上；可以单独退出。
 * 房主凭据登录的设备就是房主，和本机同等：启动 Agent、改设置、完全权限、运行时配置都直接可用，
 * 不用另外申请或批准（房主本来就能让完全权限的 Agent 在这台电脑上跑命令，多一道批准挡不住什么）。
 * 设备上的操作照旧记审计日志，会起进程、改设置、取走密钥或总令牌原文的推到房主 IM（不带值）。
 * 总令牌原文（join token）不直接算：网页会先拿它换成设备令牌（/api/owner-token/login）。访客更不算。
 *
 * 只有一类只限本机（level=here）：会在这台电脑的屏幕上弹窗口的（开终端、在访达中显示、用本机应用打开），
 * 在别的设备上点了也看不到。
 */

const ERROR_STATUS: Record<string, number> = {
  LOCAL_AGENT_NOT_FOUND: 404,
  LOCAL_AGENT_NAME_TAKEN: 409,
  LOCAL_AGENT_CWD_REQUIRED: 400,
  LOCAL_AGENT_CWD_INVALID: 400,
  LOCAL_DIRECTORY_INVALID: 400,
  LOCAL_DIRECTORY_NOT_FOUND: 404,
  ROOM_NOT_FOUND: 404,
  ROOM_CHANGED: 409,
  AGENT_ROOM_BUSY: 409,
  ROOM_SCOPE_INVALID: 400,
  ROOM_PROTECTED: 409,
  ROOM_LAST: 409,
  ROOM_DELETE_CONFIRM: 400,
  ROOM_PRUNE_BUSY: 409,
  ATTACHMENT_QUOTA_BELOW_USAGE: 409,
  ATTACHMENT_PREVIEW_CHANGED: 409,
  ATTACHMENT_NOTICE_CHANGED: 409,
  ATTACHMENT_RANGE_INVALID: 400,
  STORAGE_COMPACT_SPACE: 409,
  STORAGE_COMPACT_FAILED: 500,
  NOT_A_MEMBER: 403,
  WHITEBOARD_CONFLICT: 409,
  WHITEBOARD_PROTECTED: 409,
  LOCAL_AGENT_MCP_UNSUPPORTED: 400,
  LOCAL_AGENT_EFFORT_UNSUPPORTED: 400,
  LOCAL_AGENT_CONTEXT_UNSUPPORTED: 400,
  RUNTIME_PROFILE_NOT_FOUND: 404,
  RUNTIME_PROFILE_UNAVAILABLE: 400,
  RUNTIME_PROFILE_CONFLICT: 409,
  RUNTIME_PROFILE_INVALID: 400,
  LOCAL_AGENT_MCP_LIST_FAILED: 502,
  LOCAL_AGENT_BUSY: 409,
  LOCAL_AGENT_CONFIG_CHANGED: 409,
  LOCAL_AGENT_MODEL_CHANGED: 409,
  RUNTIME_CREDENTIALS_NOT_EDITABLE: 409,
  RUNTIME_CREDENTIALS_UNREADABLE: 409,
  RUNTIME_CREDENTIALS_WRITE_FAILED: 500,
  WORKTREE_UNREGISTERED: 404,
  INCIDENT_NOT_FOUND: 404,
  INCIDENT_NOT_DISPATCHABLE: 409,
  INCIDENT_MEMBER_MISSING: 409,
  RULE_PROPOSAL_NOT_FOUND: 404,
  RULE_PROPOSAL_DECIDED: 409,
  MEMBER_NOT_FOUND: 404,
  REMOTE_AGENT_GUEST: 403,
  REMOTE_AGENT_LOCAL: 400,
  REMOTE_AGENT_BRIDGE_OUTDATED: 409,
  REMOTE_AGENT_OFFLINE: 409,
  REMOTE_AGENT_MODELS_FAILED: 502,
  AGENT_NEW_SESSION_OFFLINE: 409,
  AGENT_NEW_SESSION_OUTDATED: 409,
  AGENT_NEW_SESSION_NO_REPLY: 504,
};

export type LocalCaller = { kind: "local" } | { kind: "device"; id: string; name: string };

/** 写进审计日志的「谁删的」 */
function ownerLabel(caller: LocalCaller): string {
  return caller.kind === "device" ? `${caller.name}（房主设备）` : "本机房主";
}

/** owner：本机房主或房主设备；here：会在这台电脑屏幕上弹窗口，只限本机 */
type Level = "owner" | "here";

export type LocalRoomActions = {
  members?: {
    canRemove?(agent: LocalAgent, expected: RemoveAgentMemberRequest): boolean;
    changeScope?(name: string, scope: AgentRoomScope): void;
    removedAgents(): import("@superhive/protocol").RemovedLocalAgent[];
    requireRemoved(id: string, name?: string, roomId?: string): void;
    identityOwner(roomId: string, name: string): string;
    hide(id: string): void;
    /** 本机 Agent 删掉之后：它所在房间里自动设的主 Agent 顺延 */
    agentRemoved?(name: string): void | Promise<void>;
    /** 本机 Agent 的头像或模型改了：重新下发它在各房间的成员信息 */
    agentAppearanceChanged?(name: string): void;
  };
  worktrees?: {
    list: (roomId: string, options?: { fresh?: boolean }) => Promise<unknown>;
    notice?: (roomId: string) => unknown;
    cleanup: (roomId: string, input: CleanupWorktreesRequest) => Promise<unknown>;
    /** 已合入但留有忽略文件的任务目录：清理前给房主看的文件清单 */
    leftovers?: (roomId: string, id: string) => Promise<unknown>;
    /** 仓库里不是 Hive 建的工作树：列出、删前预览、确认后删 */
    manual?: (roomId: string, input: ManualWorktreeListRequest) => Promise<unknown>;
    manualPreview?: (
      roomId: string,
      path: string,
      context: ManualWorktreeContext,
    ) => Promise<unknown>;
    removeManual?: (
      roomId: string,
      input: { path: string; confirmation: string; by: string },
    ) => Promise<{ branch?: string }>;
    configure: (roomId: string, autoCleanup: boolean, expectedCreatedAt?: string) => void;
    request: (roomId: string, batchId: string) => boolean;
    /** 被换了分支的任务目录：切回登记分支，或按当前分支重新登记 */
    repair?: (roomId: string, id: string, action: "restore" | "adopt") => Promise<unknown>;
    /** 尚未合入的任务线丢弃前要给房主看的提交 */
    discardPreview?: (roomId: string, id: string) => Promise<unknown>;
    /** 房主确认后丢弃尚未合入的任务线；by 写进审计日志 */
    discard?: (
      roomId: string,
      id: string,
      input: {
        headCommit: string;
        by: string;
        legacyCheckout?: string | undefined;
        confirmation?: string | undefined;
        leftovers?: string | undefined;
      },
    ) => Promise<{ branch: string; discarded: string[] }>;
  };
  /** 本机房主校验（含本机密钥校验，或 --trust-loopback）；默认 checkLocalOwnerRequest */
  isLocal?: (request: FastifyRequest) => LocalCheck;
  /** 仅网络层本机校验（回环/本机网卡、无代理头、本机 Host、非跨站 Origin） */
  isLocalNetwork?: (request: FastifyRequest) => LocalCheck;
  /** 持久化本机密钥（<dataDir>/local-secret），只用于校验本机凭证与 /api/local/exchange，不通过 /api/local/session 下发给前端 JS */
  localSecret?: string;
  /** 时钟（测试限流用） */
  now?: () => number;
  clearRoom: (
    roomId: string,
    username: string,
    options: RoomClearOptions,
  ) => { messages: number; invocations: number };
  /** 彻底删除房间，不用先归档（见 app.ts 的 deleteRoom）；via 是谁在操作（本机 / 哪台设备），写进删除日志 */
  deleteRoom?: (
    roomId: string,
    input: RoomDeleteRequest & { via: string },
  ) => Promise<RoomDeleteResponse["deleted"]>;
  roomDeletePreview?: (roomId: string, expectedCreatedAt?: string) => Promise<RoomDeletePreview>;
  /** 消息保留、手动删除旧消息、占用多大（见 room-retention.ts） */
  storage?: {
    /** 房间设置打开以后，同 ID 的房间被删掉重建：不看也不改新房间（ROOM_CHANGED）。不带创建时间的旧客户端不查 */
    checkRoom(roomId: string, expectedCreatedAt?: string): void;
    room(roomId: string): RoomStorage;
    setAttachmentQuota(roomId: string, quotaBytes: number | null): RoomStorage;
    setAttachmentRolling(roomId: string, enabled: boolean): RoomStorage;
    dismissAttachmentNotice(roomId: string, id: string): RoomAttachmentSpace;
    previewAttachments(roomId: string, scope: RoomAttachmentPruneScope): RoomAttachmentPreview;
    pruneAttachments(
      roomId: string,
      input: RoomAttachmentPruneRequest,
    ): { count: number; storage: RoomStorage };
    /** null 回到默认；改短了马上按新设置删一次 */
    setRetention(roomId: string, retention: RoomRetention | null): RoomStorage;
    prunePreview(
      roomId: string,
      input: { days: number; scope: RoomRetention["scope"] },
    ): Promise<RoomPrunePreview>;
    prune(
      roomId: string,
      input: {
        username: string;
        days: number;
        scope: RoomRetention["scope"];
        before?: string | undefined;
      },
    ): Promise<RoomPruneResult>;
    /** 数据目录里数据库、附件、日志各多大 */
    dataUsage(): Promise<DataUsage>;
    /** 老库手动整理（VACUUM），返回整理后的用量 */
    compact(): Promise<DataUsage>;
  };
  mobile?: MobileAdmin;
  /** 房主在其他设备上的登录 */
  ownerDevices?: {
    list(): OwnerDevice[];
    revoke(id: string): boolean;
    revokeAll(except?: string): string[];
    pair(): { ticket: string; expiresAt: string };
    webBase(): string | undefined;
    joinToken(): string;
    /** 设备令牌对应的设备；无效、已退出、超期或闲置过久时为 undefined */
    resolve(token: string): OwnerDevice | undefined;
  };
  /** 房主密码（云服务器上从任何地址登录用）：查看、修改、去掉 */
  ownerPassword?: {
    status(): { set: boolean; updatedAt?: string };
    /** 核对密码（共用登录的失败退避）；不对、被限流时已回复，返回 false */
    check(password: unknown, request: FastifyRequest, reply: FastifyReply): Promise<boolean>;
    /** 新密码不合格时已回复 400，返回 false */
    acceptable(password: unknown, reply: FastifyReply): boolean;
    set(password: string): Promise<void>;
    clear(): void;
    /** 退出用密码登录的设备（except 是发起操作的这台），返回退出了几台 */
    signOutPasswordDevices(except?: string): number;
  };
  /** 房主设备上做了会在这台电脑上起进程、改设置的操作：推到房主 IM，便于发现设备被盗用 */
  notifyOwner?: (text: ImMessage) => void;
  /** Agent 在某个房间当前的 Provider 会话（Bridge 上报）；busy：这一轮还在执行 */
  agentSession?: (
    roomId: string,
    agentName: string,
    sessionScope?: string,
  ) => { sessionId: string; cwd: string; busy: boolean } | undefined;
  /**
   * 房主给本机 Agent 在这个房间里换新会话：丢掉它当前的会话，下一轮带完整上下文从新会话开始，聊天记录不动。
   * 不下线、不重启进程；queued 表示它手上有任务、做完再换。它不在线、还在用不认这条消息的旧版程序、
   * 没回应时抛 HiveError（AGENT_NEW_SESSION_*）
   */
  newAgentSession?: (
    roomId: string,
    agentName: string,
    sessionScope?: string,
  ) => Promise<{ queued: boolean; scoped?: boolean }>;
  /** 在这台电脑上开终端执行命令；测试里替换掉 */
  openTerminal?: (command: string) => Promise<void>;
  spawnRuntimeLogin?: RuntimeLoginSpawner;
  runtimeLoginTimeoutMs?: number;
  runtimeLoginGraceMs?: number;
  /** 房间工作区（或它的 worktree）里一个文件的真实路径；路径校验与只读浏览接口相同 */
  workspaceFile?: (roomId: string, source: string, path: string) => Promise<string>;
  /** 房间绑定的工作区目录（桌面端选附件时用作对话框起始目录）；房间不存在时抛 HiveError，没绑定时为 undefined */
  roomWorkspace?: (roomId: string) => string | undefined;
  /** 在文件管理器里选中文件；测试里替换掉 */
  revealInFolder?: (file: string) => Promise<void>;
  /** 用系统默认应用打开文件；测试里替换掉 */
  openWithDefaultApp?: (file: string) => Promise<void>;
  /** 房间里随消息发出、没撤回的附件；不在这个房间、还没发出或已撤回时抛 HiveError */
  roomAttachment?: (
    roomId: string,
    attachmentId: string,
  ) => { name: string; filePath: string; size: number; sha256: string };
  /** 附件按原文件名放副本的目录（<dir>/<roomId>/），本机打开和在访达中显示都用这份 */
  attachmentFilesDir?: string;
  /** 运行时（Claude Code、Codex）全局配置里的接口地址和密钥 */
  runtimeCredentials?: RuntimeCredentialStore;
  /** 运行时的多套供应商与官方订阅切换 */
  runtimeProfiles?: RuntimeProfileStore;
  /** MCP 测试结果存在哪（Server 的小设置），重启后状态栏角标还在 */
  mcpHealth?: McpHealthPersistence;
  /** 从网上搜索、下载 skill；省略用真实网络（测试注入替身） */
  skillMarket?: SkillMarket;
  /** 本机装的 Agent CLI：检测版本与一键升级 */
  agentClis?: AgentCliManager;
  npmUpdates?: NpmUpdates;
  /** 最近的慢操作（锁、git、重查询、HTTP 请求）；只给房主 */
  slowOps?: () => SlowOperationsResponse;
  /** 插件原型：本机房主管理插件（列出、批准、撤销、市场安装与卸载） */
  plugins?: PluginRegistry;
  pluginMarket?: PluginMarketService;
  /** 故障单、经验库、规则提议；只给房主（现场里有调用栈和仓库路径） */
  incidents?: {
    snapshot(): IncidentsResponse;
    updateSettings(patch: UpdateIncidentSettingsRequest): IncidentSettings;
    act(id: string, action: IncidentActionRequest["action"]): Incident;
    decide(id: string, decision: RuleProposalDecisionRequest["decision"], by: string): RuleProposal;
  };
  /** 网络代理：本机 Agent 子进程的代理环境变量 */
  networkProxy?: {
    state(): NetworkProxyState;
    update(patch: Partial<NetworkProxySettings>): NetworkProxyState;
  };
  /** 对外访问地址（设置 → 设备）；没有时接口 404 */
  publicUrl?: { state(): PublicUrlState; set(url: string): PublicUrlState };
  /** 带到别人房间的 Agent 清单 */
  remoteJoins?: { dir: string; runJoinCli?: RunJoinCli };
  /** 我以访客身份加入的别人的房间（网页版侧栏列出）；没有时接口 404 */
  guestRooms?: {
    service: GuestRooms;
    /** 这个请求看来，哪些地址就是本机 Hive */
    localOrigins: (request: FastifyRequest) => readonly string[];
    /** 后台连接、推送开关接的几个钩子（见 registerGuestRoomsRoutes） */
    hooks?: GuestRoomsRouteHooks;
  };
  /** 别人的房间经本机转接（/remote/…，见 remote/relay-routes.ts）；只认房主凭据，由这里核对 */
  remote?: Omit<RemoteRoutesOptions, "isOwner">;
  /** 接入的远端 Agent（Hive 连出去的长连接）；没有时接口 404 */
  agentTunnels?: AgentTunnelManager;
  /**
   * 房主自己用 hive join 接进来的 Agent（不归本机 Agent 管）：看、改它的模型和思考强度，列它那台电脑上
   * 能用的模型。访客带进来的、本机 Agent 抛 HiveError（REMOTE_AGENT_GUEST / REMOTE_AGENT_LOCAL）
   */
  remoteAgents?: {
    state(roomId: string, name: string): RemoteAgentState;
    update(
      roomId: string,
      name: string,
      patch: { model?: string | null | undefined; effort?: string | null | undefined },
    ): RemoteAgentState;
    models(roomId: string, name: string, refresh: boolean): Promise<LocalAgentModelsResponse>;
  };
  /** 匿名使用统计 */
  telemetry?: Telemetry;
  /** 熄屏后保持在线 */
  keepAwake?: {
    state(): KeepAwakeState | undefined;
    update(patch: Partial<KeepAwakeSettings>): KeepAwakeState | undefined;
  };
  /**
   * 停掉这个 Server 会断掉什么（见 GET /api/local/stop-impact）：IM 连接（在线或在重连的）、别处接进来的 Agent、
   * 别的设备上开着的页面、还没到点的定时任务
   */
  stopImpact?: () => {
    imConnections: number;
    otherAgents: number;
    remoteDevices: number;
    schedules: number;
  };
};

export function registerLocalAgentRoutes(
  app: FastifyInstance,
  supervisor: LocalAgentSupervisor | undefined,
  rooms: LocalRoomActions,
) {
  // 每次启动生成的临时房主令牌：通过 /api/local/session 下发给前端 JS，不暴露磁盘持久化密钥 localSecret
  const ownerToken = randomBytes(32).toString("hex");
  const localSecret = rooms.localSecret;
  // 房主令牌与本机密钥：故障现场里出现原值就抹掉
  registerIncidentSecret(ownerToken);
  if (localSecret) registerIncidentSecret(localSecret);
  const exchangeSecret = localSecret ?? ownerToken;
  const clock = rooms.now ?? Date.now;

  const hostLabel = hostname().replace(/\.local$/, "");
  const isLocal =
    rooms.isLocal ?? ((request: FastifyRequest) => checkLocalOwnerRequest(request, exchangeSecret));
  const isLocalNetwork =
    rooms.isLocalNetwork ??
    rooms.isLocal ??
    ((request: FastifyRequest) => checkLocalRequest(request));
  const matchesLocalCredential = (candidate: string): boolean =>
    constantTimeEqual(candidate, ownerToken) ||
    Boolean(localSecret && constantTimeEqual(candidate, localSecret));
  const exchangeFailures = new Map<string, number[]>();
  const EXCHANGE_FAILURE_WINDOW_MS = 10 * 60_000;
  const EXCHANGE_FAILURE_LIMIT = 10;
  /** 带了设备令牌但无效（退出、超期）：直接拒绝，不能退回去按本机身份放行 */
  const staleDevice = (request: FastifyRequest, device: OwnerDevice | undefined) =>
    !device && Boolean(request.headers.authorization?.startsWith("Bearer hod_"));

  /** 带着有效设备令牌的请求：房主在其他设备上登录 */
  function deviceOf(request: FastifyRequest): OwnerDevice | undefined {
    const header = request.headers.authorization;
    if (!header?.startsWith("Bearer ")) return undefined;
    return rooms.ownerDevices?.resolve(header.slice(7));
  }

  /**
   * 不是本机时为什么不行：带着接入令牌原文来的（旧版网页在别的电脑上存的），说明刷新后会换成设备登录、
   * 之后就能管理，不只说「不是这台电脑」，免得人以为没有办法
   */
  function notLocalReason(
    request: FastifyRequest,
    check: Extract<LocalCheck, { local: false }>,
  ): ServerText {
    const header = request.headers.authorization;
    const joinToken = rooms.ownerDevices?.joinToken();
    return joinToken && header === `Bearer ${joinToken}`
      ? serverText("error.local.joinToken")
      : check.reason;
  }

  function disabledSession(reason: ServerText): LocalSessionResponse {
    return { enabled: false, reason: zhText(reason), reasonText: reason };
  }

  function localSession(request: FastifyRequest, forUpdate = false): LocalSessionResponse {
    if (!supervisor && !(rooms.npmUpdates && forUpdate))
      return { ...disabledSession(serverText("error.localAgent.disabled")), ...ownerOnly(request) };
    // 带着设备令牌来的按设备对待，即使页面开在这台电脑上：只下发和它身份相符的能力
    const device = deviceOf(request);
    if (staleDevice(request, device)) {
      return disabledSession(serverText("error.device.sessionInvalid"));
    }
    if (device) {
      return {
        enabled: true,
        mode: "device",
        deviceId: device.id,
        hostLabel,
        hostPlatform: process.platform,
      };
    }
    const check = isLocal(request);
    if (!check.local) return disabledSession(notLocalReason(request, check));
    return { enabled: true, mode: "local", ownerToken, hostLabel, hostPlatform: process.platform };
  }
  /**
   * 本机 Agent 关着（--no-local-agents、HIVE_LOCAL_AGENTS=0、找不到 CLI）时：请求方是房主就照样给凭证，
   * 不用本机 Agent 的房主操作（在其他设备登录、房主密码、对外访问地址、消息保留、手动清理、数据占用，
   * 见 authorize 的 withoutAgents）还能用
   */
  function ownerOnly(
    request: FastifyRequest,
  ): Partial<Pick<Extract<LocalSessionResponse, { enabled: false }>, "owner">> {
    if (
      !rooms.storage &&
      !rooms.plugins &&
      !rooms.ownerDevices &&
      !rooms.ownerPassword &&
      !rooms.publicUrl
    )
      return {};
    const device = deviceOf(request);
    if (staleDevice(request, device)) return {};
    if (device) return { owner: { mode: "device", deviceId: device.id, hostLabel } };
    if (!isLocal(request).local) return {};
    return { owner: { mode: "local", ownerToken, hostLabel } };
  }
  app.get("/api/local/session", async (request, reply) => {
    void reply.header("Cache-Control", "no-store");
    return localSession(request);
  });
  if (rooms.npmUpdates)
    app.get("/api/local/update/session", async (request, reply) => {
      void reply.header("Cache-Control", "no-store");
      return localSession(request, true);
    });

  /**
   * 网页带 #local=<密钥> 打开时，POST 到这里换成 HttpOnly、SameSite=Strict 的 cookie；
   * 要求网络上是本机且密钥匹配，失败按来源地址限流。
   */
  app.post("/api/local/exchange", async (request, reply) => {
    void reply.header("Cache-Control", "no-store");
    const network = isLocalNetwork(request);
    if (!network.local) {
      return reply.code(403).send(errorText(notLocalReason(request, network)));
    }
    const source = request.socket.remoteAddress ?? "";
    const now = clock();
    const recent = (exchangeFailures.get(source) ?? []).filter(
      (at) => now - at < EXCHANGE_FAILURE_WINDOW_MS,
    );
    if (recent.length >= EXCHANGE_FAILURE_LIMIT) {
      return reply.code(429).send({
        ...errorText(serverText("error.login.rateLimited")),
        code: "LOCAL_EXCHANGE_RATE_LIMITED",
      });
    }
    const body = request.body as { secret?: unknown } | undefined;
    const given = typeof body?.secret === "string" ? body.secret.trim() : "";
    if (!given || !constantTimeEqual(given, exchangeSecret)) {
      recent.push(now);
      exchangeFailures.set(source, recent);
      return reply.code(401).send({
        ...errorText(serverText("error.device.ownerCredential")),
        code: "LOCAL_SECRET_INVALID",
      });
    }
    const secure = request.protocol === "https" ? "; Secure" : "";
    const maxAgeSeconds = 365 * 24 * 60 * 60;
    void reply.header(
      "Set-Cookie",
      `${LOCAL_COOKIE_NAME}=${exchangeSecret}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Strict${secure}`,
    );
    return { ok: true };
  });

  /**
   * 校验请求方是不是房主（本机或房主设备）；不是时发出响应并返回 undefined。
   * withoutAgents：这个操作不用本机 Agent（检查更新、在其他设备登录、房主密码、对外访问地址、消息保留和数据占用），
   * 本机 Agent 关着时也照样校验放行
   */
  function authorize(
    request: FastifyRequest,
    reply: FastifyReply,
    level: Level = "owner",
    withoutAgents = false,
  ): LocalCaller | undefined {
    if (!supervisor && !withoutAgents) {
      void reply.code(404).send({ ...errorText(serverText("error.localAgent.disabled")) });
      return undefined;
    }
    const provided = request.headers[OWNER_HEADER];
    const device = deviceOf(request);
    if (staleDevice(request, device)) {
      void reply.code(401).send({
        ...errorText(serverText("error.device.sessionInvalid")),
        code: "DEVICE_SESSION_INVALID",
      });
      return undefined;
    }
    // 带了本机凭证就只按本机校验：设备令牌不能和本机凭证混用
    if (provided === undefined) {
      if (device) {
        if (level === "here") {
          void reply.code(403).send({
            ...errorText(serverText("error.device.localOnly")),
            code: "LOCAL_ONLY",
          });
          return undefined;
        }
        return { kind: "device", id: device.id, name: device.name };
      }
    }
    const check = isLocalNetwork(request);
    if (!check.local) {
      void reply.code(403).send(errorText(notLocalReason(request, check)));
      return undefined;
    }
    const credential =
      provided !== undefined
        ? typeof provided === "string"
          ? provided
          : ""
        : (cookieValue(request.headers.cookie, LOCAL_COOKIE_NAME) ?? "");
    const validCredential =
      provided !== undefined
        ? matchesLocalCredential(credential)
        : constantTimeEqual(credential, exchangeSecret);
    if (!credential || !validCredential) {
      void reply.code(401).send({ ...errorText(serverText("error.device.ownerCredential")) });
      return undefined;
    }
    return { kind: "local" };
  }

  /**
   * /remote/…（别人的房间）只认房主凭据：本机来的本次房主令牌或本机密钥（x-hive-owner、hive_local cookie，
   * 或者放在 Authorization: Bearer 里，网页现有的 fetch 不用改），或者有效的房主设备令牌 hod_。
   * 不认 joinToken（本机 Agent 起的时候拿的就是它），也不认访客令牌。token 给了就只核对它（WebSocket 的 participant.join 里带的）
   */
  function isRemoteOwner(request: FastifyRequest, token?: string): boolean {
    let candidate = token;
    let fromCookie = false;
    if (candidate === undefined) {
      const header = request.headers[OWNER_HEADER];
      const authorization = request.headers.authorization;
      const cookie = cookieValue(request.headers.cookie, LOCAL_COOKIE_NAME);
      if (typeof header === "string") {
        candidate = header;
      } else if (authorization?.startsWith("Bearer ")) {
        candidate = authorization.slice(7);
      } else if (cookie) {
        candidate = cookie;
        fromCookie = true;
      }
    }
    if (!candidate) return false;
    if (candidate.startsWith("hod_")) return Boolean(rooms.ownerDevices?.resolve(candidate));
    const matched = fromCookie
      ? constantTimeEqual(candidate, exchangeSecret)
      : matchesLocalCredential(candidate);
    return matched && isLocalNetwork(request).local;
  }

  /**
   * 房主设备上的操作：记审计日志；notify 时再推一条到房主 IM。
   * rotate：设备拿走了密钥原文，提醒里再说一句怎么换掉它（退出设备挡不住已经拿走的值）
   */
  function audit(
    request: FastifyRequest,
    caller: LocalCaller,
    action: ImMessage,
    notify = false,
    rotate?: ImMessage,
  ) {
    if (caller.kind !== "device") return;
    request.log.info(
      {
        ownerDevice: { id: caller.id, name: caller.name },
        action: renderImMessage("zh-CN", action),
      },
      "owner device action",
    );
    // 推到房主 IM 时按每个连接的语言渲染
    if (notify)
      rooms.notifyOwner?.(
        rotate
          ? {
              key: "im.audit.secretNotice",
              params: { device: caller.name, host: hostLabel, action, rotate },
            }
          : { key: "im.audit.notice", params: { device: caller.name, host: hostLabel, action } },
      );
  }

  function fail(reply: FastifyReply, error: unknown) {
    if (error instanceof HiveError && ERROR_STATUS[error.code]) {
      return reply.code(ERROR_STATUS[error.code]!).send(hiveErrorBody(error));
    }
    throw error;
  }

  app.get<{ Params: { roomId: string }; Querystring: { notice?: string; fresh?: string } }>(
    "/api/local/worktrees/:roomId",
    async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      if (!rooms.worktrees) return reply.code(404).send({ error: "Worktrees unavailable" });
      try {
        if (request.query.notice === "1" && rooms.worktrees.notice)
          return rooms.worktrees.notice(request.params.roomId);
        return await rooms.worktrees.list(request.params.roomId, {
          fresh: request.query.fresh === "1",
        });
      } catch (error) {
        return reply
          .code(409)
          .send(error instanceof HiveError ? hiveErrorBody(error) : { error: String(error) });
      }
    },
  );
  app.post<{ Params: { roomId: string }; Body: unknown }>(
    "/api/local/worktrees/:roomId/cleanup",
    async (request, reply) => {
      const caller = authorize(request, reply);
      if (!caller) return reply;
      const input = cleanupWorktreesRequestSchema.safeParse(request.body);
      if (!input.success || !rooms.worktrees)
        return reply.code(400).send({ error: "Invalid worktree selection" });
      const result = await rooms.worktrees.cleanup(request.params.roomId, input.data);
      audit(
        request,
        caller,
        { key: "im.worktree.audit", params: { count: input.data.items.length } },
        true,
      );
      return result;
    },
  );
  app.post<{ Params: { roomId: string; id: string }; Body: unknown }>(
    "/api/local/worktrees/:roomId/items/:id/repair",
    async (request, reply) => {
      const caller = authorize(request, reply);
      if (!caller) return reply;
      const input = repairWorktreeRequestSchema.safeParse(request.body);
      const id = z.string().uuid().safeParse(request.params.id);
      if (!input.success || !id.success || !rooms.worktrees?.repair)
        return reply.code(400).send({ error: "Invalid worktree repair" });
      try {
        const status = await rooms.worktrees.repair(
          request.params.roomId,
          id.data,
          input.data.action,
        );
        audit(
          request,
          caller,
          { key: "im.worktree.repairAudit", params: { action: input.data.action } },
          true,
        );
        return { worktree: status };
      } catch (error) {
        if (!(error instanceof HiveError)) throw error;
        return reply.code(ERROR_STATUS[error.code] ?? 409).send(hiveErrorBody(error));
      }
    },
  );
  app.get<{ Params: { roomId: string; id: string } }>(
    "/api/local/worktrees/:roomId/items/:id/discard",
    async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      const id = z.string().uuid().safeParse(request.params.id);
      if (!id.success || !rooms.worktrees?.discardPreview)
        return reply.code(400).send({ error: "Invalid worktree" });
      try {
        return await rooms.worktrees.discardPreview(request.params.roomId, id.data);
      } catch (error) {
        if (!(error instanceof HiveError)) throw error;
        return reply.code(ERROR_STATUS[error.code] ?? 409).send(hiveErrorBody(error));
      }
    },
  );
  app.post<{ Params: { roomId: string; id: string }; Body: unknown }>(
    "/api/local/worktrees/:roomId/items/:id/discard",
    async (request, reply) => {
      const caller = authorize(request, reply);
      if (!caller) return reply;
      const input = discardWorktreeRequestSchema.safeParse(request.body);
      const id = z.string().uuid().safeParse(request.params.id);
      if (!input.success || !id.success || !rooms.worktrees?.discard)
        return reply.code(400).send({ error: "Invalid worktree discard" });
      try {
        const result = await rooms.worktrees.discard(request.params.roomId, id.data, {
          ...input.data,
          by: ownerLabel(caller),
        });
        audit(
          request,
          caller,
          {
            key: "im.worktree.discardAudit",
            params: { branch: result.branch, count: result.discarded.length },
          },
          true,
        );
        return result;
      } catch (error) {
        if (!(error instanceof HiveError)) throw error;
        return reply.code(ERROR_STATUS[error.code] ?? 409).send(hiveErrorBody(error));
      }
    },
  );
  app.get<{ Params: { roomId: string; id: string } }>(
    "/api/local/worktrees/:roomId/items/:id/leftovers",
    async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      const id = z.string().uuid().safeParse(request.params.id);
      if (!id.success || !rooms.worktrees?.leftovers)
        return reply.code(400).send({ error: "Invalid worktree" });
      try {
        return await rooms.worktrees.leftovers(request.params.roomId, id.data);
      } catch (error) {
        if (!(error instanceof HiveError)) throw error;
        return reply.code(ERROR_STATUS[error.code] ?? 409).send(hiveErrorBody(error));
      }
    },
  );
  // 旧页面的 GET 和只带路径的预览都无法核对原仓库。新页面用 POST，避免把完整工作区路径放进 URL。
  const manualContextRequired = (reply: FastifyReply) =>
    reply.code(409).send({
      code: "WORKTREE_CONTEXT_CHANGED",
      ...errorText(serverText("error.worktree.manualContextChanged")),
    });
  app.route<{ Params: { roomId: string }; Body: unknown }>({
    method: ["GET", "POST"],
    url: "/api/local/worktrees/:roomId/manual",
    async handler(request, reply) {
      if (!authorize(request, reply)) return reply;
      if (!rooms.worktrees?.manual) return reply.code(404).send({ error: "Worktrees unavailable" });
      const input = manualWorktreeListRequestSchema.safeParse(request.body);
      if (!input.success) return manualContextRequired(reply);
      try {
        return await rooms.worktrees.manual(request.params.roomId, input.data);
      } catch (error) {
        if (!(error instanceof HiveError)) throw error;
        return reply.code(ERROR_STATUS[error.code] ?? 409).send(hiveErrorBody(error));
      }
    },
  });
  app.post<{ Params: { roomId: string }; Body: unknown }>(
    "/api/local/worktrees/:roomId/manual/preview",
    async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      const input = manualWorktreePreviewRequestSchema.safeParse(request.body);
      if (!input.success) return manualContextRequired(reply);
      if (!rooms.worktrees?.manualPreview)
        return reply.code(400).send({ error: "Invalid worktree" });
      try {
        return await rooms.worktrees.manualPreview(
          request.params.roomId,
          input.data.path,
          input.data.context,
        );
      } catch (error) {
        if (!(error instanceof HiveError)) throw error;
        return reply.code(ERROR_STATUS[error.code] ?? 409).send(hiveErrorBody(error));
      }
    },
  );
  app.post<{ Params: { roomId: string }; Body: unknown }>(
    "/api/local/worktrees/:roomId/manual/remove",
    async (request, reply) => {
      const caller = authorize(request, reply);
      if (!caller) return reply;
      const input = removeManualWorktreeRequestSchema.safeParse(request.body);
      if (!input.success || !rooms.worktrees?.removeManual)
        return reply.code(400).send({ error: "Invalid worktree removal" });
      try {
        const result = await rooms.worktrees.removeManual(request.params.roomId, {
          ...input.data,
          by: ownerLabel(caller),
        });
        audit(
          request,
          caller,
          { key: "im.worktree.manualAudit", params: { path: input.data.path } },
          true,
        );
        return result;
      } catch (error) {
        if (!(error instanceof HiveError)) throw error;
        return reply.code(ERROR_STATUS[error.code] ?? 409).send(hiveErrorBody(error));
      }
    },
  );
  app.post<{ Params: { roomId: string; batchId: string } }>(
    "/api/local/worktrees/:roomId/batches/:batchId",
    async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      if (!rooms.worktrees?.request(request.params.roomId, request.params.batchId))
        return reply.code(409).send({ error: "Cleanup batch unavailable" });
      return { queued: true };
    },
  );
  app.put<{ Params: { roomId: string }; Body: unknown }>(
    "/api/local/worktrees/:roomId/settings",
    async (request, reply) => {
      const caller = authorize(request, reply);
      if (!caller) return reply;
      const input = z
        .object({
          autoCleanup: z.boolean(),
          expectedCreatedAt: z.string().min(1).max(128).optional(),
        })
        .safeParse(request.body);
      if (!input.success || !rooms.worktrees)
        return reply.code(400).send({ error: "Invalid cleanup settings" });
      const { autoCleanup, expectedCreatedAt } = input.data;
      try {
        rooms.worktrees.configure(request.params.roomId, autoCleanup, expectedCreatedAt);
      } catch (error) {
        return fail(reply, error);
      }
      audit(
        request,
        caller,
        {
          key: "im.worktree.autoAudit",
          params: { enabled: String(autoCleanup) },
        },
        true,
      );
      return { autoCleanup };
    },
  );

  if (rooms.mobile)
    registerMobileAdmin(app, rooms.mobile, (request, reply) =>
      Boolean(authorize(request, reply, "here")),
    );

  app.get("/api/local/owner-devices", async (request, reply) => {
    if (!authorize(request, reply, "owner", true)) return reply;
    if (!rooms.ownerDevices)
      return reply.code(404).send({ ...errorText(serverText("error.feature.disabled")) });
    return { devices: rooms.ownerDevices.list() };
  });

  /** 退出一台设备（自己或别的设备） */
  app.delete<{ Params: { id: string } }>("/api/local/owner-devices/:id", async (request, reply) => {
    const self = deviceOf(request)?.id === request.params.id;
    const caller = authorize(request, reply, "owner", true);
    if (!caller) return reply;
    if (!rooms.ownerDevices?.revoke(request.params.id)) {
      return reply.code(404).send({ ...errorText(serverText("error.device.notFound")) });
    }
    if (!self) audit(request, caller, { key: "im.audit.revokeOne" }, true);
    return { ok: true };
  });

  /** 全部退出：丢了设备时用。在设备上操作时保留它自己 */
  app.post("/api/local/owner-devices/revoke-all", async (request, reply) => {
    const caller = authorize(request, reply, "owner", true);
    if (!caller) return reply;
    const owner = rooms.ownerDevices;
    if (!owner) return reply.code(404).send({ ...errorText(serverText("error.feature.disabled")) });
    const revoked = owner.revokeAll(caller.kind === "device" ? caller.id : undefined);
    const count = revoked.length + (rooms.mobile?.devices.revokeAll() ?? 0);
    audit(request, caller, { key: "im.audit.revokeOthers", params: { count } }, true);
    return { revoked: count };
  });

  /* ---------- 房主密码：本机直接改；设备上改已有的密码要先输对当前密码 ---------- */

  app.get("/api/local/owner-password", async (request, reply) => {
    if (!authorize(request, reply, "owner", true)) return reply;
    if (!rooms.ownerPassword)
      return reply.code(404).send({ ...errorText(serverText("error.feature.disabled")) });
    return rooms.ownerPassword.status();
  });

  /** 设备上改、去掉密码要核对当前密码：偷到设备会话的人不能借此长期占住房主身份 */
  async function passwordCaller(
    request: FastifyRequest<{ Body: { current?: unknown } }>,
    reply: FastifyReply,
  ): Promise<LocalCaller | undefined> {
    const caller = authorize(request, reply, "owner", true);
    if (!caller) return undefined;
    const password = rooms.ownerPassword;
    if (!password) {
      void reply.code(404).send({ ...errorText(serverText("error.feature.disabled")) });
      return undefined;
    }
    // 还没设密码时，房主设备（比如用接入令牌登录的）可以直接设第一个
    if (caller.kind === "local" || !password.status().set) return caller;
    if (typeof request.body?.current !== "string" || !request.body.current) {
      void reply.code(400).send({
        ...errorText(serverText("error.ownerPassword.currentRequired")),
        code: "OWNER_PASSWORD_CURRENT_REQUIRED",
      });
      return undefined;
    }
    return (await password.check(request.body.current, request, reply)) ? caller : undefined;
  }

  app.put<{ Body: { current?: unknown; password?: unknown } }>(
    "/api/local/owner-password",
    async (request, reply) => {
      const password = rooms.ownerPassword;
      // 先看新密码合不合格，免得白白消耗一次核对当前密码的机会
      if (password && !password.acceptable(request.body?.password, reply)) return reply;
      const caller = await passwordCaller(request, reply);
      if (!caller || !password) return reply;
      await password.set(request.body.password as string);
      const revoked = password.signOutPasswordDevices(
        caller.kind === "device" ? caller.id : undefined,
      );
      request.log.info(
        { ownerPassword: { by: caller.kind === "device" ? caller.name : "local-owner" } },
        "owner password changed",
      );
      audit(request, caller, { key: "im.audit.passwordChanged" }, true);
      return { ...password.status(), revoked };
    },
  );

  app.delete<{ Body: { current?: unknown } }>(
    "/api/local/owner-password",
    async (request, reply) => {
      const caller = await passwordCaller(request, reply);
      const password = rooms.ownerPassword;
      if (!caller || !password) return reply;
      password.clear();
      const revoked = password.signOutPasswordDevices(
        caller.kind === "device" ? caller.id : undefined,
      );
      request.log.info(
        { ownerPassword: { by: caller.kind === "device" ? caller.name : "local-owner" } },
        "owner password removed",
      );
      audit(request, caller, { key: "im.audit.passwordCleared" }, true);
      return { ...password.status(), revoked };
    },
  );

  /** 在其他设备上登录：一次性链接和二维码，5 分钟内有效 */
  app.post<{ Body: { origin?: string } }>(
    "/api/local/owner-devices/pair",
    async (request, reply) => {
      if (!authorize(request, reply, "owner", true)) return reply;
      const owner = rooms.ownerDevices;
      if (!owner)
        return reply.code(404).send({ ...errorText(serverText("error.feature.disabled")) });
      const { ticket, expiresAt } = owner.pair();
      // 页面自己的地址（开发时是 Vite 端口）优先；页面开在 localhost 上时换成服务公布的地址
      const origin = typeof request.body?.origin === "string" ? request.body.origin : "";
      const base =
        origin && !/^https?:\/\/(localhost|127\.|\[::1\])/i.test(origin)
          ? origin.replace(/\/$/, "")
          : (owner.webBase() ?? origin.replace(/\/$/, ""));
      const url = `${base}/?login=${ticket}`;
      return { url, expiresAt, qrDataUrl: await QRCode.toDataURL(url, { margin: 1, width: 240 }) };
    },
  );

  /**
   * 显示总令牌：只给房主，用于手动在其他设备上填入或接入远程 Agent。
   * 拿到它就能再换出一台房主设备，设备上取了要推提醒（不带令牌本身）
   */
  app.get("/api/local/owner-token", async (request, reply) => {
    const caller = authorize(request, reply, "owner", true);
    if (!caller) return reply;
    if (!rooms.ownerDevices)
      return reply.code(404).send({ ...errorText(serverText("error.feature.disabled")) });
    void reply.header("Cache-Control", "no-store");
    audit(request, caller, { key: "im.audit.ownerTokenViewed" }, true, {
      key: "im.audit.rotateJoinToken",
    });
    return { token: rooms.ownerDevices.joinToken() };
  });

  /* ---------- 运行时地址与密钥：只给房主，值不进日志 ---------- */

  /**
   * 审计只记谁、何时、哪个运行时的哪一项，不记值。房主设备上看了、改了还推到房主 IM：
   * 设备令牌被盗时，对方能悄悄拿走所有密钥或把接口换成自己的
   */
  function auditCredential(
    request: FastifyRequest,
    caller: LocalCaller,
    action: "view" | "update",
    provider: RuntimeCredentialProvider,
    fields: RuntimeCredentialField[],
  ) {
    request.log.info(
      {
        runtimeCredential: {
          by: caller.kind === "device" ? caller.name : "local-owner",
          ip: request.ip,
          action,
          provider,
          fields,
        },
      },
      action === "view" ? "runtime credential revealed" : "runtime credential updated",
    );
    const params = { runtime: RUNTIME_LABELS[provider] };
    if (action === "view") {
      // 一次只看一项；看了 API key 还要提醒换掉它
      for (const field of fields)
        audit(
          request,
          caller,
          { key: `im.audit.credentialViewed.${field}`, params },
          true,
          field === "apiKey" ? { key: "im.audit.rotateApiKey" } : undefined,
        );
      return;
    }
    if (!fields.length) return;
    const changed = fields.length > 1 ? "both" : fields[0]!;
    audit(request, caller, { key: `im.audit.credentialUpdated.${changed}`, params }, true);
  }

  /** 用这个运行时的本机 Agent：改完要重启它们才生效 */
  const agentsOf = (provider: RuntimeCredentialProvider) =>
    supervisor!
      .list()
      .filter((agent) => agent.provider === provider)
      .map((agent) => ({ id: agent.id, name: agent.name, status: agent.status }));
  /** 这些 Agent 的工作目录：检查项目级配置是否盖过了全局配置 */
  const contextOf = (provider: RuntimeCredentialProvider) => ({
    cwds: [
      ...new Set(
        supervisor!
          .list()
          .filter((agent) => agent.provider === provider && agent.cwd)
          .map((agent) => agent.cwd!),
      ),
    ],
  });

  app.get("/api/local/runtime-credentials", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const store = rooms.runtimeCredentials;
    if (!store) return reply.code(404).send({ ...errorText(serverText("error.feature.disabled")) });
    try {
      return {
        runtimes: store
          .list(contextOf)
          .map((runtime) => ({ ...runtime, agents: agentsOf(runtime.provider) })),
      };
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { provider: string }; Body: { field?: unknown } }>(
    "/api/local/runtime-credentials/:provider/reveal",
    async (request, reply) => {
      const caller = authorize(request, reply);
      if (!caller) return reply;
      const store = rooms.runtimeCredentials;
      if (!store)
        return reply.code(404).send({ ...errorText(serverText("error.feature.disabled")) });
      const provider = runtimeCredentialProviderSchema.safeParse(request.params.provider);
      const field = runtimeCredentialFieldSchema.safeParse(request.body?.field);
      if (!provider.success || !field.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        const value = store.reveal(provider.data, field.data);
        auditCredential(request, caller, "view", provider.data, [field.data]);
        void reply.header("Cache-Control", "no-store");
        return { value };
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.put<{ Params: { provider: string } }>(
    "/api/local/runtime-credentials/:provider",
    async (request, reply) => {
      const caller = authorize(request, reply);
      if (!caller) return reply;
      const store = rooms.runtimeCredentials;
      if (!store)
        return reply.code(404).send({ ...errorText(serverText("error.feature.disabled")) });
      const provider = runtimeCredentialProviderSchema.safeParse(request.params.provider);
      const body = updateRuntimeCredentialsRequestSchema.safeParse(request.body);
      if (!provider.success || !body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        const runtime = store.update(provider.data, body.data, contextOf(provider.data));
        // 换了接口地址或 key：模型列表按新的网关重新拉
        supervisor?.forgetModels(provider.data);
        auditCredential(
          request,
          caller,
          "update",
          provider.data,
          (["baseUrl", "apiKey"] as const).filter((field) => body.data[field] !== undefined),
        );
        return { runtime: { ...runtime, agents: agentsOf(provider.data) } };
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  if (rooms.npmUpdates) {
    registerNpmUpdateRoutes(app, {
      manager: rooms.npmUpdates,
      authorizeLocal: (request, reply) => Boolean(authorize(request, reply, "owner", true)),
    });
  }

  if (rooms.telemetry) {
    registerTelemetryRoutes(app, {
      telemetry: rooms.telemetry,
      authorize: (request, reply) => authorize(request, reply),
    });
  }

  if (rooms.agentTunnels) {
    // 不用本机 Agent：本机 Agent 关着也能接远端的
    registerAgentTunnelRoutes(app, {
      tunnels: rooms.agentTunnels,
      authorize: (request, reply) => authorize(request, reply, "owner", true),
    });
  }

  if (supervisor) {
    registerAgentCliRoutes(app, {
      manager: rooms.agentClis,
      supervisor,
      authorizeLocal: (request, reply) => Boolean(authorize(request, reply)),
    });
    registerRuntimeConfigRoutes(app, {
      credentials: rooms.runtimeCredentials,
      supervisor,
      authorizeLocal: (request, reply) => Boolean(authorize(request, reply)),
      authorizeHere: (request, reply) => Boolean(authorize(request, reply, "here")),
      ...(rooms.skillMarket ? { skillMarket: rooms.skillMarket } : {}),
      ...(rooms.runtimeProfiles ? { profiles: rooms.runtimeProfiles } : {}),
      ...(rooms.openTerminal ? { openTerminal: rooms.openTerminal } : {}),
      ...(rooms.spawnRuntimeLogin ? { spawnRuntimeLogin: rooms.spawnRuntimeLogin } : {}),
      ...(rooms.runtimeLoginTimeoutMs !== undefined
        ? { runtimeLoginTimeoutMs: rooms.runtimeLoginTimeoutMs }
        : {}),
      ...(rooms.runtimeLoginGraceMs !== undefined
        ? { runtimeLoginGraceMs: rooms.runtimeLoginGraceMs }
        : {}),
      ...(rooms.mcpHealth ? { mcpHealth: rooms.mcpHealth } : {}),
      ...(rooms.telemetry ? { onMcpInstalled: () => rooms.telemetry!.feature("mcp_install") } : {}),
    });
    if (rooms.remoteJoins) {
      registerRemoteJoinRoutes(app, {
        supervisor,
        authorize: (request, reply) => authorize(request, reply),
        dir: rooms.remoteJoins.dir,
        ...(rooms.remoteJoins.runJoinCli ? { runJoinCli: rooms.remoteJoins.runJoinCli } : {}),
      });
    }
  }

  if (rooms.remote) {
    registerRemoteRoutes(app, { ...rooms.remote, isOwner: isRemoteOwner });
  }

  if (rooms.guestRooms) {
    registerGuestRoomsRoutes(app, {
      guestRooms: rooms.guestRooms.service,
      // 不要求本机能管 Agent：云服务器上没开本机 Agent 也能列出、加入别人的房间
      authorize: (request, reply) => Boolean(authorize(request, reply, "owner", true)),
      localOrigins: rooms.guestRooms.localOrigins,
      ...rooms.guestRooms.hooks,
    });
  }

  if (rooms.plugins) {
    // 插件的 MCP 写进本机运行时的全局配置：和「Agent 运行时」设置页同一套读写（备份、原子替换）
    const runtimeConfig = rooms.runtimeCredentials
      ? new RuntimeConfigStore(rooms.runtimeCredentials)
      : undefined;
    rooms.plugins.setMcpWriter(
      runtimeConfig
        ? {
            canInstall: Boolean(supervisor),
            put: (provider, entry, server) =>
              runtimeConfig.putMcp(provider, entry, { transport: "stdio", ...server }),
            remove: (provider, entry) => runtimeConfig.deleteMcp(provider, entry),
          }
        : undefined,
    );
    registerPluginLocalRoutes(app, {
      registry: rooms.plugins,
      ...(rooms.pluginMarket ? { market: rooms.pluginMarket } : {}),
      authorizeLocal: (request, reply) => Boolean(authorize(request, reply, "owner", true)),
      authorizeHere: (request, reply) => Boolean(authorize(request, reply, "here", true)),
      openDir: (dir) => (rooms.openWithDefaultApp ?? openWithDefaultApp)(dir),
      audit: (action, id, detail) =>
        app.log.info({ plugin: id, action, detail }, "plugin local action"),
    });
  }

  // 慢操作里有仓库路径、房间和调用来源：和运行时配置一样只给房主看
  app.get("/api/local/slow-ops", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!rooms.slowOps)
      return reply.code(404).send({ ...errorText(serverText("error.feature.disabled")) });
    return rooms.slowOps();
  });

  // 故障单的现场有调用栈、仓库路径和房间：和慢操作一样只给房主看、只由房主处理
  app.get("/api/local/incidents", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!rooms.incidents)
      return reply.code(404).send({ ...errorText(serverText("error.incident.disabled")) });
    return rooms.incidents.snapshot();
  });

  app.patch<{ Body: unknown }>("/api/local/incidents/settings", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!rooms.incidents)
      return reply.code(404).send({ ...errorText(serverText("error.incident.disabled")) });
    const body = updateIncidentSettingsRequestSchema.safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    try {
      return { settings: rooms.incidents.updateSettings(body.data) };
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { id: string }; Body: unknown }>(
    "/api/local/incidents/:id/action",
    async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      if (!rooms.incidents)
        return reply.code(404).send({ ...errorText(serverText("error.incident.disabled")) });
      const body = incidentActionRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        return { incident: rooms.incidents.act(request.params.id, body.data.action) };
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: unknown }>(
    "/api/local/rule-proposals/:id/decision",
    async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      if (!rooms.incidents)
        return reply.code(404).send({ ...errorText(serverText("error.incident.disabled")) });
      const body = ruleProposalDecisionRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        return {
          proposal: rooms.incidents.decide(request.params.id, body.data.decision, "local-owner"),
        };
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.get("/api/local/keep-awake", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const state = rooms.keepAwake?.state();
    if (!state)
      return reply.code(404).send({ ...errorText(serverText("error.keepAwake.disabled")) });
    return state;
  });

  app.put("/api/local/keep-awake", async (request, reply) => {
    const caller = authorize(request, reply);
    if (!caller) return reply;
    const parsed = keepAwakeSettingsSchema.partial().safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    const patch = Object.fromEntries(
      Object.entries(parsed.data).filter(([, value]) => value !== undefined),
    ) as Partial<KeepAwakeSettings>;
    const state = rooms.keepAwake?.update(patch);
    if (!state)
      return reply.code(404).send({ ...errorText(serverText("error.keepAwake.disabled")) });
    audit(request, caller, { key: "im.audit.keepAwake" }, true);
    return state;
  });

  app.get("/api/local/network-proxy", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!rooms.networkProxy)
      return reply.code(404).send({ ...errorText(serverText("error.networkProxy.disabled")) });
    return rooms.networkProxy.state();
  });

  app.put("/api/local/network-proxy", async (request, reply) => {
    const caller = authorize(request, reply);
    if (!caller) return reply;
    if (!rooms.networkProxy)
      return reply.code(404).send({ ...errorText(serverText("error.networkProxy.disabled")) });
    const parsed = networkProxySettingsSchema.partial().safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    const patch = Object.fromEntries(
      Object.entries(parsed.data).filter(([, value]) => value !== undefined),
    ) as Partial<NetworkProxySettings>;
    try {
      const state = rooms.networkProxy.update(patch);
      audit(request, caller, { key: "im.audit.networkProxy" }, true);
      return state;
    } catch (error) {
      if (error instanceof ProxySettingsError)
        return reply.code(400).send({ ...errorText(serverText("error.networkProxy.invalid")) });
      throw error;
    }
  });

  /**
   * 对外访问地址（同 HIVE_PUBLIC_URL）：房主（本机或房主设备）都能改；经 Tailscale Funnel / Serve、
   * 反向代理转进来的请求带 forwarded 头、Host 也不是本机，没有设备令牌时 checkLocalRequest 一律不算本机。
   * 存好马上生效：邀请链接、接入命令、登录二维码、飞书卡片外链下一次生成时就用新地址
   */
  app.get("/api/local/public-url", async (request, reply) => {
    if (!authorize(request, reply, "owner", true)) return reply;
    if (!rooms.publicUrl)
      return reply.code(404).send({ ...errorText(serverText("error.feature.disabled")) });
    return rooms.publicUrl.state();
  });

  app.put("/api/local/public-url", async (request, reply) => {
    if (!authorize(request, reply, "owner", true)) return reply;
    if (!rooms.publicUrl)
      return reply.code(404).send({ ...errorText(serverText("error.feature.disabled")) });
    const parsed = updatePublicUrlRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    try {
      const state = rooms.publicUrl.set(parsed.data.url);
      request.log.info({ publicUrl: state.url ?? null }, "public URL changed");
      return state;
    } catch (error) {
      if (!(error instanceof PublicUrlError)) throw error;
      if (error.reason === "invalid")
        return reply.code(400).send({ ...errorText(serverText("error.publicUrl.invalid")) });
      if (error.reason === "saveFailed")
        return reply.code(500).send({
          ...errorText(serverText("error.publicUrl.saveFailed", { reason: error.detail ?? "" })),
        });
      return reply.code(409).send({
        ...errorText(
          serverText(error.reason === "host" ? "error.publicUrl.host" : "error.publicUrl.launch"),
        ),
      });
    }
  });

  app.get("/api/local/providers", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    return { providers: await supervisor!.providers() };
  });

  app.get<{ Querystring: { path?: string; drives?: string } }>(
    "/api/local/directories",
    async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      // drives=1：Windows 的「此电脑」，列出所有盘（盘符根目录往上一级）
      try {
        if (request.query.drives === "1") return await listDrives();
        return listDirectories(request.query.path);
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /**
   * 停掉这个 Server 会断掉什么：在运行的本机 Agent、在线或在重连的 IM 连接、别的电脑上 hive join 接进来的 Agent、
   * 手机和别的电脑上开着的页面、还没到点的定时任务。桌面端退出前问人时用（「退出后 Hive 会停止：3 个本机 Agent
   * 会下线、1 个飞书 / 微信连接会断开、2 个接进来的 Agent 会断开」，见 apps/desktop/src/background.ts）
   */
  app.get("/api/local/stop-impact", async (request, reply) => {
    if (!authorize(request, reply, "owner", true)) return reply;
    const running = new Set(["starting", "running", "restarting"]);
    return {
      localAgents: (supervisor?.list() ?? []).filter(
        (agent) => agent.pid != null && running.has(agent.status),
      ).length,
      ...(rooms.stopImpact?.() ?? {
        imConnections: 0,
        otherAgents: 0,
        remoteDevices: 0,
        schedules: 0,
      }),
    };
  });

  app.get("/api/local/agents", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const agents = supervisor!.list();
    const currentVersion = supervisor!.currentCodeVersion();
    return {
      agents,
      removedAgents: rooms.members?.removedAgents() ?? [],
      autoUpdate: supervisor!.autoUpdateEnabled(),
      ...(currentVersion ? { currentVersion } : {}),
    };
  });

  /** 自动更新开关：本机 Agent 落后于当前代码时，在空闲后自动重启 */
  app.put("/api/local/agents/auto-update", async (request, reply) => {
    const caller = authorize(request, reply);
    if (!caller) return reply;
    const parsed = localAgentAutoUpdateSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    supervisor!.setAutoUpdate(parsed.data.enabled);
    audit(request, caller, {
      key: parsed.data.enabled ? "im.audit.agentAutoUpdateOn" : "im.audit.agentAutoUpdateOff",
    });
    return { autoUpdate: supervisor!.autoUpdateEnabled() };
  });

  app.post("/api/local/launch-models", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const input = launchModelsRequestSchema.safeParse(request.body);
    if (!input.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    try {
      return await supervisor!.launchModels(
        input.data.provider,
        input.data.profileId,
        input.data.refresh,
        input.data.cwd,
        input.data.roomId ? rooms.roomWorkspace?.(input.data.roomId) : undefined,
      );
    } catch (error) {
      return fail(reply, error);
    }
  });

  function requiresClaudeLogin(selection: string) {
    return (
      selection === "official" ||
      (selection === "default" && rooms.runtimeProfiles?.hiveDefault() === "official")
    );
  }

  app.post("/api/local/agents", async (request, reply) => {
    const caller = authorize(request, reply);
    if (!caller) return reply;
    const parsed = createLocalAgentRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    try {
      if (
        parsed.data.provider === "claude" &&
        requiresClaudeLogin(parsed.data.profileId ?? "default")
      )
        await rooms.runtimeProfiles?.requireClaudeLogin();
      const { rejoinParticipantId, roomIdentity, name } = parsed.data;
      if (rejoinParticipantId || roomIdentity) {
        if (!rooms.members)
          throw new HiveError("MEMBER_NOT_FOUND", serverText("error.member.notFound"));
        if (rejoinParticipantId)
          rooms.members.requireRemoved(rejoinParticipantId, name, roomIdentity?.roomId);
        if (roomIdentity)
          roomIdentity.ownerName = rooms.members.identityOwner(
            roomIdentity.roomId,
            roomIdentity.ownerName,
          );
      }
      const { previewRoomId, roomScope } = parsed.data;
      if (previewRoomId && !agentJoinsRoom(roomScope, previewRoomId))
        throw new HiveError("MEMBER_NOT_FOUND", serverText("error.member.notFound"));
      const agent = supervisor!.create(
        parsed.data,
        previewRoomId ? rooms.roomWorkspace?.(previewRoomId) : undefined,
      );
      if (roomIdentity) rooms.members?.agentAppearanceChanged?.(agent.name);
      audit(
        request,
        caller,
        {
          key: "im.audit.agentCreated",
          params: { name: agent.name, provider: agent.provider, access: agent.access },
        },
        true,
      );
      return reply.code(201).send({ agent });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/local/members/:id/hide", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!z.string().uuid().safeParse(request.params.id).success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    try {
      if (!rooms.members)
        throw new HiveError("MEMBER_NOT_FOUND", serverText("error.member.notFound"));
      rooms.members.requireRemoved(request.params.id);
      rooms.members.hide(request.params.id);
      return { ok: true };
    } catch (error) {
      return fail(reply, error);
    }
  });

  for (const action of ["start", "stop", "restart"] as const) {
    app.post<{ Params: { id: string } }>(
      `/api/local/agents/:id/${action}`,
      async (request, reply) => {
        const caller = authorize(request, reply);
        if (!caller) return reply;
        const id = request.params.id;
        // 重启默认等它手上的任务做完；when=now 立即重启（网页上要先确认）
        const restartWhen = restartLocalAgentRequestSchema.safeParse(request.body ?? undefined);
        if (action === "restart" && !restartWhen.success)
          return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
        const now = restartWhen.success && restartWhen.data.when === "now";
        try {
          const agent =
            action === "start"
              ? supervisor!.startAgent(id)
              : action === "stop"
                ? await supervisor!.stop(id)
                : await supervisor![now ? "restart" : "restartWhenIdle"](id);
          const key = {
            start: "im.audit.agentStarted",
            stop: "im.audit.agentStopped",
            restart: "im.audit.agentRestarted",
          } as const;
          audit(
            request,
            caller,
            {
              key:
                action === "restart" && agent.restartWhenIdle
                  ? "im.audit.agentRestartQueued"
                  : key[action],
              params: { name: agent.name },
            },
            action !== "stop",
          );
          return { agent };
        } catch (error) {
          return fail(reply, error);
        }
      },
    );
  }

  /**
   * 给本机 Agent 换新会话（设置面板、成员右键菜单）：它在 roomId 这个房间里丢掉当前的会话，下一轮带完整
   * 上下文从新会话开始，聊天记录不动。不用下线重启；手上有任务时做完再换（queued）
   */
  app.post<{ Params: { id: string } }>(
    "/api/local/agents/:id/new-session",
    async (request, reply) => {
      const caller = authorize(request, reply);
      if (!caller) return reply;
      const parsed = newSessionLocalAgentRequestSchema.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        if (!rooms.newAgentSession) throw new Error("newAgentSession unavailable");
        const agent = supervisor!.get(request.params.id);
        const { queued, scoped } = await rooms.newAgentSession(
          parsed.data.roomId,
          agent.name,
          parsed.data.sessionId,
        );
        audit(
          request,
          caller,
          { key: "im.audit.agentNewSession", params: { name: agent.name } },
          true,
        );
        return { agent, queued, ...(scoped !== undefined ? { scoped } : {}) };
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /**
   * 接入前预览：某个 provider 在该目录下会加载的本机 MCP（只读配置）。
   * 估算开局 token 要真的连上各个 MCP（会起进程），走 POST …/measure，按 manage 校验。
   */
  async function mcpCandidates(
    request: FastifyRequest,
    reply: FastifyReply,
    input: { provider?: unknown; cwd?: unknown },
    measure: boolean,
  ) {
    const caller = authorize(request, reply);
    if (!caller) return reply;
    const provider = localAgentProviderSchema.safeParse(input.provider);
    if (!provider.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    if (measure) audit(request, caller, { key: "im.audit.mcpMeasured" });
    try {
      return await supervisor!.mcpCandidates(
        provider.data,
        (typeof input.cwd === "string" && input.cwd.trim()) || undefined,
        measure,
      );
    } catch (error) {
      return fail(reply, error);
    }
  }

  app.get<{ Querystring: { provider?: string; cwd?: string } }>(
    "/api/local/mcp",
    (request, reply) => mcpCandidates(request, reply, request.query, false),
  );
  app.post<{ Body: { provider?: unknown; cwd?: unknown } }>(
    "/api/local/mcp/measure",
    (request, reply) => mcpCandidates(request, reply, request.body ?? {}, true),
  );

  /** 这个 Agent 会加载的本机 MCP；POST …/measure 时逐个连上估算开局 token（较慢，会起进程） */
  async function mcpServers(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
    measure: boolean,
  ) {
    const caller = authorize(request, reply);
    if (!caller) return reply;
    if (measure) audit(request, caller, { key: "im.audit.mcpMeasured" });
    try {
      return await supervisor!.mcpServers(request.params.id, measure);
    } catch (error) {
      return fail(reply, error);
    }
  }

  app.get<{ Params: { id: string } }>("/api/local/agents/:id/mcp", (request, reply) =>
    mcpServers(request, reply, false),
  );
  app.post<{ Params: { id: string } }>("/api/local/agents/:id/mcp/measure", (request, reply) =>
    mcpServers(request, reply, true),
  );

  /** 运行时能用的模型：Agent 设置里选模型、失败任务上「换个模型重试」用；?refresh=1 重新拉 */
  app.get<{ Params: { id: string }; Querystring: { refresh?: string; roomId?: string } }>(
    "/api/local/agents/:id/models",
    async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      const room = roomIdSchema.optional().safeParse(request.query.roomId);
      if (!room.success)
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      try {
        const { id } = request.params;
        if (room.data && !agentJoinsRoom(supervisor!.get(id).roomScope, room.data))
          throw new HiveError("MEMBER_NOT_FOUND", serverText("error.member.notFound"));
        // 子会话和主对话共用房间配置。只读服务器绑定的工作区，不使用客户端指定的路径。
        return await supervisor!.models(
          id,
          request.query.refresh === "1",
          room.data ? rooms.roomWorkspace?.(room.data) : undefined,
        );
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /* 房主自己用 hive join 接进来的 Agent：网页上改模型、思考强度，Server 推给它的 Bridge，下一轮起生效 */
  const remoteAgents = rooms.remoteAgents;
  if (remoteAgents) {
    type RemoteParams = { Params: { roomId: string; name: string } };
    app.get<RemoteParams>("/api/local/rooms/:roomId/remote-agents/:name", (request, reply) => {
      if (!authorize(request, reply)) return reply;
      try {
        return remoteAgents.state(request.params.roomId, request.params.name);
      } catch (error) {
        return fail(reply, error);
      }
    });
    app.put<RemoteParams & { Body: unknown }>(
      "/api/local/rooms/:roomId/remote-agents/:name/settings",
      (request, reply) => {
        const caller = authorize(request, reply);
        if (!caller) return reply;
        const parsed = updateRemoteAgentSettingsRequestSchema.safeParse(request.body);
        if (!parsed.success)
          return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
        try {
          const state = remoteAgents.update(
            request.params.roomId,
            request.params.name,
            parsed.data,
          );
          if (parsed.data.model !== undefined)
            audit(
              request,
              caller,
              state.settings.model
                ? {
                    key: "im.audit.modelChanged",
                    params: { name: state.name, model: state.settings.model },
                  }
                : { key: "im.audit.modelDefault", params: { name: state.name } },
              true,
            );
          if (parsed.data.effort !== undefined)
            audit(
              request,
              caller,
              state.settings.effort
                ? {
                    key: "im.audit.effortChanged",
                    params: { name: state.name, effort: state.settings.effort },
                  }
                : { key: "im.audit.effortDefault", params: { name: state.name } },
              true,
            );
          return state;
        } catch (error) {
          return fail(reply, error);
        }
      },
    );
    app.get<RemoteParams & { Querystring: { refresh?: string } }>(
      "/api/local/rooms/:roomId/remote-agents/:name/models",
      async (request, reply) => {
        if (!authorize(request, reply)) return reply;
        try {
          return await remoteAgents.models(
            request.params.roomId,
            request.params.name,
            request.query.refresh === "1",
          );
        } catch (error) {
          return fail(reply, error);
        }
      },
    );
  }

  /** 这个 Agent 在房间里的会话：能不能在终端里接着它、用什么命令 */
  function sessionFor(id: string, roomId: string | undefined, sessionScope?: string) {
    const agent = supervisor!.get(id);
    const session = roomId ? rooms.agentSession?.(roomId, agent.name, sessionScope) : undefined;
    // 终端只知道 CLI 全局配置，不能在那里把独立会话交给另一个供应商。
    const command =
      session &&
      !agent.profilePendingRestart &&
      (!agent.resolvedProfileId || agent.resolvedProfileId === "cli")
        ? resumeCommand({
            provider: agent.provider,
            sessionId: session.sessionId,
            cwd: session.cwd,
            platform: process.platform,
          })
        : undefined;
    return { agent, session, command };
  }

  app.get<{ Params: { id: string }; Querystring: { roomId?: string; sessionId?: string } }>(
    "/api/local/agents/:id/session",
    async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      try {
        const sessionScope =
          typeof request.query.sessionId === "string" &&
          roomSessionScopeSchema.safeParse(request.query.sessionId).success
            ? request.query.sessionId
            : undefined;
        const { session, command } = sessionFor(
          request.params.id,
          request.query.roomId,
          sessionScope,
        );
        return session && command
          ? {
              available: true,
              sessionId: session.sessionId,
              cwd: session.cwd,
              command,
              busy: session.busy,
            }
          : { available: false };
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /**
   * 在这台电脑上开终端，接着 Agent 在这个房间的同一个会话（只限本机）。
   * 它正在执行时不开：两边同时写一个会话会把上下文搅乱。
   */
  app.post<{
    Params: { id: string };
    Body: { roomId?: unknown; force?: unknown; sessionId?: unknown };
  }>("/api/local/agents/:id/terminal", async (request, reply) => {
    const caller = authorize(request, reply, "here");
    if (!caller) return reply;
    const roomId = typeof request.body?.roomId === "string" ? request.body.roomId : undefined;
    const sessionScope =
      typeof request.body?.sessionId === "string" &&
      roomSessionScopeSchema.safeParse(request.body.sessionId).success
        ? request.body.sessionId
        : undefined;
    try {
      const { agent, session, command } = sessionFor(request.params.id, roomId, sessionScope);
      if (!session || !command) {
        return reply.code(409).send({
          ...errorText(serverText("error.terminal.noSession", { agent: agent.name })),
          code: "SESSION_UNAVAILABLE",
        });
      }
      // 执行中也能打开（人想看它做到哪了），只是先提醒一次，确认后带 force 再来
      if (session.busy && request.body?.force !== true) {
        return reply.code(409).send({
          ...errorText(serverText("error.terminal.agentBusy", { agent: agent.name })),
          code: "AGENT_BUSY",
          command,
        });
      }
      await (rooms.openTerminal ?? openTerminal)(command);
      audit(request, caller, { key: "im.audit.terminalOpened", params: { name: agent.name } });
      return { opened: true, command };
    } catch (error) {
      if (error instanceof Error && !(error instanceof HiveError)) {
        return reply.code(500).send({ error: error.message, code: "TERMINAL_FAILED" });
      }
      return fail(reply, error);
    }
  });

  /**
   * 产物和聊天里的附件：用本机应用打开，或在访达 / 资源管理器里选中（只限本机房主）。
   * 附件按 sha256 存，先按原文件名放一份副本再打开或选中，看到的是正常文件名。
   * 程序、脚本这类打开会运行代码的类型只能选中，不直接打开。审计只记谁、哪个房间、哪个附件、做了什么，不记内容。
   */
  app.post<{ Params: { roomId: string; attachmentId: string }; Body: { mode?: unknown } }>(
    "/api/local/rooms/:roomId/attachments/:attachmentId/open",
    async (request, reply) => {
      const caller = authorize(request, reply, "here");
      if (!caller) return reply;
      const mode = request.body?.mode;
      if (
        (mode !== "open" && mode !== "reveal") ||
        !rooms.roomAttachment ||
        !rooms.attachmentFilesDir
      )
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      const { roomId, attachmentId } = request.params;
      try {
        const item = rooms.roomAttachment(roomId, attachmentId);
        // 先按原名判断，免得放了副本才拒绝；放好后再按磁盘上的实际文件名核一次（系统按它决定用什么程序打开）
        const blocked = (name: string) => mode === "open" && !canOpenWithDefaultApp(name);
        if (blocked(item.name))
          throw new HiveError(
            "ATTACHMENT_OPEN_BLOCKED",
            serverText("error.attachment.openBlocked"),
          );
        const file = await placeNamedCopy(rooms.attachmentFilesDir, roomId, item).catch(
          (error: NodeJS.ErrnoException) => {
            // 附件库里的文件已被清理
            if (error.code === "ENOENT" && error.path === item.filePath)
              throw new HiveError("ATTACHMENT_GONE", serverText("error.attachment.gone"));
            throw error;
          },
        );
        if (blocked(path.basename(file)))
          throw new HiveError(
            "ATTACHMENT_OPEN_BLOCKED",
            serverText("error.attachment.openBlocked"),
          );
        await (mode === "open"
          ? (rooms.openWithDefaultApp ?? openWithDefaultApp)(file)
          : (rooms.revealInFolder ?? revealInFolder)(file));
        request.log.info(
          {
            attachmentFiles: {
              room: roomId,
              by: "local-owner",
              action: mode,
              attachment: attachmentId,
            },
          },
          "attachment opened on this computer",
        );
        return { opened: true, name: path.basename(file) };
      } catch (error) {
        if (error instanceof HiveError) {
          const status =
            {
              ATTACHMENT_OPEN_BLOCKED: 400,
              ATTACHMENT_REVOKED: 410,
              ATTACHMENT_GONE: 410,
            }[error.code] ?? 404;
          return reply.code(status).send(hiveErrorBody(error));
        }
        return reply.code(500).send({
          error: error instanceof Error ? error.message : String(error),
          code: "OPEN_FAILED",
        });
      }
    },
  );

  /**
   * 房间绑定的工作区目录（只限本机房主，要本机凭证）：桌面端主进程选附件时拿它当对话框的起始目录，
   * 不信网页传来的路径。只回路径本身，不列目录内容。
   */
  app.get<{ Params: { roomId: string } }>(
    "/api/local/rooms/:roomId/workspace",
    async (request, reply) => {
      if (!authorize(request, reply, "here")) return reply;
      if (!rooms.roomWorkspace)
        return reply.code(404).send({ ...errorText(serverText("error.feature.disabled")) });
      try {
        return { workspace: rooms.roomWorkspace(request.params.roomId) ?? null };
      } catch (error) {
        if (error instanceof HiveError) return reply.code(404).send(hiveErrorBody(error));
        throw error;
      }
    },
  );

  /**
   * 在这台电脑的访达 / 资源管理器里显示工作区里的文件（只限本机房主）：
   * 文件本来就在本机，没法在网页里预览的直接去文件夹里打开，不用再下载一份。只选中，不打开、不执行。
   */
  app.post<{ Params: { roomId: string }; Body: { source?: unknown; path?: unknown } }>(
    "/api/local/rooms/:roomId/workspace/reveal",
    async (request, reply) => {
      const caller = authorize(request, reply, "here");
      if (!caller) return reply;
      const source = typeof request.body?.source === "string" ? request.body.source : "workspace";
      const file = typeof request.body?.path === "string" ? request.body.path : "";
      if (!rooms.workspaceFile || !file)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        const real = await rooms.workspaceFile(request.params.roomId, source, file);
        await (rooms.revealInFolder ?? revealInFolder)(real);
        request.log.info(
          {
            workspaceFiles: {
              room: request.params.roomId,
              by: "local-owner",
              action: "reveal",
              source,
              path: file,
            },
          },
          "workspace file revealed",
        );
        return { revealed: true };
      } catch (error) {
        if (error instanceof HiveError) {
          const status =
            error.code === "WORKSPACE_PATH_NOT_FOUND"
              ? 404
              : error.code.startsWith("WORKSPACE_")
                ? 400
                : 404;
          return reply.code(status).send(hiveErrorBody(error));
        }
        return reply.code(500).send({
          error: error instanceof Error ? error.message : String(error),
          code: "REVEAL_FAILED",
        });
      }
    },
  );

  app.put<{ Params: { id: string } }>("/api/local/agents/:id/rooms", async (request, reply) => {
    const caller = authorize(request, reply);
    if (!caller) return reply;
    const scope = agentRoomScopeSchema.safeParse(request.body);
    if (!scope.success || !rooms.members?.changeScope)
      return reply.code(400).send(errorText(serverText("error.request.invalid")));
    try {
      const agent = supervisor!.get(request.params.id);
      rooms.members.changeScope(agent.name, scope.data);
      audit(request, caller, { key: "im.audit.agentRooms", params: { name: agent.name } }, true);
      return { agent: supervisor!.get(agent.id) };
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.put<{ Params: { id: string } }>("/api/local/agents/:id/settings", async (request, reply) => {
    const caller = authorize(request, reply);
    if (!caller) return reply;
    const parsed = updateLocalAgentSettingsRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    try {
      const before = supervisor!.get(request.params.id);
      // 老网页不带版本，只允许为沿用 CLI 的成员写模型。检查与实际写入之间不能 await。
      if (
        isGoogleAgent(before.provider) &&
        parsed.data.model !== undefined &&
        (parsed.data.profileRevision ?? "cli") !== (before.profileRevision ?? "cli")
      )
        return reply.code(409).send({
          ...errorText(serverText("error.runtimeProfiles.changed")),
          code: "RUNTIME_PROFILE_CHANGED",
        });
      if (
        before.provider === "claude" &&
        parsed.data.profileId &&
        requiresClaudeLogin(parsed.data.profileId)
      )
        await rooms.runtimeProfiles?.requireClaudeLogin();
      const agent = supervisor!.updateSettings(request.params.id, parsed.data);
      if (parsed.data.profileId !== undefined && before.profileId !== agent.profileId)
        request.log.info(
          { agentId: agent.id, profileId: agent.profileId },
          "local agent profile changed",
        );
      // 头像或模型变了（「自动」头像按模型认厂商）：各房间成员列表里的头像跟着换
      if (
        (parsed.data.avatar !== undefined && before.avatar !== agent.avatar) ||
        (parsed.data.model !== undefined && before.model !== agent.model)
      )
        rooms.members?.agentAppearanceChanged?.(agent.name);
      if (before.access !== agent.access || before.cwd !== agent.cwd)
        audit(
          request,
          caller,
          agent.access === "read-only"
            ? {
                key: "im.audit.accessChangedReadOnly",
                params: { name: agent.name, access: { key: `im.access.${agent.access}` } },
              }
            : {
                key: "im.audit.accessChanged",
                params: {
                  name: agent.name,
                  access: { key: `im.access.${agent.access}` },
                  cwd: agent.cwd ?? "",
                },
              },
          true,
        );
      // 只改了权限、工作目录：上面已经记过
      if (
        parsed.data.model === undefined &&
        parsed.data.effort === undefined &&
        parsed.data.mcpDisabled === undefined &&
        parsed.data.autoSteer === undefined &&
        parsed.data.compactWindow === undefined &&
        parsed.data.cacheTtl === undefined
      )
        return { agent };
      const contextChanged =
        parsed.data.compactWindow !== undefined || parsed.data.cacheTtl !== undefined;
      if (contextChanged)
        audit(
          request,
          caller,
          {
            key: "im.audit.contextChanged",
            params: {
              name: agent.name,
              window: String(agent.compactWindow ?? CLAUDE_COMPACT_WINDOW_DEFAULT),
              ttl: agent.cacheTtl ?? "auto",
            },
          },
          true,
        );
      // 只改了上下文设置：上面已经记过
      if (
        contextChanged &&
        parsed.data.model === undefined &&
        parsed.data.effort === undefined &&
        parsed.data.mcpDisabled === undefined &&
        parsed.data.autoSteer === undefined
      )
        return { agent };
      // 模型和思考强度常在一次保存里一起改：各记一笔
      if (parsed.data.effort !== undefined && parsed.data.model !== undefined)
        audit(
          request,
          caller,
          agent.effort
            ? { key: "im.audit.effortChanged", params: { name: agent.name, effort: agent.effort } }
            : { key: "im.audit.effortDefault", params: { name: agent.name } },
          true,
        );
      audit(
        request,
        caller,
        parsed.data.model !== undefined
          ? agent.model
            ? { key: "im.audit.modelChanged", params: { name: agent.name, model: agent.model } }
            : { key: "im.audit.modelDefault", params: { name: agent.name } }
          : parsed.data.effort !== undefined
            ? agent.effort
              ? {
                  key: "im.audit.effortChanged",
                  params: { name: agent.name, effort: agent.effort },
                }
              : { key: "im.audit.effortDefault", params: { name: agent.name } }
            : {
                key:
                  parsed.data.mcpDisabled !== undefined
                    ? "im.audit.mcpChanged"
                    : parsed.data.autoSteer
                      ? "im.audit.autoSteerOn"
                      : "im.audit.autoSteerOff",
                params: { name: agent.name },
              },
        true,
      );
      return { agent };
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** 改名：正忙时拒绝（LOCAL_AGENT_BUSY），重名时拒绝（LOCAL_AGENT_NAME_TAKEN）；改好后用新名字重启 */
  app.post<{ Params: { id: string } }>("/api/local/agents/:id/rename", async (request, reply) => {
    const caller = authorize(request, reply);
    if (!caller) return reply;
    const parsed = renameLocalAgentRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({
        ...errorText(serverText("error.localAgent.nameInvalid")),
        code: "LOCAL_AGENT_NAME_INVALID",
      });
    try {
      const previous = supervisor!.get(request.params.id).name;
      const agent = await supervisor!.rename(request.params.id, parsed.data.name);
      if (agent.name !== previous)
        audit(
          request,
          caller,
          { key: "im.audit.agentRenamed", params: { previous, name: agent.name } },
          true,
        );
      return { agent };
    } catch (error) {
      return fail(reply, error);
    }
  });

  async function deleteAgent(request: FastifyRequest, caller: LocalCaller, agent: LocalAgent) {
    await supervisor!.remove(agent.id);
    const disconnected = rooms.members?.agentRemoved?.(agent.name);
    audit(request, caller, { key: "im.audit.agentDeleted", params: { name: agent.name } }, true);
    await disconnected;
  }

  // 成员菜单必须带原连接的确认。独立路径使旧 Server 无法忽略校验而执行普通删除。
  app.post<{ Params: { id: string } }>(
    "/api/local/agents/:id/remove-member",
    async (request, reply) => {
      const caller = authorize(request, reply);
      if (!caller) return reply;
      const input = removeAgentMemberRequestSchema.safeParse(request.body);
      if (!input.success)
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      try {
        const agent = supervisor!.get(request.params.id);
        const expected = input.data;
        if (
          agent.status !== expected.status ||
          agent.pid !== expected.pid ||
          agent.startedAt !== expected.startedAt ||
          !rooms.members?.canRemove?.(agent, expected)
        ) {
          return reply.code(409).send({
            code: "AGENT_MEMBER_CHANGED",
            ...errorText(serverText("error.localAgent.memberChanged")),
          });
        }
        // 归属核实和修改范围或开始停止进程之间不能等待异步操作。
        if (expected.scope === "room") {
          if (!rooms.members.changeScope)
            return reply.code(400).send(errorText(serverText("error.request.invalid")));
          rooms.members.changeScope(
            agent.name,
            withAgentRoom(agent.roomScope, expected.roomId, false),
          );
          audit(
            request,
            caller,
            { key: "im.audit.agentRooms", params: { name: agent.name } },
            true,
          );
        } else {
          await deleteAgent(request, caller, agent);
        }
        return reply.code(204).send();
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.delete<{ Params: { id: string } }>("/api/local/agents/:id", async (request, reply) => {
    const caller = authorize(request, reply);
    if (!caller) return reply;
    try {
      await deleteAgent(request, caller, supervisor!.get(request.params.id));
      return reply.code(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** 清空房间：不可恢复，和启动进程同级；房主设备上清空时推到 IM */
  app.post<{ Params: { roomId: string }; Body: { username?: unknown } }>(
    "/api/local/rooms/:roomId/clear",
    async (request, reply) => {
      const caller = authorize(request, reply);
      if (!caller) return reply;
      const username = request.body?.username;
      if (typeof username !== "string" || !username.trim()) {
        return reply.code(400).send({ ...errorText(serverText("error.request.missingActor")) });
      }
      const body = roomClearRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        const { username: actor, ...options } = body.data;
        const removed = rooms.clearRoom(request.params.roomId, actor, options);
        audit(
          request,
          caller,
          { key: "im.audit.roomCleared", params: { room: request.params.roomId } },
          true,
        );
        return { removed };
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /** 删除房间前的预览：会删掉多少、正在跑的任务、任务目录登记和 IM 默认房间怎么处理 */
  app.get<{ Params: { roomId: string } }>(
    "/api/local/rooms/:roomId/delete-preview",
    async (request, reply) => {
      if (!authorize(request, reply)) return reply;
      if (!rooms.roomDeletePreview) return reply.code(404).send({ error: "Unavailable" });
      const query = expectedRoomSchema.safeParse(request.query);
      if (!query.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        return await rooms.roomDeletePreview(request.params.roomId, query.data.expectedCreatedAt);
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /** 彻底删除房间（不用先归档）：不可恢复，和清空房间同级；要输入房间名确认，房主设备上删除时推到 IM */
  app.post<{ Params: { roomId: string }; Body: unknown }>(
    "/api/local/rooms/:roomId/delete",
    async (request, reply) => {
      const caller = authorize(request, reply);
      if (!caller) return reply;
      if (!rooms.deleteRoom) return reply.code(404).send({ error: "Unavailable" });
      const body = roomDeleteRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        const deleted = await rooms.deleteRoom(request.params.roomId, {
          ...body.data,
          via: caller.kind === "device" ? `device:${caller.name}` : "local",
        });
        audit(
          request,
          caller,
          { key: "im.audit.roomDeleted", params: { room: request.params.roomId } },
          true,
        );
        return { deleted } satisfies RoomDeleteResponse;
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /** 房间占多大、按什么保留（房间设置里的「消息保留」） */
  app.get<{ Params: { roomId: string } }>(
    "/api/local/rooms/:roomId/storage",
    async (request, reply) => {
      if (!authorize(request, reply, "owner", true)) return reply;
      if (!rooms.storage) return reply.code(404).send({ error: "Unavailable" });
      const query = expectedRoomSchema.safeParse(request.query);
      if (!query.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        rooms.storage.checkRoom(request.params.roomId, query.data.expectedCreatedAt);
        return rooms.storage.room(request.params.roomId);
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.put<{ Params: { roomId: string }; Body: unknown }>(
    "/api/local/rooms/:roomId/attachment-quota",
    async (request, reply) => {
      const caller = authorize(request, reply, "owner", true);
      if (!caller) return reply;
      if (!rooms.storage) return reply.code(404).send({ error: "Unavailable" });
      const body = roomAttachmentQuotaRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      try {
        const room = request.params.roomId;
        rooms.storage.checkRoom(room, body.data.expectedCreatedAt);
        const storage = rooms.storage.setAttachmentQuota(room, body.data.quotaBytes);
        audit(
          request,
          caller,
          {
            key: "im.audit.roomAttachmentQuota",
            params: { room, mb: storage.attachmentQuotaBytes / (1024 * 1024) },
          },
          false,
        );
        return storage;
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.put<{ Params: { roomId: string }; Body: unknown }>(
    "/api/local/rooms/:roomId/attachment-rolling",
    async (request, reply) => {
      const caller = authorize(request, reply, "owner", true);
      if (!caller) return reply;
      if (!rooms.storage) return reply.code(404).send({ error: "Unavailable" });
      const body = roomAttachmentRollingRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      try {
        const room = request.params.roomId;
        const { enabled, expectedCreatedAt } = body.data;
        rooms.storage.checkRoom(room, expectedCreatedAt);
        const storage = rooms.storage.setAttachmentRolling(room, enabled);
        audit(
          request,
          caller,
          {
            key: enabled ? "im.audit.attachmentRollingOn" : "im.audit.attachmentRollingOff",
            params: { room },
          },
          enabled,
        );
        return storage;
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.post<{ Params: { roomId: string }; Body: unknown }>(
    "/api/local/rooms/:roomId/attachment-notice/dismiss",
    async (request, reply) => {
      if (!authorize(request, reply, "owner", true)) return reply;
      if (!rooms.storage) return reply.code(404).send({ error: "Unavailable" });
      const body = roomAttachmentDismissRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      try {
        rooms.storage.checkRoom(request.params.roomId, body.data.expectedCreatedAt);
        return rooms.storage.dismissAttachmentNotice(request.params.roomId, body.data.id);
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.post<{ Params: { roomId: string }; Body: unknown }>(
    "/api/local/rooms/:roomId/attachments-preview",
    async (request, reply) => {
      if (!authorize(request, reply, "owner", true)) return reply;
      if (!rooms.storage) return reply.code(404).send({ error: "Unavailable" });
      const body = roomAttachmentPreviewRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      try {
        rooms.storage.checkRoom(request.params.roomId, body.data.expectedCreatedAt);
        const scope: RoomAttachmentPruneScope =
          "days" in body.data
            ? { days: body.data.days }
            : "hours" in body.data
              ? { hours: body.data.hours }
              : { before: body.data.before };
        return rooms.storage.previewAttachments(request.params.roomId, scope);
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.post<{ Params: { roomId: string }; Body: unknown }>(
    "/api/local/rooms/:roomId/attachments-prune",
    async (request, reply) => {
      const caller = authorize(request, reply, "owner", true);
      if (!caller) return reply;
      if (!rooms.storage) return reply.code(404).send({ error: "Unavailable" });
      const body = roomAttachmentPruneRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      try {
        const room = request.params.roomId;
        rooms.storage.checkRoom(room, body.data.expectedCreatedAt);
        const { storage, count } = rooms.storage.pruneAttachments(room, body.data);
        audit(
          request,
          caller,
          "days" in body.data
            ? body.data.days === 0
              ? { key: "im.audit.roomAttachmentsPrunedAll", params: { room, count } }
              : {
                  key: "im.audit.roomAttachmentsPruned",
                  params: {
                    room,
                    age: { key: "im.audit.days", params: { days: body.data.days } },
                    count,
                  },
                }
            : "hours" in body.data
              ? {
                  key: "im.audit.roomAttachmentsPruned",
                  params: {
                    room,
                    age: { key: "im.audit.hours", params: { hours: body.data.hours } },
                    count,
                  },
                }
              : {
                  key: "im.audit.roomAttachmentsPrunedBefore",
                  params: {
                    room,
                    before: formatAuditDateTime(body.data.before),
                    count,
                  },
                },
          true,
        );
        return storage;
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /** 改消息保留：改短了会马上删掉超过期限的，和清空房间同级，房主设备上改时推到 IM */
  app.put<{ Params: { roomId: string }; Body: unknown }>(
    "/api/local/rooms/:roomId/retention",
    async (request, reply) => {
      const caller = authorize(request, reply, "owner", true);
      if (!caller) return reply;
      if (!rooms.storage) return reply.code(404).send({ error: "Unavailable" });
      const body = updateRoomRetentionRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        const { expectedCreatedAt, ...input } = body.data;
        rooms.storage.checkRoom(request.params.roomId, expectedCreatedAt);
        const retention = "reset" in input ? null : input;
        const storage = rooms.storage.setRetention(request.params.roomId, retention);
        audit(
          request,
          caller,
          {
            key: "im.audit.roomRetention",
            params: {
              room: request.params.roomId,
              retention: !retention
                ? { key: "im.audit.retention.default" }
                : retention.days === null
                  ? { key: "im.audit.retention.forever" }
                  : {
                      key:
                        retention.scope === "passive"
                          ? "im.audit.retention.passive"
                          : "im.audit.retention.all",
                      params: { days: retention.days },
                    },
            },
          },
          Boolean(retention?.days),
        );
        return storage;
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /** 手动删除 N 天前的消息之前：会删多少条、多少附件、大约多大 */
  app.post<{ Params: { roomId: string }; Body: unknown }>(
    "/api/local/rooms/:roomId/prune-preview",
    async (request, reply) => {
      if (!authorize(request, reply, "owner", true)) return reply;
      if (!rooms.storage) return reply.code(404).send({ error: "Unavailable" });
      const body = roomPruneRequestSchema
        .omit({ username: true, before: true })
        .safeParse(request.body);
      if (!body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        rooms.storage.checkRoom(request.params.roomId, body.data.expectedCreatedAt);
        return await rooms.storage.prunePreview(request.params.roomId, body.data);
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /** 手动删除 N 天前的消息：不可恢复，和清空房间同级，房主设备上删时推到 IM */
  app.post<{ Params: { roomId: string }; Body: unknown }>(
    "/api/local/rooms/:roomId/prune",
    async (request, reply) => {
      const caller = authorize(request, reply, "owner", true);
      if (!caller) return reply;
      if (!rooms.storage) return reply.code(404).send({ error: "Unavailable" });
      const body = roomPruneRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        rooms.storage.checkRoom(request.params.roomId, body.data.expectedCreatedAt);
        const result = await rooms.storage.prune(request.params.roomId, body.data);
        audit(
          request,
          caller,
          {
            key: "im.audit.roomPruned",
            params: {
              room: request.params.roomId,
              age: { key: "im.audit.days", params: { days: body.data.days } },
              count: result.messages,
            },
          },
          true,
        );
        return result;
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /** 数据目录用量（设置 →「这台电脑」） */
  app.get("/api/local/storage", async (request, reply) => {
    if (!authorize(request, reply, "owner", true)) return reply;
    if (!rooms.storage) return reply.code(404).send({ error: "Unavailable" });
    return rooms.storage.dataUsage();
  });

  /** 老库手动整理（「这台电脑」里的「整理数据库」）：期间 Hive 暂停响应几秒 */
  app.post("/api/local/storage/compact", async (request, reply) => {
    const caller = authorize(request, reply, "owner", true);
    if (!caller) return reply;
    if (!rooms.storage) return reply.code(404).send({ error: "Unavailable" });
    try {
      const usage = await rooms.storage.compact();
      request.log.info({ caller: caller.kind }, "database compacted by owner");
      return usage;
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>("/api/local/agents/:id/logs", async (request, reply) => {
    // 日志里可能有路径或密钥片段：设备上查看也记审计日志
    const caller = authorize(request, reply);
    if (!caller) return reply;
    audit(request, caller, { key: "im.audit.logsViewed" });
    try {
      return { lines: supervisor!.logs(request.params.id) };
    } catch (error) {
      return fail(reply, error);
    }
  });
  return (request: FastifyRequest, reply: FastifyReply) =>
    !!authorize(request, reply, "owner", true);
}

function formatAuditDateTime(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
