import { GithubConnections } from "./github-connections.js";
import { ActionsWatches } from "./actions-watch.js";
import {
  artifactsQuerySchema,
  connectGithubSchema,
  updateGithubConnectionSchema,
  serverText,
  type RoomClearOptions,
  type RoomDeletePreview,
  type RoomDeleteRequest,
  type RoomPrunePreview,
  type RoomPruneResult,
  type RoomRetentionScope,
  type RoomDeleteResponse,
  type ModelCatalogResponse,
  todoInputSchema,
  todoUpdateSchema,
  renderServerText,
  isResumableUnknown,
  agentConfirmedEnded,
  isAgentOutdated,
  type AgentCodeVersion,
  type AgentWorkspace,
  type AgentHiveTools,
  type AgentContextStatus,
  type AgentLastModel,
  type AgentUsage,
  type AgentCliJob,
  type AgentAvatar,
  modelVendor,
  resolveAgentAvatar,
  FEDERATION_FEATURES,
  FEDERATION_V,
} from "@superhive/protocol";
import { errorText, hiveErrorBody, wsText } from "./texts.js";
import { safeLogDetail, withSafeErrorLogging } from "./log-safety.js";
import {
  resolveRoom,
  resolveSession,
  roomCandidatesText,
  roomsNamedLike,
  sessionsNamedLike,
} from "./room-lookup.js";
import { observeRuntime } from "./runtime-observation.js";
import { feedbackInfo, hostDiagnostics } from "./feedback-info.js";
import type { NpmUpdates } from "./npm-updates.js";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { existsSync, rmSync, statSync } from "node:fs";
import { userFs, userFsPromises } from "./user-fs.js";
import { appendVary, staticCacheControl } from "./static-web.js";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  LIMITS,
  clientEventSchema,
  clientErrorReportSchema,
  telemetryClientRequestSchema,
  parseMentions,
  stripUnsafeCharacters,
  agentJoinsRoom,
  withAgentRoom,
  createRoomRequestSchema,
  updateRoomRequestSchema,
  roomGroupPinIdSchema,
  roomPinsRequestSchema,
  readStateUpdateSchema,
  whiteboardArchiveRequestSchema,
  createGuestAgentRequestSchema,
  guestHandoffRedeemRequestSchema,
  addGuestRoomRequestSchema,
  updateGuestRequestSchema,
  createInviteRequestSchema,
  redeemInviteRequestSchema,
  renewAccessRequestSchema,
  startImLoginRequestSchema,
  updateAgentIdentityRequestSchema,
  connectMailboxRequestSchema,
  markMailRequestSchema,
  MAIL_FLAGS_MAX_IDS,
  MAIL_MARK_DIRECT_MAX,
  MAIL_MARK_MAX_IDS,
  mailUidSchema,
  mailValiditySchema,
  setMailFlagsRequestSchema,
  updateMailboxRequestSchema,
  setImDeliveryLevelRequestSchema,
  updateImGroupRequestSchema,
  setImLocaleRequestSchema,
  setImScopeRequestSchema,
  setImCrossRoomAllRequestSchema,
  setImAutoRouteRequestSchema,
  setImRoomRequestSchema,
  submitImLoginCodeRequestSchema,
  updateOnboardingRequestSchema,
  tourSeenRequestSchema,
  whatsNewSeenRequestSchema,
  parseVersion,
  releasePageUrl,
  type ImChannel,
  type MailMarkResult,
  type ChatMessage,
  type ClientEvent,
  type Invocation,
  type InvocationBlockReason,
  type Participant,
  type RoomSummary,
  type Schedule,
  type SearchMember,
  type GuestRoomsResponse,
  type Invite,
  type SearchMembersResponse,
  type SearchResponse,
  type GuestServer,
  type ServerEvent,
  type ServerText,
  type ServerTextParam,
  type WireServerText,
  isServerTextKey,
  zhText,
  type TraceStep,
  DEFAULT_CACHE_WRITE_ALERT_TOKENS,
  keepAwakeSettingsSchema,
  explainInvocationState,
  formatInvocationStateForAgent,
  type ShareUrl,
  type PublicUrlState,
  isTaskDirectoryEntry,
  AGENT_FEATURES,
  COMPACT_TOOLS_FEATURE,
  roomSessionScopeSchema,
  runtimeReasoningEfforts,
  type RemoteAgentState,
  countsAsUnread,
  MENTION_PREVIEW_MAX,
} from "@superhive/protocol";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import type { RawData, WebSocket } from "ws";
import { z } from "zod";
import { AGENT_INSTRUCTIONS } from "./agent-instructions.js";
import {
  CONTINUATION_READY_STATUSES,
  HiveDatabase,
  HiveError,
  TERMINAL_INVOCATION_STATUSES,
  type CreateMessageInput,
  type CreateMessageResult,
  type DeferredQuestion,
  type LocalAgentRename,
  type RoomRelay,
  type StoredParticipantQuota,
} from "./database.js";
import { ToolInputError } from "./tool-input-error.js";
import { adaptGeminiToolList } from "./gemini-tool-schema.js";
import {
  createHiveMcpServer,
  observeMcpToolList,
  type AskHumanInput,
  type AttachmentReadResult,
  type CreateSessionResult,
  type InboxDigest,
  type IncidentToolReport,
  type PostToRoomResult,
} from "./hive-mcp.js";
import { pickInbox } from "./inbox.js";
import { mailNoticeNote, readMessageContent } from "./message-content.js";
import { gitBranch } from "./git-branch.js";
import {
  WorktreeManager,
  worktreeGit,
  worktreeRepository,
  type DependencySettings,
} from "./worktrees.js";
import { worktreeOccupancy } from "./worktree-occupancy.js";
import { registerWorkspaceFileRoutes } from "./workspace-files-routes.js";
import {
  eventWithoutWorkspace,
  participantWithoutWorkspace,
  roomWithoutWorkspace,
} from "./workspace-visibility.js";
import {
  checkPluginSchema,
  PluginDataError,
  PluginRecords,
  type PluginActor,
} from "./plugin-records.js";
import {
  PluginRegistry,
  registerPluginRoomRoutes,
  type PluginMarketService,
  type PluginRegistryRoom,
} from "./plugins.js";
import { PluginMarket } from "./plugin-market.js";
import { readOnlyGit, resolveInside } from "./workspace-files.js";
import {
  LocalAgentSupervisor,
  STOP_GRACE_MS,
  autoSteerKey,
  resolveWorkspace,
  type LocalAgentEndReason,
  type LocalAgentSupervisorOptions,
} from "./local-agents.js";
import { MobileDevices, mobileOrigin } from "./mobile-devices.js";
import { registerMobileRoutes } from "./mobile-routes.js";
import { registerLocalAgentRoutes } from "./local-routes.js";
import { BridgeRequestError, BridgeRequests } from "./bridge-requests.js";
import {
  RemoteAgentSettingsStore,
  RemoteModelRequests,
  RemoteModelsError,
} from "./remote-agent-settings.js";
import type { RunJoinCli } from "./remote-join-routes.js";
import type { RuntimeCredentialStore } from "./runtime-credentials.js";
import type { SkillMarket } from "./skill-market.js";
import type { AgentCliManager } from "./agent-clis.js";
import { KeepAwake } from "./keep-awake.js";
import { countConnectionImpact } from "./stop-impact.js";
import {
  NetworkProxy,
  planProxyEnv,
  readSystemProxy,
  type StoredNetworkProxy,
  type SystemProxyReader,
} from "./network-proxy.js";
import { ModelCatalog } from "./model-catalog.js";
import { VoiceModel } from "./voice-model.js";
import { registerVoiceRoutes } from "./voice-routes.js";
import { ReleaseNotes } from "./release-notes.js";
import { WhatsNew } from "./whats-new.js";
import { hostBypassesProxy, proxiedFetch, type FetchFn, type ProxyTarget } from "./proxy-fetch.js";
import { OwnerDevices, isOwnerDeviceToken } from "./owner-devices.js";
import { Onboarding } from "./onboarding.js";
import { Tours } from "./tours.js";
import {
  OWNER_PASSWORD_MAX,
  OWNER_PASSWORD_MIN,
  OwnerPassword,
  ownerPasswordProblem,
} from "./owner-password.js";
import {
  LOCAL_SECRET_FILENAME,
  checkLocalOwnerRequest,
  checkLocalRequest,
  ensureLocalSecret,
  isLauncherRequest,
  writeLocalSecret,
} from "./local-access.js";
import { mergeShareUrls } from "./share-urls.js";
import { NearbyService, type NearbyServiceOptions } from "./nearby.js";
import { registerNearbyRoutes } from "./nearby-routes.js";
import {
  GuestRooms,
  GuestRoomsPostIdentityError,
  GuestRoomsStore,
  type GuestRoomTarget,
} from "./guest-rooms.js";
import { RemoteAttachments } from "./remote/attachments.js";
import { RemotePeers, type RemotePeersOptions } from "./remote/peers.js";
import { GuestPostError, type GuestSocketFactory } from "./guest-room-post.js";
import type { RemoteFetch } from "./remote-join-core.js";
import {
  AccessStore,
  earlierDeadline,
  endedState,
  expiresAtFrom,
  inviteLinkState,
  isGuestToken,
  type AccessSession,
  type ResolvedAccess,
  type ResolvedSession,
} from "./access-store.js";
import {
  AttachmentStore,
  publicAttachment,
  type AttachmentForward,
  type StoredAttachment,
} from "./attachment-store.js";
import { AttachmentSpace } from "./attachment-space.js";
import {
  RoomPruner,
  RoomRetentionService,
  retentionCutoff,
  type PruneOutcome,
} from "./room-retention.js";
import { listRoomArtifacts } from "./room-artifacts.js";
import { SlicedQueue } from "./sliced-queue.js";
import { slowOps, slowOpsSettingsFromEnv, type SlowOpsSettings } from "./slow-ops.js";
import {
  registerIncidentSecret,
  classifyClientError,
  classifyInvocation,
  classifyProtocolError,
  classifyServerError,
  redact,
} from "./incidents.js";
import { IncidentStore } from "./incident-store.js";
import { Telemetry, type TelemetryOptions } from "./telemetry.js";
import {
  TELEMETRY_AGENT_PROVIDERS,
  telemetryRunMode,
  type TelemetryUpdateFailure,
} from "./telemetry-core.js";
import { IncidentDesk, type IncidentGit } from "./incident-desk.js";
import { ImHub } from "./im/im-hub.js";
import { RemoteLinks, type LinkTimings } from "./remote/links.js";
import { remoteKeyOf } from "./remote/remote-key.js";
import { claudeLocator, claudeRoomGuesser, type RoomGuesser } from "./im/im-room-guess.js";
import { ImStore } from "./im/im-store.js";
import { SecretBox } from "./im/secret-box.js";
import type { RuntimeLoginSpawner } from "./runtime-login.js";
import { RuntimeProfileStore, type RuntimeProfileStoreOptions } from "./runtime-profiles.js";
import { MailStore } from "./mail/mail-store.js";
import { MailHub } from "./mail/mail-hub.js";
import {
  compactUids,
  realMailClients,
  replySubject,
  type MailClients,
  type MailDraft,
  type MailFolder,
} from "./mail/mailbox.js";
import type { StoredMailbox } from "./mail/mail-store.js";
import type { ImChannelDriver } from "./im/types.js";
import { AgentTunnelManager, type AgentTunnelManagerOptions } from "./agent-tunnels.js";

/**
 * admin：持有共享 join token 的房主与其 Agent（房主页面只在 Server 所在电脑上拿到它），
 * 或房主在其他设备上的登录（deviceId）；
 * guest：凭限时邀请进入的访客（可以有好几个房间）或访客带入的 Agent（只有一个房间），
 * 只能访问 rooms 里的房间，一个都不剩时失效。
 */
type GuestPrincipal = {
  kind: "guest";
  /** 令牌是谁：类型（人 / Agent）、名字、访客身份，以及各房间的那一行（含已结束的） */
  access: ResolvedAccess;
  /** 现在能进的房间 → 这个房间那一行 */
  rooms: ReadonlyMap<string, ResolvedSession>;
};
type Principal = { kind: "admin"; deviceId?: string } | GuestPrincipal;

/** 令牌的现状换成访客身份；一个房间都进不了时返回 undefined */
function guestPrincipal(access: ResolvedAccess): GuestPrincipal | undefined {
  const rooms = new Map<string, ResolvedSession>();
  for (const grant of access.grants) {
    if (grant.state === "active") rooms.set(grant.session.roomId, grant);
  }
  return rooms.size > 0 ? { kind: "guest", access, rooms } : undefined;
}

/** 访客默认在哪个房间：第一次加入的那个还能进就是它，不然是最早加入、现在还能进的 */
function homeGrant(principal: GuestPrincipal): ResolvedSession {
  const home = principal.access.identity?.homeRoomId;
  return (home ? principal.rooms.get(home) : undefined) ?? principal.rooms.values().next().value!;
}

type Connection = {
  gitProject?: string;
  socket: WebSocket;
  participant?: Participant;
  principal?: Principal;
  lastHeartbeat: number;
  /** 连接来自 Server 所在的这台电脑（握手时按网络层 isLocalNetwork 判断；本机 Agent 也走这里） */
  local: boolean;
  /** 仅本机管家拉起的 Bridge 带有，不进入公开成员信息。 */
  localLaunchId?: string;
  /** 连接具备本机房主凭证（或 --trust-loopback）；推送慢操作和故障提醒时再核对一次 */
  localOwner: boolean;
  /** Agent 加入时上报的代码版本 */
  version?: AgentCodeVersion | undefined;
  /** Agent 加入时上报的本房间工作目录 */
  workspace?: AgentWorkspace | undefined;
  /** Agent 上报 Hive 工具（MCP）连不上；连上了就清掉 */
  hiveTools?: AgentHiveTools | undefined;
  /** 只存在房主的 Agent 连接上，绝不写进公共成员记录。 */
  quota?: Participant["quota"];
  /** 仅在当前读数来自手动查询时保留，用于重连后补确认。 */
  quotaRequestId?: string;
  quotaRefresh?: Participant["quotaRefresh"];
  /** Bridge 加入时声明的可选能力（AGENT_FEATURES）；旧版 Bridge 没有 */
  features?: string[] | undefined;
  /** 当前连接实际在执行的消息及派发轮次。空表表示没有执行批次，旧 Bridge 不上报。 */
  turn?: Map<string, number>;
  /** 按房间会话（"main" 或子会话 UUID）记录当前实际在执行的消息及派发轮次（并发 Bridge 上报）。 */
  turnsBySession?: Map<string, Map<string, number>>;
  /** 还在加入队列里排着的消息数：加入完成前收到的消息跟在后面按顺序处理 */
  queued?: number;
  /** 经「接入远端 Agent」的长连接进来的：只能用 Hive 交给这个远端的那份凭证加入（tunnelSession 是它的会话） */
  tunnel?: { sessionId: string | undefined };
  /**
   * 别的 Hive 替这个人连着的后台连接（participant.join 带 background，只认人）：只收未读、@、房间变化。
   * 不进 onlineByName、不改在线状态、不当成正在看这个房间，也不给它新建成员记录；只能发心跳和 message.ack
   */
  background?: boolean;
};

export type ConfiguredUrl = string | (() => string);

export function resolveUrl(value: ConfiguredUrl): string {
  return (typeof value === "function" ? value() : value).replace(/\/$/, "");
}

/**
 * 本来就要等的接口（按「方法 + 路由模板」）：不记成慢请求。查申请结果的长轮询；按地址加附近的 Hive
 * （对方地址填错、没开机时要等连接超时，没写端口还要再试一个端口，慢的是对方那台，不是这台 Server）
 */
const LONG_POLL_ROUTES = new Set(["GET /api/nearby/knocks/:id", "POST /api/nearby/peers"]);

export type BuildAppOptions = {
  npmUpdates?: NpmUpdates;
  databasePath?: string;
  token?: string;
  /** 对外地址；传函数时每次用到现取（按当前网卡推算的地址会随换网变化） */
  publicUrl?: ConfiguredUrl;
  /**
   * publicUrl 是按网卡推算的、不是人配置的：从别的地址打开网页时，生成给房主看的链接和命令
   * 改用浏览器当前访问的地址（云服务器上网卡是内网 IP，房主是用公网 IP 打开的）。
   * 传函数时每次现取：房主在设置里填了对外访问地址后就不再是推算的
   */
  publicUrlDetected?: boolean | (() => boolean);
  /**
   * 设置 → 设备里的「对外访问地址」（GET / PUT /api/local/public-url，只限本机房主）。
   * 生效的值要经 publicUrl / publicUrlDetected / shareUrls 用出去，见 public-url-setting.ts 的 publicUrlOptions
   */
  publicUrlSetting?: { state(): PublicUrlState; set(url: string): PublicUrlState };
  /**
   * 发给别人的链接还能用哪些地址（局域网、Tailscale、对外地址），每次用到现取；
   * 只给房主（GET /api/share-urls），见 share-urls.ts
   */
  shareUrls?: () => ShareUrl[];
  /** 预置房主密码（HIVE_OWNER_PASSWORD）：启动时和已存的不同就换成它 */
  ownerPassword?: string;
  /** hive start 等启动程序的口令：凭它在本机取一次性设置链接、设房主密码 */
  launcherToken?: string;
  /** 网页地址（开发时是 Vite 的端口）；飞书卡片上的「在网页查看」用它，缺省同 publicUrl */
  webUrl?: ConfiguredUrl;
  /**
   * 开发时网页（Vite）的端口：那个页面发给 Server 的本机请求照样放行。webUrl 跟着对外地址变
   * （填了 https 的 Funnel 地址就是 443），只靠它的端口会把 Vite 页面当成跨站
   */
  devWebPort?: string;
  agentCommandPrefix?: string;
  /** 桌面端起的 Server（index.ts 读 HIVE_PUBLIC_URL_MANAGED 后把变量删了，所以显式传）：/api/meta 的运行方式报「桌面端自带」 */
  launchedByDesktop?: boolean;
  instanceId?: string;
  /** 测试可传 { stream } 收集日志（例如核对密钥没有写进日志） */
  logger?: FastifyServerOptions["logger"];
  heartbeatTimeoutMs?: number;
  /** 等 Bridge 回答「换新会话」的时限（毫秒），默认 10 秒；测试可调小 */
  agentNewSessionTimeoutMs?: number;
  /** 扫描超时调用的间隔；测试可调小 */
  invocationSweepMs?: number;
  /**
   * 任务线后台巡检：启动后多久第一次扫、每次扫完隔多久再扫（毫秒），默认 60 秒 / 60 秒。
   * 一次要对每条任务线跑七八条 git，九十多条就是六七百个子进程，在 macOS 上每次拉起都要同步占住主线程几毫秒
   */
  worktreeScan?: { initialDelayMs?: number; intervalMs?: number };
  /** 检查房间工作区 git 分支变化的间隔；测试可调小 */
  branchCheckMs?: number;
  /** 在本机终端里打开 Agent 会话；测试里替换掉，不真的开窗口 */
  openTerminal?: (command: string) => Promise<void>;
  /** 后台运行官方订阅登录命令（`claude auth login`）；测试里替换掉，不真的拉起浏览器 */
  spawnRuntimeLogin?: RuntimeLoginSpawner;
  runtimeLoginTimeoutMs?: number;
  runtimeLoginGraceMs?: number;
  /** 在访达 / 资源管理器里选中文件；测试里替换掉，不真的打开 */
  revealInFolder?: (file: string) => Promise<void>;
  /** 用系统默认应用打开文件；测试里替换掉，不真的打开 */
  openWithDefaultApp?: (file: string) => Promise<void>;
  /** 附件按原文件名放副本的目录（本机打开、在访达中显示用）；省略时放在数据库旁的 files/（内存数据库用临时目录） */
  attachmentFilesDir?: string;
  /** 超时扫描使用的时钟；测试用来模拟时间流逝 */
  now?: () => number;
  /** 检查访客会话到期的间隔；测试可调小 */
  accessSweepMs?: number;
  staticDir?: string;
  /**
   * 外部 IM 渠道（飞书、个人微信）的驱动；省略即不提供「连接 IM」（测试默认关闭），由 index.ts 注入。
   */
  imDrivers?: Partial<Record<ImChannel, ImChannelDriver>>;
  /**
   * 飞书私聊「智能分配」用的小模型；省略时有 agentClis 就用本机 Claude Code（claude -p），
   * 没有就只按关键词匹配。false 关掉小模型，测试注入替身
   */
  imRoomGuesser?: RoomGuesser | false;
  /** 小模型最多等多久（毫秒），到点按关键词匹配；测试缩短 */
  imRoomGuessTimeoutMs?: number;
  /** 邮箱连接器（QQ 邮箱、网易邮箱、Gmail）；省略即不提供（测试默认关闭），由 index.ts 注入。clients 只在测试里替换 */
  mail?: {
    clients?: MailClients;
    /** 代发邮件的申请多久作废，默认 24 小时；只在测试里改短 */
    approvalMs?: number;
  };
  /** 熄屏后保持在线（macOS 起 caffeinate）；测试里默认关闭，避免真的阻止睡眠 */
  keepAwake?: boolean;
  /**
   * 有副作用的启动（拉起 / 接管本机 Agent、连 IM、补发定时任务和续接、防睡眠、使用统计）等端口绑定成功后
   * 由 index.ts 调 app.startServices() 再做：两个 Server 同时启动时，绑不上端口退出的那个什么都还没动，
   * 不会先拉起一批 Agent、连上飞书长连接才退出。绑上之后、启动做完之前来的请求先等着（/health 回 503 starting），
   * 对外和以前「做完才开始监听」一样。省略时（测试）在 onReady 里做。
   */
  startAfterListen?: boolean;
  /**
   * 本机 Agent 的网络代理；测试里默认关闭（免得读到跑测试的机器的系统代理和环境变量），
   * 传对象打开并注入系统代理和环境
   */
  networkProxy?: false | { readSystem?: SystemProxyReader; env?: () => NodeJS.ProcessEnv };
  /**
   * models.dev 模型资料库（价格、显示名、上下文窗口的兜底）。默认缓存在数据目录的 models-dev.json、按底栏代理联网；
   * 测试里默认关闭，false 也关闭
   */
  modelCatalog?: ModelCatalog | false;
  /** 语音输入的识别模型。默认存在数据目录的 voice/、按底栏代理联网；测试里默认关闭，false 也关闭 */
  voiceModel?: VoiceModel | false;
  /** GitHub Actions 只查询公开运行。测试注入响应，生产环境走底栏代理。 */
  actionsFetch?: FetchFn;
  /**
   * 发布说明摘要（更新后「已更新到 x」卡片、网页版更新弹窗的「本版改动」），从 GitHub Release 拿、按底栏代理联网。
   * 测试里默认关闭（拿不到，notes 是 null），false 也关闭
   */
  releaseNotes?: ReleaseNotes | false;
  /**
   * 带到别人房间的 Agent 清单（~/.superhive/remote-joins）；省略即不提供（测试默认关闭，免得读写真实的清单），
   * 由 index.ts 注入
   */
  remoteJoins?: { dir: string; runJoinCli?: RunJoinCli };
  /**
   * 我以访客身份加入的别人的房间（网页版侧栏列出，见 guest-rooms.ts）存在哪个文件：默认数据目录的
   * guest-rooms.json，false 关掉（沙箱、内存数据库默认关）
   */
  guestRoomsFile?: string | false;
  /** 替网页版向别人的 Hive 发请求用的 fetch（测试换成假的） */
  guestRoomsFetch?: RemoteFetch;
  /** hive_room_post 发到别的 Hive 上的房间时连对方 /ws 用的（测试换成带「另一台电脑」请求头的） */
  guestRoomsSocket?: GuestSocketFactory;
  /** 发到别的 Hive 上的房间最多等多久（测试里缩短；省略 20 秒） */
  guestRoomsPostTimeoutMs?: number;
  /**
   * 连别人服务器的那一层（remote/peers.ts）：测试里给请求多带 x-forwarded-for（让对方按别的电脑来的访客对待，
   * 见 remote/test-pair.ts）、缩短超时；省略用默认的
   */
  remotePeers?: Pick<
    RemotePeersOptions,
    "headers" | "timeoutMs" | "requestsPerSecond" | "resolve" | "localAddresses"
  >;
  /** 别人房间附件的缓存目录；省略放在 guest-rooms.json 旁边的 remote-cache */
  remoteCacheDir?: string;
  /** 每台别人服务器一条的后台连接（remote/links.ts）：false 不开；timings 测试里缩短 */
  remoteLinks?: false | { timings?: Partial<LinkTimings> };
  /** 本机系统：连不上别的 Hive 时只在 Mac 上提本地网络权限（测试注入；省略用 process.platform） */
  platform?: NodeJS.Platform;
  /**
   * 接入的远端 Agent（agent-tunnels.ts，Hive 主动连出去的长连接）。默认开着（沙箱里关），false 关掉；
   * 测试可以传重连、超时的参数
   */
  agentTunnels?:
    | false
    | Partial<
        Pick<
          AgentTunnelManagerOptions,
          "retry" | "pairTimeoutMs" | "helloTimeoutMs" | "keepAliveMs"
        >
      >;
  /** 运行时全局配置里的地址和密钥；省略即不提供（测试默认关闭，免得读写真实的 ~/.claude、~/.codex），由 index.ts 注入 */
  runtimeCredentials?: RuntimeCredentialStore;
  /** 多套供应商：测试注入 cc-switch 目录、钥匙串查询等 */
  runtimeProfileOptions?: Pick<
    RuntimeProfileStoreOptions,
    "ccSwitchDir" | "keychainHas" | "platform" | "now"
  >;
  /** 从网上搜索、下载 skill；省略用真实网络，测试注入替身 */
  skillMarket?: SkillMarket;
  /** 本机 Agent CLI 的检测与升级；省略即不提供（测试默认关闭，免得真的跑登录 shell、查 npm），由 index.ts 注入 */
  agentClis?: AgentCliManager;
  /** IM 凭据加密密钥文件；省略时用进程内随机密钥（重启后已保存的连接需要重新扫码） */
  imKeyPath?: string;
  /** 附件文件目录；省略时放在数据库旁的 attachments/（内存数据库用临时目录） */
  attachmentsDir?: string;
  /** 每个房间附件总量、每个上传者未发送暂存量（字节）；省略用 LIMITS 里的默认值 */
  roomAttachmentQuotaBytes?: number;
  pendingAttachmentQuotaBytes?: number;
  /** 清理过期上传与无引用文件的间隔；测试可调小 */
  attachmentSweepMs?: number;
  /** 按各房间的消息保留设置每天删旧消息；false 不跑（测试里手动调 runRoomRetention） */
  roomRetention?: boolean;
  /** 启动后多久跑第一次，默认 60 秒 */
  roomRetentionDelayMs?: number;
  /**
   * 本机 Agent：允许本机房主在网页上一键拉起 `hive join` 子进程。
   * 省略即关闭（测试默认关闭），由 index.ts 按运行方式注入 CLI 路径。
   */
  /**
   * 交接标记文件：Server 关闭时它存在（且是刚写的），说明只是换代重启（dev 代码更新），
   * 本机 Agent 不随之结束，由下一个 Server 接管；不存在则照常结束本机 Agent。
   */
  handoverFile?: string;
  /** 慢操作阈值与保留条数；省略时读 HIVE_SLOW_OP_MS 等环境变量，再缺省用默认值 */
  slowOps?: Partial<SlowOpsSettings>;
  /**
   * 故障单派修用的源码仓库（Server 自己的代码所在的 git 仓库）：读在跑的提交、核对修复有没有合入。
   * 省略时用这份源码所在的仓库（不是从源码跑的就没有）；false 关闭，这时只归类计数、不派修。
   */
  incidentRepo?: string | false;
  localAgents?: Omit<
    LocalAgentSupervisorOptions,
    | "database"
    | "joinToken"
    | "isAgentOnline"
    | "isNameInUse"
    | "runningVersion"
    | "busyAgentNames"
    | "onCurrentVersionChange"
  >;
  /**
   * 沙箱预览（HIVE_SANDBOX=1，给 Agent 做 UI 验证用）：数据往往是真实数据的副本，所以这里硬关掉
   * 一切会碰到外面的东西，不靠删数据保证——IM 不连、本机 Agent 不起、定时任务不发、
   * 任务目录不建不删不自动清理、不开终端、不阻止睡眠、不读写运行时全局配置。
   */
  sandbox?: boolean;
  /** 插件原型：插件目录（docs/research/plugin-system.md）；省略即不开放插件 */
  plugins?: { dir: string; hostVersion: string; registryUrl?: string };
  /** 插件市场服务；测试可注入替身，沙箱模式默认关闭 */
  pluginMarket?: PluginMarketService;
  /**
   * 匿名使用统计：数据目录（~/.superhive/telemetry）等。省略即不记（测试默认关闭，免得读写真实的目录），
   * 由 index.ts 注入；版本、运行方式、心跳统计由这里补上
   */
  telemetry?: Omit<
    TelemetryOptions,
    "version" | "runMode" | "sandbox" | "snapshot" | "usage" | "log"
  >;
  /**
   * 新任务目录自动准备依赖（按锁文件安装，失败退回软链主目录）。省略或 false 时关闭（测试默认关闭，
   * 免得每个建任务线的用例都去跑安装）；由 index.ts 按 HIVE_WORKTREE_DEPS 打开。
   */
  worktreeDependencies?: DependencySettings | false;
  /**
   * 附近的 SuperHive（nearby.ts）：局域网里用 mDNS 互相发现、把邀请直接发到对方。省略即关闭（测试默认关闭，
   * 免得真的发组播），由 index.ts 按监听的地址和端口打开；沙箱预览一律关。mdns / http 只在测试里替换
   */
  nearby?: Pick<NearbyServiceOptions, "port" | "listenHost"> &
    Partial<
      Pick<
        NearbyServiceOptions,
        | "mdns"
        | "http"
        | "knockHttp"
        | "hello"
        | "computerName"
        | "interfaces"
        | "browseIdleMs"
        | "requeryMs"
        | "staleMs"
      >
    >;
  /**
   * 默认主 Agent：没有主 Agent 的房间里有 Agent 上线时自动设一个，自动设的被删除或移出时顺延给下一个在线的。
   * 省略或 false 时关闭（测试默认关闭，免得每个有 Agent 加入的用例都多出一条提示）；由 index.ts 打开。
   * delayMs：第一个 Agent 上线后等这么久再挑，同时进来的几个里优先本机的；isLocal 给测试用，默认按本机 Agent 列表判断
   */
  autoLead?: boolean | { delayMs?: number; isLocal?: (name: string) => boolean };
  /** 本机密钥文件路径（~/.superhive/local-secret）；省略时仅当显式给出文件 databasePath 才写入同目录 */
  localSecretPath?: string;
  /** 测试可显式指定本机密钥；省略时每次启动随机生成 */
  localSecret?: string;
  /**
   * 兼容旧版行为：仅凭回环地址、无代理头、本机 Host 就认作本机房主（--trust-loopback / HIVE_TRUST_LOOPBACK=1）。
   * 默认关闭；不要在反向代理或纯 TCP 转发后面开启。
   */
  trustLoopback?: boolean;
};

function participantKey(roomId: string, username: string): string {
  return `${roomId}:${username.toLocaleLowerCase()}`;
}

function send(socket: WebSocket, event: ServerEvent): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
}

/**
 * 同一个事件发给很多连接：只序列化一次。两百多条连接时每条各 JSON.stringify 一遍，
 * 一条调用状态变化就要在主线程上花几十毫秒
 */
function sender(event: ServerEvent): (socket: WebSocket) => void {
  let payload: string | undefined;
  return (socket) => {
    if (socket.readyState !== socket.OPEN) return;
    payload ??= JSON.stringify(event);
    socket.send(payload);
  };
}

function headerString(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Agent 身份头（X-Hive-Room / X-Hive-Agent-Name）：HTTP 头只能放 Latin-1，客户端把中文名等按 URI 编码后发来，
 * 这里解码；老客户端发的原样 ASCII 名字解码后不变，解码失败（名字里本来就有单独的 %）就按原样用。
 */
function identityHeader(value: string | string[] | undefined): string | undefined {
  const raw = headerString(value);
  if (raw === undefined) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

type UrlRequest = {
  protocol: string;
  headers: Record<string, string | string[] | undefined>;
};

/** Host 头只认「主机名或 IP + 可选端口」：带路径、用户名、空格等的一律不用 */
const HOST_HEADER =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/i;

/**
 * 浏览器当前访问的地址（scheme://host[:port]），只用来生成给这个请求者自己看的链接和命令。
 * Host 不合法、是本机回环地址（在 Server 所在电脑上用 localhost 打开，链接要给别的设备用）时返回 undefined。
 * 经 HTTPS 反向代理时认 X-Forwarded-Proto（只接受 http / https）。
 */
export function browserOrigin(request: UrlRequest): string | undefined {
  const host = request.headers.host;
  if (typeof host !== "string" || host.length > 300 || !HOST_HEADER.test(host)) return undefined;
  if (LOOPBACK_HOST.test(host)) return undefined;
  const port = /:(\d+)$/.exec(host)?.[1];
  if (port && Number(port) > 65_535) return undefined;
  const forwarded = request.headers["x-forwarded-proto"];
  const proto =
    typeof forwarded === "string" && /^https?$/i.test(forwarded.split(",")[0]!.trim())
      ? forwarded.split(",")[0]!.trim().toLowerCase()
      : request.protocol === "https"
        ? "https"
        : "http";
  return `${proto}://${host.toLowerCase()}`;
}

/**
 * 给请求者生成链接时用的对外地址：人配置了 public URL 就用它；
 * 没配置（或只是按网卡推算的）时，从别的地址打开就用浏览器当前访问的地址，在本机用 localhost 打开用推算的地址。
 */
function requestPublicUrl(
  request: UrlRequest,
  configuredUrl?: ConfiguredUrl,
  detected = false,
): string {
  if (configuredUrl && !detected) return resolveUrl(configuredUrl);
  const origin = browserOrigin(request);
  if (origin) return origin;
  if (configuredUrl) return resolveUrl(configuredUrl);
  const host = request.headers.host;
  return `${request.protocol}://${typeof host === "string" && HOST_HEADER.test(host) ? host : "localhost:8787"}`;
}

/** Agent CLI 安装、升级失败的说明键 → 使用统计里的失败类别 */
const AGENT_CLI_FAILURES: Readonly<Record<string, TelemetryUpdateFailure>> = {
  "error.agentCli.timeout": "timeout",
  "error.agentCli.stalled": "stalled",
  "error.agentCli.exitCode": "exit_code",
  "error.agentCli.spawnFailed": "spawn_failed",
  "error.agentCli.versionUnknown": "version_unknown",
  "error.agentCli.versionUnchanged": "version_unchanged",
  "error.agentCli.installBroken": "install_broken",
};

export function agentCliUpdateResult(job: AgentCliJob): Record<string, string> {
  return {
    kind: "agent_cli",
    target: job.tool,
    action: job.action,
    outcome: job.state === "succeeded" ? "success" : "failure",
    ...(job.state === "succeeded"
      ? {}
      : { reason: AGENT_CLI_FAILURES[job.reasonText?.key ?? ""] ?? "unknown" }),
  };
}

/** 里程碑在白板上留多久再自动归档 */
const MILESTONE_ARCHIVE_MS = 3 * 24 * 60 * 60_000;

/**
 * 接入的远端 Agent 经隧道能用的接口（方法 + 路由模板）：Bridge 和 Hive MCP 用到的就这些。
 * 本机管理（/api/local/*）、建房间、邀请、设置一律不放行；别的接口哪天 Bridge 用上了再加
 */
const TUNNEL_ROUTES = new Set([
  "GET /health",
  "GET /agent.md",
  "GET /ws",
  "POST /mcp",
  "GET /mcp",
  "DELETE /mcp",
  "GET /api/rooms",
  "GET /api/rooms/:roomId/messages",
  "GET /api/rooms/:roomId/participants",
  "GET /api/rooms/:roomId/whiteboard",
  "GET /api/rooms/:roomId/attachments",
  "POST /api/rooms/:roomId/attachments",
  "GET /api/attachments/:id",
]);

/** 「所有房间的进展」里每个房间最多带几条里程碑（最近的） */
const OVERVIEW_MILESTONES = 10;

/** 每个人记着的「看过的任务提醒」：最多几条、留多久 */
const seenInvocationsLimit = 200;
const seenInvocationsMaxAgeMs = 3 * 24 * 60 * 60_000;

const roomParamsSchema = z.object({
  roomId: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .max(64),
});
/**
 * 读房间消息的三种游标，只能给一种：afterSeq 往后补拉（默认从头）、messageId 从这条起往后、
 * beforeSeq 往前翻页（对话流往上翻时取上一页）
 */
const messagesQuerySchema = z
  .object({
    sessionId: z.union([z.string().uuid(), z.literal("main"), z.literal("all")]).optional(),
    messageId: z.string().uuid().optional(),
    afterSeq: z.coerce.number().int().min(0).optional(),
    beforeSeq: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(200),
  })
  .refine(
    (query) =>
      [query.messageId, query.afterSeq, query.beforeSeq].filter((value) => value !== undefined)
        .length <= 1,
  );
/** 空串当作没给：网页清掉筛选时可能带着空参数 */
const optionalParam = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((value) => (typeof value === "string" && !value.trim() ? undefined : value), schema);
/** 关键词、房间、发送人至少给一样；只给房间或发送人时按时间倒序列出；sessionId 只能配 roomId 用 */
const searchQuerySchema = z
  .object({
    q: optionalParam(z.string().trim().max(200).optional()),
    roomId: optionalParam(roomParamsSchema.shape.roomId.optional()),
    sessionId: optionalParam(z.union([z.string().uuid(), z.literal("main")]).optional()),
    sender: optionalParam(z.string().trim().max(64).optional()),
    beforeSeq: optionalParam(z.coerce.number().int().min(1).optional()),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .refine((query) => Boolean(query.q || query.roomId || query.sender))
  .refine((query) => !query.sessionId || Boolean(query.roomId));
/** 给了房间只列这个房间里发过言的 */
const searchMembersQuerySchema = z.object({
  roomId: optionalParam(roomParamsSchema.shape.roomId.optional()),
});
const mentionsQuerySchema = z.object({
  username: z.string().trim().min(1).max(32),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
const roomsQuerySchema = z.object({
  agent: z.string().trim().min(1).max(32).optional(),
  includeArchived: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
});

/** 有没有新鲜的交接标记（不删除），关闭前判断要不要先让本机 Agent 下线 */
function handoverPending(file: string | undefined): boolean {
  if (!file) return false;
  try {
    return Date.now() - statSync(file).mtimeMs < 2 * 60_000;
  } catch {
    return false;
  }
}

/** 交接标记只在写入后 2 分钟内有效，用后即删，避免过期的标记让真正的关闭也留下进程 */
function consumeHandover(file: string | undefined): boolean {
  if (!file) return false;
  try {
    const fresh = Date.now() - statSync(file).mtimeMs < 2 * 60_000;
    rmSync(file, { force: true });
    return fresh;
  } catch {
    return false;
  }
}

/** hive_incident_report 里按 status 必填的字段 */
/** 有值才带上这个字段（exactOptionalPropertyTypes 下不能写 undefined） */
function optionalSeq<K extends string>(
  key: K,
  value: number | undefined,
): Partial<Record<K, number>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, number>);
}

function requiredField(value: string | undefined, name: string): string {
  if (!value?.trim()) {
    throw new HiveError("INVALID_INPUT", serverText("error.incident.fieldRequired", { name }));
  }
  return value.trim();
}

/** 这份 Server 源码所在的 git 仓库根目录；从打包产物跑（npx）时没有 */
function sourceRepository(): string | undefined {
  if (!import.meta.dirname.endsWith(`${path.sep}src`)) return undefined;
  const root = path.resolve(import.meta.dirname, "../../..");
  return existsSync(path.join(root, ".git")) ? root : undefined;
}

async function currentCommit(repo: string): Promise<string | undefined> {
  try {
    const result = await worktreeGit(repo, ["rev-parse", "HEAD"]);
    const commit = result.stdout.trim();
    return result.code === 0 && /^[0-9a-f]{40}$/.test(commit) ? commit : undefined;
  } catch {
    return undefined;
  }
}

/** 故障单核对修复用的 git 查询；没有源码仓库时都答「不知道」 */
function incidentGit(repo: string | undefined, running: string | undefined): IncidentGit {
  return {
    async containsFix({ commit, shortId }) {
      if (!repo || !running) return undefined;
      try {
        if (commit && /^[0-9a-fA-F]{7,40}$/.test(commit)) {
          const ancestor = await worktreeGit(repo, [
            "merge-base",
            "--is-ancestor",
            commit,
            running,
          ]);
          if (ancestor.code === 0) return true;
        }
        // 变基、压缩后提交号变了：按提交信息里的「Incident: 短号」找
        const found = await worktreeGit(repo, [
          "log",
          running,
          "-n",
          "1",
          "--format=%H",
          "-F",
          `--grep=Incident: ${shortId}`,
        ]);
        return found.code === 0 ? found.stdout.trim().length > 0 : undefined;
      } catch {
        return undefined;
      }
    },
    async changedFiles(commit) {
      if (!repo || !running || !/^[0-9a-fA-F]{7,40}$/.test(commit)) return undefined;
      try {
        const resolved = await worktreeGit(repo, [
          "rev-parse",
          "--verify",
          "--quiet",
          `${commit}^{commit}`,
        ]);
        if (resolved.code !== 0) return undefined;
        const full = resolved.stdout.trim();
        // 和主分支比：在跑的代码可能比主分支旧，拿它比会把别人后来合入的改动也算到这个修复头上
        let mainline = running;
        for (const branch of ["main", "master"]) {
          const tip = await worktreeGit(repo, [
            "rev-parse",
            "--verify",
            "--quiet",
            `refs/heads/${branch}`,
          ]);
          if (tip.code === 0) {
            mainline = tip.stdout.trim();
            break;
          }
        }
        const base = await worktreeGit(repo, ["merge-base", mainline, full]);
        if (base.code !== 0) return undefined;
        const diff = await worktreeGit(repo, [
          "diff",
          "--name-status",
          "--no-renames",
          "-z",
          base.stdout.trim(),
          full,
        ]);
        if (diff.code !== 0) return undefined;
        const parts = diff.stdout.split("\0").filter(Boolean);
        const changes: Array<{ status: string; file: string }> = [];
        for (let index = 0; index + 1 < parts.length; index += 2) {
          changes.push({ status: parts[index]!, file: parts[index + 1]! });
        }
        return changes;
      } catch {
        return undefined;
      }
    },
  };
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    // 错误对象换成安全的写法：平台 SDK 的 axios 错误里有带 token 的请求头（见 log-safety.ts）
    logger: withSafeErrorLogging(options.logger ?? false),
    bodyLimit: LIMITS.maxClientPayloadBytes,
  });
  if (
    options.databasePath !== ":memory:" ||
    (options.attachmentsDir != null && options.attachmentFilesDir != null)
  ) {
    return configureApp(app, options);
  }

  // 内存库的默认附件和原名副本共用本实例独占的临时目录。
  // 只回收这里创建的根目录，显式指定的路径由调用方管理。
  const root = userFs.mkdtempSync(path.resolve(tmpdir(), "hive-server-"));
  const cleanup = async () => {
    try {
      await userFsPromises.rm(root, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      app.log.warn({ err }, "Failed to remove temporary attachment directory");
    }
  };
  // onClose 按注册的逆序执行，让使用附件的服务先关闭。
  app.addHook("onClose", cleanup);
  try {
    return await configureApp(app, options, root);
  } catch (error) {
    // 启动失败时调用方拿不到 app，没法调用 close。
    await cleanup();
    throw error;
  }
}

async function configureApp(
  app: FastifyInstance,
  options: BuildAppOptions,
  tempRoot?: string,
): Promise<FastifyInstance> {
  const sandbox = options.sandbox === true;
  const databasePath = options.databasePath ?? "./data/hive.sqlite";
  slowOps.configure({ ...slowOpsSettingsFromEnv(), ...options.slowOps }, app.log);
  // 主线程卡顿检测：HTTP 处理函数同步跑的那一段记下路由名，卡住时说得出是哪个请求
  const stopStallWatch = slowOps.watchStalls();
  app.addHook("onRoute", (route) => {
    const handler = route.handler as (this: unknown, ...args: unknown[]) => unknown;
    const methods = Array.isArray(route.method) ? route.method.join(",") : route.method;
    const name = `${methods} ${route.url}`;
    route.handler = function (this: unknown, ...args: unknown[]) {
      return slowOps.sync(name, () => handler.apply(this, args));
    } as typeof route.handler;
  });
  // 请求的路由模板作为里面锁、git 调用的来源；处理完（开始发响应前）超过阈值记一条。
  // 只记路由模板和状态码，不记实际路径、查询串；被接管的 /mcp、/ws 记不到，MCP 工具另在 hive-mcp 里记
  app.addHook("onRequest", (request, _reply, done) => {
    const roomId = (request.params as { roomId?: unknown } | undefined)?.roomId;
    slowOps.within(
      {
        source: `${request.method} ${request.routeOptions.url ?? "(unmatched)"}`,
        roomId: typeof roomId === "string" ? roomId : undefined,
      },
      done,
    );
  });
  /** 有副作用的启动做完了没有（见 BuildAppOptions.startAfterListen）；没推迟时一开始就算做完 */
  let servicesStarted = !options.startAfterListen;
  let markServicesStarted: () => void = () => undefined;
  const servicesReady = new Promise<void>((resolve) => {
    markServicesStarted = () => {
      servicesStarted = true;
      resolve();
    };
  });
  if (options.startAfterListen) {
    // 端口绑上之后、启动做完之前来的请求（网页、换代后连回来的本机 Agent）先等着，
    // 免得 Agent 在接管登记之前就连进来；/health 不等，直接回 starting
    app.addHook("onRequest", async (request) => {
      if (!servicesStarted && request.routeOptions.url !== "/health") await servicesReady;
    });
  }
  // 回调式而不是 async：async 的 onSend 会把写响应头推迟到下一轮微任务，路由里「reply.send 之后
  // return undefined」（guard 拒绝时就是这样）的 async 处理函数会被 Fastify 当成还没回复、再发一次，
  // 两次写响应头报 ERR_HTTP_HEADERS_SENT
  app.addHook("onSend", (request, reply, payload, done) => {
    const name = `${request.method} ${request.routeOptions.url ?? "(unmatched)"}`;
    // 长轮询本来就要挂着等，不算慢：申请挂着的 5 分钟里不能每 20 秒给房主报一条
    if (LONG_POLL_ROUTES.has(name)) {
      done(null, payload);
      return;
    }
    slowOps.record({
      kind: "request",
      name,
      durationMs: reply.elapsedTime,
      status: reply.statusCode,
      ...(reply.statusCode >= 500 ? { failed: true } : {}),
    });
    done(null, payload);
  });
  // 我们自己代码抛的异常（5xx，不是给人看的 HiveError）记进故障单；4xx 是请求本身的问题
  app.addHook("onError", (request, _reply, error, done) => {
    // onError 时回复的状态码还没按错误设好，看错误自己带的状态码
    if ((error.statusCode ?? 500) >= 500 && !error.validation) {
      const roomId = (request.params as { roomId?: unknown } | undefined)?.roomId;
      recordServerError(
        error,
        `${request.method} ${request.routeOptions.url ?? "(unmatched)"}`,
        typeof roomId === "string" ? roomId : undefined,
      );
    }
    done();
  });
  const database = new HiveDatabase(databasePath);
  const pluginRegistry = options.plugins
    ? new PluginRegistry({
        ...options.plugins,
        builtinDir: path.join(
          options.staticDir ?? path.resolve(import.meta.dirname, "../../web/dist"),
          "bundled-plugins",
        ),
        onChange: pushPluginsChanged,
        // 不用 listRooms，避免每次操作都聚合全库的消息。
        rooms: (includeArchived = false) =>
          database
            .connection()
            .prepare(
              "SELECT id,name,created_at AS createdAt,archived_at AS archivedAt FROM rooms WHERE archived_at IS NULL OR ? ORDER BY created_at,id",
            )
            .all(Number(includeArchived)) as PluginRegistryRoom[],
        checkSchema: (manifest, rooms) => checkPluginSchema(database.connection(), manifest, rooms),
      })
    : undefined;
  const pluginRecords = pluginRegistry
    ? new PluginRecords(
        database.connection(),
        pluginRegistry,
        (room, id) => {
          const member = database.getParticipant(id);
          if (member?.roomId !== room || member.hidden) return false;
          const guest = guestSessionOf(member);
          return !guest || guest.state === "active";
        },
        (event) => {
          const permitted = new Map<"owner" | "guest", boolean>();
          for (const connection of connections) {
            const member = connection.participant;
            if (
              member?.type !== "human" ||
              member.roomId !== event.roomId ||
              connection.background ||
              !ensureActive(connection)
            )
              continue;
            const group = connection.principal?.kind === "admin" ? "owner" : "guest";
            if (!permitted.has(group))
              permitted.set(
                group,
                pluginRegistry
                  .enabled(group, event.roomId)
                  .some((p) => p.id === event.pluginId && p.permissions.includes("records:read")),
              );
            if (permitted.get(group)) send(connection.socket, event);
          }
        },
      )
    : undefined;
  // 老库第一次切到增量回收（整理一次）：记下花了多久、小了多少；失败了下次启动再试
  if (database.vacuumMigration)
    app.log.info(database.vacuumMigration, "database switched to incremental vacuum");
  if (database.vacuumMigrationError)
    app.log.warn({ err: database.vacuumMigrationError }, "database vacuum migration failed");
  if (database.vacuumMigrationSkipped)
    app.log.info({ reason: database.vacuumMigrationSkipped }, "database vacuum migration skipped");
  const joinToken = database.getOrCreateToken(options.token ?? process.env.HIVE_TOKEN);
  // 入房令牌等同房主权限：故障现场里出现原值就抹掉
  registerIncidentSecret(joinToken);
  const access = new AccessStore(database.connection());
  const incidentRepo =
    sandbox || options.incidentRepo === false
      ? undefined
      : (options.incidentRepo ?? sourceRepository());
  const runningCommit = incidentRepo ? await currentCommit(incidentRepo) : undefined;
  const feedback = await feedbackInfo(runningCommit, undefined, options.launchedByDesktop === true);
  const telemetry = options.telemetry
    ? new Telemetry({
        ...options.telemetry,
        version: feedback?.version ?? "0.0.0",
        // 按这份代码在哪认：桌面端安装包、npm 装的、源码运行（源码运行默认不上报）
        runMode: telemetryRunMode(import.meta.dirname, options.telemetry.env),
        sandbox,
        log: (message, detail) => app.log.info(detail ?? {}, message),
        snapshot: () => {
          const agents: Record<string, number> = {};
          for (const agent of localAgents?.list() ?? []) {
            if ((TELEMETRY_AGENT_PROVIDERS as readonly string[]).includes(agent.provider)) {
              agents[agent.provider] = (agents[agent.provider] ?? 0) + 1;
            }
          }
          return { agents, rooms: database.listRooms(false).length };
        },
        usage: (start, end) => database.telemetryUsage(start, end),
      })
    : undefined;
  // Agent CLI 的安装、升级结果（成功或失败、失败类别）
  const stopCliTelemetry =
    telemetry && options.agentClis && !sandbox
      ? options.agentClis.onJobFinished((job) => {
          if (job.action !== "uninstall")
            telemetry.record("update_result", agentCliUpdateResult(job));
        })
      : undefined;
  const incidentStore = new IncidentStore(database.connection(), () => clock());
  const incidentDesk = new IncidentDesk({
    store: incidentStore,
    readSetting: (key) => database.getSetting(key),
    writeSetting: (key, value) => database.setSetting(key, value),
    now: () => clock(),
    runningCommit,
    git: incidentGit(incidentRepo, runningCommit),
    dispatch: (input) => dispatchIncident(input),
    notify: (input) => notifyIncident(input),
    getInvocation: (id) => database.getInvocation(id),
    changed: () => pushIncidentAttention(),
    log: app.log,
  });
  // 本机凭据（IM 的 App Secret、运行时供应商的 key、邮箱授权码）共用一把本机密钥加密
  const secretBox = SecretBox.open(options.imKeyPath);
  // 接入的远端 Agent：Hive 连到远端 hive join --listen，远端 Agent 的请求经这条长连接进来（agent-tunnels.ts）
  const agentTunnels =
    sandbox || options.agentTunnels === false
      ? undefined
      : new AgentTunnelManager({
          db: database.connection(),
          access,
          secrets: secretBox,
          ingress: (stream) => app.server.emit("connection", stream),
          roomExists: (roomId) => Boolean(database.getRoom(roomId)),
          // 同名成员只有一种情况能接着用：就是它自己（现在的会话，或者被移除过的同一个远端 Agent 留下的离线记录）
          nameAvailable: (roomId, name, ownSessionId) => {
            const existing = database.findParticipant(roomId, name);
            if (!existing) return true;
            const session = guestSessionOf(existing)?.session;
            return Boolean(
              session && (session.id === ownSessionId || (session.remote && session.revokedAt)),
            );
          },
          endSession: (sessionId) => {
            endSessionConnections([sessionId], "revoked");
            refreshAccessPresence([sessionId]);
          },
          hive: { name: hostname(), version: feedback?.version ?? "dev" },
          log: app.log,
          ...(typeof options.agentTunnels === "object" ? options.agentTunnels : {}),
        });
  // 附近的 SuperHive：局域网里互相发现、直接发邀请（nearby.ts）。沙箱预览不广播也不浏览
  const nearby =
    options.nearby && !sandbox
      ? new NearbyService({
          ...options.nearby,
          store: {
            read: () => database.getSetting("nearby"),
            write: (value) => database.setSetting("nearby", value),
          },
          version: feedback?.version ?? "dev",
          now: () => clock(),
          log: app.log,
        })
      : undefined;
  if (agentTunnels) {
    // 隧道里来的请求：只放行 Agent 用得到的接口，带凭证的必须是 Hive 交给这个远端的那份
    app.addHook("onRequest", (request, reply, done) => {
      const socket = request.raw.socket as { agentTunnel?: boolean } | null;
      if (!socket?.agentTunnel) return done();
      const tunnel = agentTunnels.tunnelOf(socket);
      if (!tunnel || !TUNNEL_ROUTES.has(`${request.method} ${request.routeOptions.url ?? ""}`)) {
        reply.code(403).send({
          ...errorText(serverText("error.agentTunnel.forbidden")),
          code: "TUNNEL_FORBIDDEN",
        });
        return;
      }
      const token = bearerToken(request);
      if (token !== undefined && !tunnelToken(tunnel.sessionId, token)) {
        reply
          .code(403)
          .send({ ...errorText(serverText("error.agentTunnel.wrongToken")), code: "TUNNEL_TOKEN" });
        return;
      }
      done();
    });
  }
  /** 隧道里用的凭证是不是 Hive 交给这个远端的那份 */
  function tunnelToken(sessionId: string | undefined, token: string | undefined): boolean {
    if (!sessionId || !token || !isGuestToken(token)) return false;
    const resolved = access.resolveToken(token, clock());
    return !resolved?.identity && resolved?.grants[0]?.session.id === sessionId;
  }
  const imStore = new ImStore(database.connection(), secretBox);
  const mailStore = new MailStore(database.connection(), secretBox);
  const ownerDevices = new OwnerDevices(database.connection(), {
    secret: (() => {
      const stored = database.getSetting("ownerLoginSecret");
      if (stored) return Buffer.from(stored, "base64");
      const created = randomBytes(32);
      database.setSetting("ownerLoginSecret", created.toString("base64"));
      return created;
    })(),
    ...(options.now ? { now: options.now } : {}),
  });
  // 换了接入令牌（--token、HIVE_TOKEN）：之前用旧令牌换的设备一起退出，和换密码一样（这时还没有连接，只改库）。
  // 库里只记令牌的摘要，用来判断换没换
  {
    const fingerprint = createHash("sha256").update(joinToken).digest("hex");
    const previous = database.getSetting("joinTokenFingerprint");
    if (previous !== fingerprint) {
      if (previous) for (const id of ownerDevices.idsBySource("token")) ownerDevices.revoke(id);
      database.setSetting("joinTokenFingerprint", fingerprint);
    }
  }
  const ownerPassword = new OwnerPassword(database, options.now ? { now: options.now } : {});
  if (options.ownerPassword !== undefined) {
    const problem = ownerPasswordProblem(options.ownerPassword);
    if (problem) {
      app.log.warn(
        `HIVE_OWNER_PASSWORD ignored: must be ${OWNER_PASSWORD_MIN}-${OWNER_PASSWORD_MAX} characters`,
      );
    } else if (await ownerPassword.ensure(options.ownerPassword)) {
      // 换了密码：之前用旧密码登录的设备一起退出（这时还没有连接，只改库）
      for (const id of ownerDevices.idsBySource("password")) ownerDevices.revoke(id);
      app.log.info("Owner password set from HIVE_OWNER_PASSWORD");
    }
  }
  const clock = () => options.now?.() ?? Date.now();
  const webBase = () => {
    const configured = options.webUrl ?? options.publicUrl;
    return configured ? resolveUrl(configured) : undefined;
  };
  // 本机网页可能开在别的端口（dev 时的 Vite、单独公布的网页地址）：只放行这些登记过的端口。
  // 每次现取：对外访问地址能在设置里改
  const originPorts = () => [
    ...(options.devWebPort ? [options.devWebPort] : []),
    ...[options.webUrl, options.publicUrl].flatMap((value) => {
      if (!value) return [];
      try {
        const url = new URL(resolveUrl(value));
        return [url.port || (url.protocol === "https:" ? "443" : "80")];
      } catch {
        return [];
      }
    }),
  ];
  const localSecretPath =
    options.localSecretPath ??
    (options.databasePath && options.databasePath !== ":memory:"
      ? path.join(path.dirname(options.databasePath), LOCAL_SECRET_FILENAME)
      : undefined);
  const localSecret =
    options.localSecret ??
    (localSecretPath
      ? ensureLocalSecret(localSecretPath, (reason) => app.log.warn(reason))
      : randomBytes(32).toString("hex"));
  registerIncidentSecret(localSecret);
  if (options.localSecret && localSecretPath) writeLocalSecret(localSecretPath, localSecret);
  const trustLoopback = options.trustLoopback === true;
  if (trustLoopback) {
    app.log.warn(
      "HIVE_TRUST_LOOPBACK is enabled (--trust-loopback): loopback requests without proxy headers are treated as the local owner. Do NOT enable this behind a reverse proxy or TCP forwarder (nginx without forwarding headers, frp, ssh -R, socat).",
    );
  }
  const isLocalNetwork = (request: Parameters<typeof checkLocalRequest>[0]) =>
    checkLocalRequest(request, undefined, { originPorts: originPorts() });
  const isLocal = (request: Parameters<typeof checkLocalRequest>[0]) =>
    checkLocalOwnerRequest(request, localSecret, {
      originPorts: originPorts(),
      trustLoopback,
    });
  /** 给这个请求生成链接、命令用的 Server 地址（见 requestPublicUrl） */
  const linkBase = (request: UrlRequest) =>
    requestPublicUrl(
      request,
      options.publicUrl,
      typeof options.publicUrlDetected === "function"
        ? options.publicUrlDetected()
        : options.publicUrlDetected,
    );
  const attachmentRoot = tempRoot ?? path.dirname(databasePath);
  const attachments: AttachmentStore = new AttachmentStore(database.connection(), {
    roll: (roomId, needed, keep) => roomPruner.rollAttachments(roomId, needed, keep),
    onSpace: (roomId, change) => {
      // 附件已经提交（或已确定拒绝）。提醒失败不能把上传结果改成失败。
      try {
        if (change.rolled) {
          broadcastAttachmentsPruned(roomId, change.rolled.seqs);
          app.log.info({ roomId, count: change.rolled.count }, "rolling attachment cleanup");
        }
        const space = attachmentSpace.refresh(roomId, change);
        if (space.notice) imHub.notifyAttachmentSpace(space);
      } catch (error) {
        app.log.warn({ err: error, roomId }, "attachment space notice failed");
      }
    },
    dir: options.attachmentsDir ?? path.join(attachmentRoot, "attachments"),
    ...(options.roomAttachmentQuotaBytes !== undefined
      ? { roomQuotaBytes: options.roomAttachmentQuotaBytes }
      : {}),
    ...(options.pendingAttachmentQuotaBytes !== undefined
      ? { pendingQuotaBytes: options.pendingAttachmentQuotaBytes }
      : {}),
    now: clock,
  });
  const connections = new Set<Connection>();
  /** 加入房间（算快照）分片执行，见 SlicedQueue：换代后两百多条连接同时加入时不把主线程一口气占满 */
  const joinQueue = new SlicedQueue({
    onError: (error) => app.log.error({ err: error }, "WebSocket message handling failed"),
  });
  const onlineByName = new Map<string, Set<Connection>>();
  const worktreeRuntimeAgents = new Set<string>();
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 45_000;
  let shuttingDown = false;

  await app.register(cors, {
    delegator: (request, callback) => {
      const origin = request.headers.origin;
      const allowCredentials = Boolean(origin && isLocalNetwork(request).local);
      callback(null, { origin: true, ...(allowCredentials ? { credentials: true } : {}) });
    },
  });
  await app.register(websocket, { options: { maxPayload: LIMITS.maxClientPayloadBytes } });
  // 附件走 multipart 流式上传，写盘时边收边算摘要；不经 JSON，也不进 bodyLimit
  await app.register(multipart, {
    limits: { files: 1, fields: 0, parts: 1, fileSize: LIMITS.maxAttachmentBytes },
  });

  const configuredStaticDir =
    options.staticDir ?? path.resolve(import.meta.dirname, "../../web/dist");
  const hasWebUi = existsSync(path.join(configuredStaticDir, "index.html"));
  if (hasWebUi) {
    // wildcard: true 每次请求再去目录里找文件。wildcard: false 只认启动时已有的文件，
    // 运行中重新构建网页（文件名带新哈希）后新资源全部 404、页面白屏
    await app.register(fastifyStatic, {
      root: configuredStaticDir,
      // 内置插件也只从带 CSP 的沙箱路由提供。
      allowedPath: (_path, root) =>
        !path.resolve(root, "." + _path).startsWith(path.join(root, "bundled-plugins") + path.sep),
      wildcard: true,
      // 构建时 apps/web/compress-plugin.ts 在每个文本文件旁边放了 .br / .gz：按 Accept-Encoding
      // 挑一个直接发，没有就发原文件。同样是每次请求现找，重新构建后的新文件照样压缩
      preCompressed: true,
      // send 默认给 public, max-age=0，换成下面按路径给的
      cacheControl: false,
      setHeaders: (response, filePath) => {
        response.setHeader(
          "Cache-Control",
          staticCacheControl(path.relative(configuredStaticDir, filePath)),
        );
      },
    });
    // 同一个地址按 Accept-Encoding 发不同内容，要告诉缓存（浏览器、代理）。fastifyStatic 自己不加；
    // 也不能在上面 setHeaders 里写到底层响应上：cors 每个请求都设了 Vary: Origin，写响应头时会把它盖掉
    app.addHook("onSend", (request, reply, payload, done) => {
      if (request.routeOptions.url === "/*") appendVary(reply, "Accept-Encoding");
      done(null, payload);
    });
  }
  // 网页的内容安全策略：只运行自己的脚本，减少注入脚本偷走 localStorage 里登录凭证的可能。
  // 同上面慢操作那个钩子，用回调式，不推迟写响应头
  app.addHook("onSend", (request, reply, payload, done) => {
    const type = reply.getHeader("content-type");
    if (
      typeof type === "string" &&
      type.startsWith("text/html") &&
      !reply.hasHeader("content-security-policy")
    ) {
      const host = (request.headers.host ?? "").replace(/[^\w.:[\]-]/g, "");
      reply.header(
        "Content-Security-Policy",
        [
          "default-src 'self'",
          "script-src 'self'",
          "style-src 'self' 'unsafe-inline'",
          // 消息里的 Markdown 图片可能来自外部
          "img-src 'self' data: blob: https:",
          "media-src 'self' blob:",
          // PDF 预览使用 blob，邀请页用隐藏 iframe 打开 superhive:// 链接唤起客户端
          "frame-src 'self' blob: superhive:",
          "font-src 'self' data:",
          `connect-src 'self' ws://${host} wss://${host}`,
          "object-src 'none'",
          "base-uri 'self'",
          "form-action 'self'",
          "frame-ancestors 'none'",
        ].join("; "),
      );
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Referrer-Policy", "no-referrer");
    }
    done(null, payload);
  });

  function broadcast(roomId: string, event: ServerEvent): void {
    if (event.type === "presence.changed")
      imHub.scheduleBotMenus(event.participant.type === "agent" ? roomId : undefined);
    const deliver = workspaceAwareSender(roomId, event);
    // 白板变化另推给开在别的房间、又能看这个房间的网页：左侧「所有房间的进展」和它的阻塞角标跟着变，
    // 不用轮询。只给人：Agent（Bridge）只管自己房间的白板。任务目录登记不进总览，不往外推
    const overview =
      (event.type === "whiteboard.updated" && !isTaskDirectoryEntry(event.entry)) ||
      (event.type === "whiteboard.removed" &&
        !(event.archivedEntry && isTaskDirectoryEntry(event.archivedEntry)));
    for (const connection of connections) {
      const participant = connection.participant;
      if (!participant) continue;
      if (
        participant.type === "agent" &&
        "message" in event &&
        typeof event.message === "object" &&
        event.message.sessionId &&
        !connection.features?.includes(AGENT_FEATURES.roomSessions)
      )
        continue;
      if (participant.roomId === roomId) deliver(connection);
      else if (
        overview &&
        participant.type === "human" &&
        connection.principal &&
        canAccessRoom(connection.principal, roomId)
      )
        deliver(connection);
    }
  }

  /**
   * 这个人看不看得到 roomId 里房主电脑上的路径（房间工作区、Agent 的工作目录，mac-book #1782）：
   * 访客本人在这个房间没有「查看工作区文件」时看不到。房主、本机 Agent 照常看；访客带入的 Agent 不在这里管，
   * 它的 Bridge 要拿房间工作区判断自己用不用得上（在别的电脑上本来就用不上）。
   * 连接上记着的身份在房主改权限时刷新（见 PATCH /api/guests/:sessionId）
   */
  function hidesWorkspace(principal: Principal | undefined, roomId: string): boolean {
    if (principal?.kind !== "guest" || principal.access.kind !== "human") return false;
    return !principal.rooms.get(roomId)?.showFiles;
  }

  // 成员的最近一次有效额度读数持久化在 SQLite（participant_quotas），按成员 ID 区分，
  // 同名跨房间或换服务不能继承；这里做写穿缓存避免热路径反复查库。
  // 旧进程的连接可能在换配置后才发出最后一帧或断开，不能再更新新来源的余额与会话。
  const retiredProfiles = new WeakSet<Connection>();
  const lastQuotas = new Map<string, StoredParticipantQuota | null>();
  const offlineQuotas = new Map<
    string,
    { roomId: string; provider: string; quota: NonNullable<Participant["quota"]> }
  >();
  const offlineQuotaRefresh = new Map<string, "loading" | "failed">();
  const offlineQuotaSeq = new Map<string, number>();
  const gitRequests = new BridgeRequests<Extract<ClientEvent, { type: "git.published" }>>(
    "git.publish",
    90_000,
  );
  const quotaRequests = new BridgeRequests<Extract<ClientEvent, { type: "agent.quota.result" }>>(
    "agent.quota.refresh",
    25_000,
  );

  function bumpOfflineQuotaSeq(participantId: string) {
    const next = (offlineQuotaSeq.get(participantId) ?? 0) + 1;
    offlineQuotaSeq.set(participantId, next);
    return next;
  }

  function lastQuotaOf(member: Participant): StoredParticipantQuota | undefined {
    let last = lastQuotas.get(member.id);
    if (last === undefined && !databaseClosed) {
      last = database.getParticipantQuota(member.id) ?? null;
      lastQuotas.set(member.id, last);
    }
    return last && last.roomId === member.roomId && last.provider === member.provider
      ? last
      : undefined;
  }

  function saveLastQuota(
    member: Pick<Participant, "id" | "roomId" | "provider">,
    quota: NonNullable<Participant["quota"]>,
    requestId?: string,
  ) {
    const entry: StoredParticipantQuota = {
      roomId: member.roomId,
      ...(member.provider ? { provider: member.provider } : {}),
      quota,
      ...(requestId ? { requestId } : {}),
    };
    lastQuotas.set(member.id, entry);
    if (!databaseClosed) {
      database.saveParticipantQuota({
        participantId: member.id,
        roomId: member.roomId,
        ...(member.provider ? { provider: member.provider } : {}),
        quota,
        ...(requestId ? { requestId } : {}),
      });
    }
  }

  function clearLastQuota(participantId: string) {
    lastQuotas.set(participantId, null);
    if (!databaseClosed) database.deleteParticipantQuota(participantId);
  }

  function offlineQuotaOf(member: Participant) {
    const entry = offlineQuotas.get(member.id);
    return entry && entry.roomId === member.roomId && entry.provider === member.provider
      ? entry.quota
      : undefined;
  }

  function offlineQuotaRefreshOf(member: Participant): Participant["quotaRefresh"] {
    if (sandbox || !localAgents || databaseClosed || !member.provider) return undefined;
    const managedId = database.getParticipantManagedAgentId(member.id);
    if (!managedId || !localAgents.canReadOfflineQuota(managedId, member.provider))
      return undefined;
    return offlineQuotaRefresh.get(member.id) ?? "ready";
  }

  /** 只在向房主页面发送时附加。withAccess、HTTP 成员列表、给其它 Agent 的快照一律不带。 */
  function withQuota(member: Participant): Participant {
    if (member.type !== "agent" || member.hidden || member.access) return member;
    const peer = onlineAgent(member.roomId, member.username);
    if (peer && (peer.participant?.id !== member.id || peer.principal?.kind !== "admin"))
      return member;
    const liveQuota = peer ? peer.quota : offlineQuotaOf(member);
    const lastQuota = liveQuota ? undefined : lastQuotaOf(member)?.quota;
    const quotaRefresh = peer ? peer.quotaRefresh : offlineQuotaRefreshOf(member);
    if (!liveQuota && !lastQuota && !quotaRefresh) return member;
    return {
      ...member,
      ...(liveQuota ? { quota: liveQuota } : {}),
      ...(lastQuota ? { lastQuota } : {}),
      ...(quotaRefresh ? { quotaRefresh } : {}),
    };
  }

  function notifyQuota(member: Participant) {
    const deliver = sender({
      type: "presence.changed",
      participant: withQuota(withAccess(member)),
    });
    for (const viewer of connections) {
      if (viewer.participant?.roomId === member.roomId && isOwnerPage(viewer))
        deliver(viewer.socket);
    }
  }

  async function refreshQuota(target: Connection) {
    const member = target.participant;
    if (
      !member ||
      member.status !== "online" ||
      !target.quotaRefresh ||
      target.quotaRefresh === "loading"
    )
      return;
    target.quotaRefresh = "loading";
    notifyQuota(member);
    const previous = target.quota;
    const result = await quotaRequests
      .request(target, (requestId) =>
        send(target.socket, { type: "agent.quota.refresh", requestId }),
      )
      .catch(() => undefined);
    if (
      !connections.has(target) ||
      retiredProfiles.has(target) ||
      target.participant?.id !== member.id
    )
      return;
    // 普通上报先到时优先用它，不能被旧的手动查询覆盖。
    if (target.quota === previous && result?.quota) {
      target.quota = result.quota;
      target.quotaRequestId = result.requestId;
      saveLastQuota(target.participant, result.quota, result.requestId);
      send(target.socket, { type: "agent.quota.accepted", requestId: result.requestId });
    }
    target.quotaRefresh = target.quota === previous ? "failed" : "ready";
    notifyQuota(target.participant);
  }

  async function refreshOfflineQuota(member: Participant) {
    if (sandbox || !localAgents || shuttingDown || databaseClosed) return;
    if (member.type !== "agent" || member.hidden || member.access || !member.provider) return;
    if (onlineAgent(member.roomId, member.username)) return;
    const managedId = database.getParticipantManagedAgentId(member.id);
    if (!managedId || !localAgents.canReadOfflineQuota(managedId, member.provider)) return;
    if (offlineQuotaRefresh.get(member.id) === "loading") return;
    const seq = bumpOfflineQuotaSeq(member.id);
    offlineQuotaRefresh.set(member.id, "loading");
    notifyQuota(member);
    const quota = await localAgents
      .readOfflineQuota(managedId, member.provider)
      .catch(() => undefined);
    if (shuttingDown || databaseClosed || offlineQuotaSeq.get(member.id) !== seq) return;
    const current = database.getParticipant(member.id);
    if (
      !current ||
      current.hidden ||
      current.roomId !== member.roomId ||
      current.provider !== member.provider ||
      onlineAgent(current.roomId, current.username) ||
      database.getParticipantManagedAgentId(current.id) !== managedId ||
      !localAgents.canReadOfflineQuota(managedId, current.provider)
    ) {
      offlineQuotaRefresh.delete(member.id);
      return;
    }
    if (quota?.length) {
      offlineQuotaRefresh.delete(current.id);
      offlineQuotas.set(current.id, {
        roomId: current.roomId,
        provider: current.provider,
        quota,
      });
      saveLastQuota(current, quota);
    } else {
      offlineQuotaRefresh.set(current.id, "failed");
    }
    notifyQuota(current);
  }

  /** 发给一条连接：事件里带着房主电脑上的路径时，看不了的人收去掉路径的那份（两份都只序列化一次） */
  function workspaceAwareSender(
    roomId: string | undefined,
    event: ServerEvent,
  ): (connection: Connection) => void {
    const deliver = sender(event);
    const hidden = roomId === undefined ? undefined : eventWithoutWorkspace(event);
    const deliverHidden = hidden && sender(hidden);
    const member = event.type === "presence.changed" ? withQuota(event.participant) : undefined;
    const deliverQuota =
      event.type === "presence.changed" &&
      member &&
      member !== event.participant &&
      sender({ type: "presence.changed", participant: member });
    return (connection) => {
      if (
        deliverQuota &&
        isOwnerPage(connection) &&
        connection.participant?.roomId === member.roomId
      )
        deliverQuota(connection.socket);
      else if (
        deliverHidden &&
        roomId !== undefined &&
        hidesWorkspace(connection.principal, roomId)
      )
        deliverHidden(connection.socket);
      else deliver(connection.socket);
    };
  }

  /** 跨房间事件涉及的房间；访客只能收到自己房间的 */
  function eventRoomId(event: ServerEvent): string | undefined {
    if (event.type === "invocation.updated") return event.invocation.roomId;
    if (event.type === "rooms.changed") return event.room.id;
    if (event.type === "room.activity") return event.roomId;
    if (event.type === "schedule.updated") return event.schedule.roomId;
    if (event.type === "room.deleted") return event.roomId;
    return undefined;
  }

  function broadcastAll(event: ServerEvent): void {
    if (event.type === "rooms.changed" || event.type === "room.deleted") imHub.scheduleBotMenus();
    // 调用结束：那个 Agent 可能刚空闲下来，看看有没有等着它空闲的重启
    if (
      event.type === "invocation.updated" &&
      !["queued", "running", "cancelling"].includes(event.invocation.status)
    ) {
      localAgents?.checkSoon();
    }
    const roomId = eventRoomId(event);
    const visibleEvent =
      event.type === "invocation.updated"
        ? { ...event, invocation: visibleInvocation(event.invocation) }
        : event;
    const deliver = workspaceAwareSender(roomId, visibleEvent);
    // 同一个 Bridge 为每个房间连一次，建房时每个名字只需查一次范围。
    const allowed = event.type === "rooms.changed" ? new Map<string, boolean>() : undefined;
    for (const connection of connections) {
      if (!connection.participant) continue;
      if (allowed && event.type === "rooms.changed" && connection.participant.type === "agent") {
        const { username } = connection.participant;
        const guest = connection.principal?.kind === "guest";
        const key = guest ? "guest:" + username : username;
        if (!allowed.has(key))
          allowed.set(key, database.agentAllowed(event.room.id, username, guest));
        if (!allowed.get(key)) continue;
      }
      // 访客只收自己能进的房间的（能进好几个房间的，侧栏上这几个房间都跟着变）
      if (
        connection.principal?.kind === "guest" &&
        (roomId === undefined || !connection.principal.rooms.has(roomId))
      ) {
        continue;
      }
      // 各房间的在线人数、最新消息是给网页侧栏的，Bridge 不处理；每个 Agent 上线都会广播一次，
      // 换代后两百多条连接同时加入时再发给所有 Agent 连接就是两百多乘两百多次写
      if (event.type === "room.activity" && connection.participant.type === "agent") continue;
      deliver(connection);
    }
  }

  /** 房主的网页（房主身份的人，不含后台连接）：别人的服务器那边的变化只推给它们，后台连接看它们开没开 */
  function isOwnerPage(connection: Connection): boolean {
    return (
      connection.participant?.type === "human" &&
      connection.principal?.kind === "admin" &&
      !connection.background
    );
  }

  function emitToOwnerPages(event: ServerEvent): void {
    const deliver = sender(event);
    for (const connection of connections) if (isOwnerPage(connection)) deliver(connection.socket);
  }

  /**
   * 别的房间里 @ 了你：给被 @ 的人「能进这个房间、但这条连接开着的不是这个房间」的网页推一条 mention，
   * 好让它弹通知（这个房间里的连接照常收 message.created，不重复推）。后台连接不算开着它加入的房间，那里的也推。
   * 只给人；访客只推他能进的房间；自己 @ 自己、系统提示、飞书群闲聊（不算新消息的）不推
   */
  function pushMentions(message: ChatMessage): void {
    if (message.mentions.length === 0 || message.deletedAt || !countsAsUnread(message)) return;
    const from = message.senderName.toLocaleLowerCase();
    const mentioned = new Set(
      message.mentions.map((name) => name.toLocaleLowerCase()).filter((name) => name !== from),
    );
    if (mentioned.size === 0) return;
    let deliver: ((socket: WebSocket) => void) | undefined;
    for (const connection of connections) {
      const participant = connection.participant;
      if (!participant || participant.type !== "human" || !connection.principal) continue;
      // 后台连接不算正在看它加入的房间：那个房间里 @ 它的也推
      if (participant.roomId === message.roomId && !connection.background) continue;
      if (!mentioned.has(participant.username.toLocaleLowerCase())) continue;
      if (!canAccessRoom(connection.principal, message.roomId)) continue;
      deliver ??= sender({
        type: "mention",
        roomId: message.roomId,
        messageId: message.id,
        seq: message.seq,
        senderName: message.senderName,
        preview: Array.from(message.content).slice(0, MENTION_PREVIEW_MAX).join(""),
        ...(message.attachments?.length ? { attachmentCount: message.attachments.length } : {}),
      });
      deliver(connection.socket);
    }
  }

  function broadcastRoomActivity(roomId: string): void {
    const sessions = database.sessions(roomId);
    broadcastAll({
      type: "room.activity",
      roomId,
      ...(sessions.length ? { sessions } : {}),
      latestSeq: database.latestSeq(roomId),
      unreadSeq: database.unreadSeq(roomId),
      onlineCount: database.onlineCount(roomId),
      ...(() => {
        const at = database.lastActivityAt(roomId);
        return at ? { lastActivityAt: at } : {};
      })(),
    });
  }

  function setStatus(connection: Connection, status: "online" | "offline" | "busy"): void {
    const current = connection.participant;
    // 后台连接不算在线，也不让人下线（同一个人开着的网页照常算）
    if (!current || current.status === status || connection.background) return;
    const participant = database.setParticipantStatus(current.id, status);
    connection.participant = participant;
    broadcast(participant.roomId, {
      type: "presence.changed",
      participant: withAccess(participant),
    });
    if ((current.status === "offline") !== (status === "offline")) {
      broadcastRoomActivity(participant.roomId);
    }
  }

  function disconnect(connection: Connection): void {
    if (!connections.delete(connection)) return;
    if (isOwnerPage(connection)) remoteLinks?.ownerPagesChanged();
    remoteModels.dropFor(connection);
    newSessionRequests.dropFor(connection);
    gitRequests.dropFor(connection);
    quotaRequests.dropFor(connection);
    const participant = connection.participant;
    // 后台连接没进 onlineByName、没改过在线状态：断开时也不碰
    if (!participant || connection.background) return;
    // 说好做完手上的任务再换新会话，它却先断线了：成员里不再标「已安排」（Bridge 那边记着，照样会换）
    if (pendingNewSessions.get(participant.id)?.connection === connection) {
      pendingNewSessions.delete(participant.id);
      if (!shuttingDown)
        broadcast(participant.roomId, {
          type: "presence.changed",
          participant: withAccess(participant),
        });
    }
    const key = participantKey(participant.roomId, participant.username);
    const namedConnections = onlineByName.get(key);
    namedConnections?.delete(connection);
    if (namedConnections?.size) return;
    onlineByName.delete(key);
    worktreeRuntimeAgents.delete(participant.id);
    if (shuttingDown) return;
    if (connection.quota && !retiredProfiles.has(connection)) {
      saveLastQuota(participant, connection.quota, connection.quotaRequestId);
    }
    setStatus(connection, "offline");
  }

  /** 任意房间里是否有这个名字的在线成员；agentsOnly 时只看 Agent */
  function onlineAnywhere(username: string, agentsOnly: boolean): boolean {
    const suffix = `:${username.toLocaleLowerCase()}`;
    for (const [key, set] of onlineByName) {
      if (!key.endsWith(suffix)) continue;
      for (const connection of set) {
        if (!agentsOnly || connection.participant?.type === "agent") return true;
      }
    }
    return false;
  }

  /* ---------- 用房主凭据 hive join 接进来的 Agent：网页上改模型、思考强度（见 remote-agent-settings.ts） ---------- */
  const remoteSettings = new RemoteAgentSettingsStore(database);
  const remoteModels = new RemoteModelRequests();

  /** 房主给本机 Agent 换新会话：发 agent.new-session，等 Bridge 回 agent.new-session.ack（最多 10 秒） */
  const newSessionRequests = new BridgeRequests<boolean>(
    "new session",
    options.agentNewSessionTimeoutMs ?? 10_000,
  );
  /**
   * 已回「手上有任务，做完再换」的 Agent（成员 ID → 连接与待换会话）。成员信息里标出来，
   * 换好（agent.new-session.applied）、开新话题、断线后清掉
   */
  const pendingNewSessions = new Map<
    string,
    { connection: Connection; all: boolean; sessions: Set<string> }
  >();

  /** 给它发 agent.new-session：凭房主凭据接入（本机 Agent 用 join token），而且 Bridge 认这条消息 */
  function acceptsNewSession(connection: Connection): boolean {
    return (
      connection.participant?.type === "agent" &&
      connection.principal?.kind === "admin" &&
      connection.features?.includes(AGENT_FEATURES.newSession) === true
    );
  }

  /** 这个名字在各房间在线的、凭房主凭据接入的 Agent 连接（同一个 hive join 进程进的多个房间） */
  function ownerAgentConnections(name: string): Connection[] {
    const suffix = `:${name.toLocaleLowerCase()}`;
    const result: Connection[] = [];
    for (const [key, set] of onlineByName) {
      if (!key.endsWith(suffix)) continue;
      for (const connection of set) {
        if (connection.participant?.type === "agent" && connection.principal?.kind === "admin")
          result.push(connection);
      }
    }
    return result;
  }

  /** 给它推 agent.settings：房主凭据接入、Bridge 认这条消息，而且不是这台电脑上的本机 Agent */
  function acceptsRemoteSettings(connection: Connection): boolean {
    return (
      connection.participant?.type === "agent" &&
      connection.principal?.kind === "admin" &&
      connection.features?.includes(AGENT_FEATURES.settings) === true &&
      !isLocalAgentName(connection.participant.username)
    );
  }

  /** 房间里这个 Agent：必须是房主自己用 hive join 接进来的（访客带的、本机 Agent 不归这里改） */
  function remoteAgentParticipant(roomId: string, name: string): Participant {
    if (!database.getRoom(roomId))
      throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
    const participant = database.findParticipant(roomId, name);
    if (!participant || participant.type !== "agent")
      throw new HiveError("MEMBER_NOT_FOUND", serverText("error.member.notFound"));
    const guest = guestSessionOf(participant);
    if (guest)
      throw new HiveError(
        "REMOTE_AGENT_GUEST",
        guest.sponsor
          ? serverText("error.remoteAgent.guestOf", {
              name: participant.username,
              sponsor: guest.sponsor.username,
            })
          : serverText("error.remoteAgent.guest", { name: participant.username }),
      );
    if (isLocalAgentName(participant.username))
      throw new HiveError(
        "REMOTE_AGENT_LOCAL",
        serverText("error.remoteAgent.local", { name: participant.username }),
      );
    return participant;
  }

  function remoteAgentState(participant: Participant): RemoteAgentState {
    const live = ownerAgentConnections(participant.username);
    const version = live.find((connection) => connection.version)?.version?.package;
    return {
      name: participant.username,
      ...(participant.provider ? { provider: participant.provider } : {}),
      online: live.length > 0,
      // 有一个连接是旧版 Bridge，改了它也收不到：照实说，让人先去更新
      supported:
        live.length === 0
          ? null
          : live.every((connection) => connection.features?.includes(AGENT_FEATURES.settings)),
      ...(version ? { version } : {}),
      settings: remoteSettings.get(participant.username),
    };
  }

  function requireCurrentBridge(state: RemoteAgentState): void {
    if (state.supported === false)
      throw new HiveError(
        "REMOTE_AGENT_BRIDGE_OUTDATED",
        serverText("error.remoteAgent.outdated", { name: state.name }),
      );
  }

  const remoteAgentActions = {
    state: (roomId: string, name: string) => remoteAgentState(remoteAgentParticipant(roomId, name)),
    update: (
      roomId: string,
      name: string,
      patch: { model?: string | null | undefined; effort?: string | null | undefined },
    ) => {
      const participant = remoteAgentParticipant(roomId, name);
      requireCurrentBridge(remoteAgentState(participant));
      const effort = patch.effort?.trim();
      if (effort) {
        const allowed = participant.provider ? runtimeReasoningEfforts(participant.provider) : [];
        if (!allowed.includes(effort))
          throw new HiveError(
            "LOCAL_AGENT_EFFORT_UNSUPPORTED",
            allowed.length > 0
              ? serverText("error.remoteAgent.effortInvalid", {
                  effort,
                  allowed: allowed.join(" / "),
                })
              : serverText("error.localAgent.effortUnsupported"),
          );
      }
      const settings = remoteSettings.set(participant.username, patch);
      // 推给它在线的各个连接（同一个进程进的多个房间各收一份，Bridge 只记一次）
      for (const connection of ownerAgentConnections(participant.username)) {
        if (acceptsRemoteSettings(connection))
          send(connection.socket, { type: "agent.settings", ...settings });
      }
      return remoteAgentState(participant);
    },
    models: async (roomId: string, name: string, refresh: boolean) => {
      const participant = remoteAgentParticipant(roomId, name);
      const state = remoteAgentState(participant);
      requireCurrentBridge(state);
      // 优先问在这个房间的那条连接，其次是同名在别的房间的
      const live = ownerAgentConnections(participant.username).filter((connection) =>
        connection.features?.includes(AGENT_FEATURES.models),
      );
      const target =
        live.find((connection) => connection.participant?.roomId === participant.roomId) ?? live[0];
      if (!target)
        throw new HiveError(
          "REMOTE_AGENT_OFFLINE",
          serverText("error.remoteAgent.offline", { name: participant.username }),
        );
      try {
        return await remoteModels.request(target, (requestId) =>
          send(target.socket, {
            type: "agent.models.request",
            requestId,
            ...(refresh ? { refresh: true } : {}),
          }),
        );
      } catch (error) {
        if (!(error instanceof RemoteModelsError)) throw error;
        throw new HiveError(
          "REMOTE_AGENT_MODELS_FAILED",
          serverText(
            error.reason === "timeout"
              ? "error.remoteAgent.modelsTimeout"
              : error.reason === "disconnected"
                ? "error.remoteAgent.offline"
                : "error.remoteAgent.modelsInvalid",
            { name: participant.username },
          ),
        );
      }
    },
  };

  /* ---------- 网络代理：本机 Agent 子进程的代理环境变量 ---------- */
  const networkProxyOptions = options.networkProxy ?? (process.env.VITEST ? false : ({} as const));
  const networkProxy =
    options.localAgents && !sandbox && networkProxyOptions
      ? new NetworkProxy({
          load: () => {
            try {
              const raw = database.getSetting("networkProxy");
              return raw ? (JSON.parse(raw) as StoredNetworkProxy) : undefined;
            } catch {
              return undefined;
            }
          },
          save: (settings) => database.setSetting("networkProxy", JSON.stringify(settings)),
          env: networkProxyOptions.env ?? (() => process.env),
          ...(networkProxyOptions.readSystem ? { readSystem: networkProxyOptions.readSystem } : {}),
          serverUrl: options.localAgents.serverUrl,
          ...(options.now ? { now: options.now } : {}),
        })
      : undefined;

  // CLI 的安装、升级、探测版本也按底栏「网络代理」走（和本机 Agent 同一份）
  if (networkProxy && !sandbox) options.agentClis?.useProxyEnv(() => networkProxy.plan().patch);
  /**
   * Server 自己联网（拉 models.dev、邮箱收发）用的代理：按底栏「网络代理」；没有这项设置时（没开本机 Agent、
   * 沙箱）按「跟随系统」：环境变量，再系统代理。测试里显式关掉了这项设置的，一律直连。
   */
  const serverProxy = (): ProxyTarget => {
    if (!networkProxy && networkProxyOptions === false) return {};
    const plan =
      networkProxy?.plan() ??
      planProxyEnv({
        settings: { mode: "system" },
        env: process.env,
        system: readSystemProxy(),
        hiveHosts: [],
      });
    return { url: plan.url, noProxy: plan.noProxy };
  };
  const pluginMarket: PluginMarketService | undefined =
    options.pluginMarket ??
    (pluginRegistry && !sandbox
      ? new PluginMarket({
          registry: pluginRegistry,
          fetchImpl: proxiedFetch(serverProxy),
          ...(options.plugins?.registryUrl ? { registryUrl: options.plugins.registryUrl } : {}),
        })
      : undefined);

  /* ---------- models.dev 模型资料库：只作兜底（CLI 实际返回的优先） ---------- */
  const modelCatalog =
    options.modelCatalog === false
      ? undefined
      : (options.modelCatalog ??
        (process.env.VITEST || databasePath === ":memory:"
          ? undefined
          : new ModelCatalog({
              file: path.join(path.dirname(databasePath), "models-dev.json"),
              // 按底栏「网络代理」联网（见 serverProxy）。沙箱也拉：只读一份公开数据，没有副作用
              fetch: proxiedFetch(serverProxy),
              log: (message) => app.log.warn(message),
            })));
  /* ---------- 语音输入的识别模型：第一次点麦克风时才下载，识别在浏览器里做 ---------- */
  registerVoiceRoutes(app, {
    model:
      options.voiceModel === false
        ? undefined
        : (options.voiceModel ??
          (process.env.VITEST || databasePath === ":memory:"
            ? undefined
            : new VoiceModel({
                dir: path.join(path.dirname(databasePath), "voice"),
                fetch: proxiedFetch(serverProxy),
                log: (message) => app.log.warn(message),
              }))),
    authorize: (request, reply) => Boolean(guard(request, reply)),
  });
  /* ---------- 发布说明摘要：更新后的「已更新到 x」卡片、网页版更新弹窗都从这里取 ---------- */
  const releaseNotes =
    options.releaseNotes === false
      ? undefined
      : (options.releaseNotes ??
        (process.env.VITEST || databasePath === ":memory:"
          ? undefined
          : new ReleaseNotes({ fetch: proxiedFetch(serverProxy) })));
  // 网页版更新弹窗的「本版改动」也用这一份（以前 CLI 自己拿、另一套解析，两边显示不一样）
  if (releaseNotes) options.npmUpdates?.useReleaseNotes?.((version) => releaseNotes.get(version));
  if (modelCatalog) {
    // 启动后过一会儿再看要不要刷新，不和启动抢网络
    const warmup = setTimeout(() => modelCatalog.refreshIfStale(), 15_000);
    warmup.unref();
    app.addHook("onClose", async () => clearTimeout(warmup));
  }

  const runtimeProfiles =
    options.runtimeCredentials && !sandbox
      ? new RuntimeProfileStore({
          db: database.connection(),
          box: secretBox,
          credentials: options.runtimeCredentials,
          ...(options.runtimeProfileOptions ?? {}),
        })
      : undefined;

  const localAgents =
    options.localAgents && !sandbox
      ? new LocalAgentSupervisor({
          proxyEnv: () => networkProxy?.plan().patch,
          // 找 CLI 和设置里「Agent 运行时」同一份 PATH（登录 shell + 兜底目录）、同一次检测：两处说法对得上，起得来
          ...(options.agentClis
            ? {
                commandPath: () => options.agentClis!.commandPath(),
                launchTargets: () => options.agentClis!.launchTargets(),
              }
            : {}),
          // 运行时配置里自己填了 Claude Code 的 key：环境里的 ANTHROPIC_API_KEY 不用提示
          ...(options.runtimeCredentials
            ? {
                claudeKeyConfigured: () => options.runtimeCredentials!.get("claude").apiKey.set,
              }
            : {}),
          ...options.localAgents,
          ...(runtimeProfiles ? { runtimeProfiles } : {}),
          onProfileChanged: (name) => {
            for (const connection of connections) {
              const agent = connection.participant;
              if (
                agent?.type !== "agent" ||
                agent.username !== name ||
                connection.principal?.kind !== "admin"
              )
                continue;
              retiredProfiles.add(connection);
              delete connection.quota;
              delete connection.quotaRefresh;
              delete connection.quotaRequestId;
            }
            for (const member of database.participantsNamed(name)) {
              bumpOfflineQuotaSeq(member.id);
              clearLastQuota(member.id);
              offlineQuotas.delete(member.id);
              offlineQuotaRefresh.delete(member.id);
              agentSessions.delete(member.id);
              if (member.type === "agent" && !member.hidden) notifyQuota(member);
            }
          },
          database,
          joinToken,
          isAgentOnline: (name) => onlineAnywhere(name, true),
          isNameInUse: (name) =>
            onlineAnywhere(name, false) ||
            database
              .participantsNamed(name)
              .some(
                (participant) =>
                  participant.type !== "agent" || Boolean(guestSessionOf(participant)),
              ),
          runningVersion: (name) => {
            const suffix = `:${name.toLocaleLowerCase()}`;
            for (const [key, set] of onlineByName) {
              if (!key.endsWith(suffix)) continue;
              for (const connection of set) {
                if (connection.participant?.type === "agent" && connection.version) {
                  return connection.version;
                }
              }
            }
            return undefined;
          },
          busyAgentNames: () => database.busyAgentNames(),
          ...(modelCatalog
            ? {
                describeModel: (model: string, runtime: string) =>
                  modelCatalog.lookup(model, runtime),
              }
            : {}),
          // 合入或升级后：在线 Agent 的「旧版本」标记跟着刷新
          onCurrentVersionChange: () => {
            for (const connection of connections) {
              const participant = connection.participant;
              if (participant?.type !== "agent") continue;
              broadcast(participant.roomId, {
                type: "presence.changed",
                participant: withAccess(participant),
              });
            }
          },
          onAgentEnded: (name, reason) => interruptEndedAgent(name, reason),
          onRenamed: (rename) => agentRenamed(rename),
          // 模型列表拉到了（或运行时默认模型换了）：没设模型的 Agent「自动」头像可能变了，各房间重新下发
          onDefaultModelChanged: (names) => {
            for (const name of names) broadcastAppearance(name);
          },
          requestShutdown: (name) => {
            const suffix = `:${name.toLocaleLowerCase()}`;
            let sent = false;
            for (const [key, set] of onlineByName) {
              if (!key.endsWith(suffix)) continue;
              for (const connection of set) {
                if (connection.participant?.type !== "agent") continue;
                if (connection.socket.readyState !== connection.socket.OPEN) continue;
                send(connection.socket, { type: "agent.shutdown" });
                sent = true;
              }
            }
            return sent;
          },
        })
      : undefined;
  /**
   * 清空房间：删除消息和调用记录后插入一条话题分隔，各 Agent 据此丢弃旧会话。
   * 只经本机房主接口调用（见 local-routes.ts），操作人必须是该房间里的人类成员。
   */
  function clearRoom(
    roomId: string,
    username: string,
    { expectedCreatedAt, ...options }: RoomClearOptions = { whiteboard: "archive" },
  ) {
    if (expectedCreatedAt !== undefined) requireRoomInstance(roomId, expectedCreatedAt);
    if (!database.getRoom(roomId))
      throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
    const actor = database.findParticipant(roomId, username);
    if (!actor || actor.type !== "human") {
      throw new HiveError("NOT_A_MEMBER", serverText("error.room.clearMembersOnly"));
    }
    const { archivedEntries, ...removed } = database.clearRoom(roomId, actor.username, options);
    actionsWatches?.reschedule();
    for (const [invocationId, trace] of traces)
      if (trace.roomId === roomId) traces.delete(invocationId);
    // 提问消息已经删了：挂着的申请（含 24 小时的代发邮件）一并作废，到期时不再往删掉的消息下面回执
    dropRoomApprovals(roomId, "房间被清空，申请作废。");
    forgetAgentSessions(roomId);
    const cleared = serverText("topic.cleared", { name: actor.username });
    const message = database.createMessage(actor, {
      content: zhText(cleared),
      text: cleared,
      clientMessageId: `room-clear-${randomUUID()}`,
      kind: "topic",
    }).message;
    for (const entry of archivedEntries)
      broadcast(roomId, {
        type: "whiteboard.removed",
        roomId,
        entryId: entry.id,
        archivedEntry: entry,
      });
    broadcast(roomId, {
      type: "room.cleared",
      message,
      whiteboardArchived: options.whiteboard === "archive",
    });
    broadcastRoomActivity(roomId);
    supersedeStale(roomId);
    for (const schedule of database.listSchedules(roomId)) emitSchedule(schedule);
    armScheduleTimer();
    return { ...removed, whiteboard: archivedEntries.length };
  }
  /**
   * 消息保留（见 room-retention.ts）：每天按各房间的设置删旧消息，房主也可以手动删 N 天前的。
   * 挂着的权限申请、代发邮件申请只在内存里：它们的提问消息不删
   */
  const roomPruner = new RoomPruner({
    database,
    attachments,
    protectedMessageIds: (roomId) =>
      [...approvals.values()]
        .filter((pending) => pending.roomId === roomId)
        .map((pending) => pending.questionId),
    forgetMessages: (ids) => imStore.forgetMessages(ids),
    noticeSender: retentionNoticeSender,
    now: clock,
    log: app.log,
  });
  function broadcastAttachmentsPruned(roomId: string, seqs: number[]) {
    broadcastRoomReaders(roomId, { type: "attachments.pruned", roomId, seqs });
  }
  const attachmentSpace = new AttachmentSpace({
    database,
    attachments,
    pruner: roomPruner,
    now: clock,
    pruned: broadcastAttachmentsPruned,
    publish: (space) => {
      for (const viewer of connections)
        if (isOwnerPage(viewer) && viewer.participant?.roomId === space.roomId)
          send(viewer.socket, { type: "attachments.space", space });
    },
  });
  const roomRetention = new RoomRetentionService({
    pruner: roomPruner,
    database,
    attachments,
    groupRoom: (roomId) => imStore.groupsOfRoom(roomId).length > 0,
    postNotice: (roomId, text) => {
      const sender = retentionNoticeSender(roomId);
      if (!sender) return false;
      createAndDispatchMessage(sender, {
        content: zhText(text),
        text,
        clientMessageId: `retention-grace-${randomUUID()}`,
        kind: "notice",
      });
      return true;
    },
    pruneDeliveries: (before, limit) => imStore.pruneDeliveries(before, limit),
    onPruned: broadcastPruned,
    log: app.log,
    now: clock,
  });
  /**
   * 删除留下的那行提示用谁的名义：手动删的是操作的人；自动删的是房主——建房间的人还在房间里就用他，
   * 否则用房间里最近活跃的、不是访客的人类成员（飞书群里的人是访客）。都没有就不留提示
   */
  function retentionNoticeSender(roomId: string, by?: Participant): Participant | undefined {
    if (by) return by;
    const owners = database
      .listParticipants(roomId)
      .filter((participant) => participant.type === "human" && !guestSessionOf(participant));
    const createdBy = database.getRoom(roomId)?.createdBy;
    return (
      owners.find((participant) => participant.username === createdBy) ??
      owners.sort((a, b) =>
        (b.lastActiveAt ?? b.lastSeenAt).localeCompare(a.lastActiveAt ?? a.lastSeenAt),
      )[0]
    );
  }
  /** 删了一批旧消息：正在看这个房间的网页从已载入的消息里去掉。Agent 不用管（只往后读） */
  function broadcastPruned(roomId: string, outcome: PruneOutcome): void {
    actionsWatches?.reschedule();
    if (outcome.attachments) attachmentSpace.refresh(roomId);
    broadcastRoomReaders(roomId, {
      type: "messages.pruned",
      roomId,
      seqs: outcome.removedSeqs,
      ...(outcome.notice ? { notice: outcome.notice } : {}),
      firstSeq: outcome.firstSeq,
    });
  }
  function broadcastRoomReaders(roomId: string, event: ServerEvent): void {
    const deliver = sender(event);
    for (const connection of connections) {
      const participant = connection.participant;
      if (participant?.roomId === roomId && participant.type === "human")
        deliver(connection.socket);
    }
  }
  /** 手动删除旧消息：操作人要是房间里的人类成员（同清空房间）；同一个房间正在删时不能再开一次 */
  async function pruneRoom(
    roomId: string,
    input: {
      username: string;
      days: number;
      scope: RoomRetentionScope;
      before?: string | undefined;
    },
  ): Promise<RoomPruneResult> {
    if (!database.getRoom(roomId))
      throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
    const actor = database.findParticipant(roomId, input.username);
    if (!actor || actor.type !== "human" || guestSessionOf(actor))
      throw new HiveError("NOT_A_MEMBER", serverText("error.room.pruneHumanOnly"));
    if (roomPruner.pruning(roomId))
      throw new HiveError("ROOM_PRUNE_BUSY", serverText("error.room.pruneBusy"));
    // 带着预览时算的截止时间来的：预览之后又过了一会儿，也只删预览里说的那些，不多删
    const cutoff = retentionCutoff(input.days, clock());
    const before = input.before && input.before < cutoff ? input.before : cutoff;
    return roomRetention.prune({ roomId, before, scope: input.scope, by: actor });
  }
  function prunePreview(
    roomId: string,
    input: { days: number; scope: RoomRetentionScope },
  ): Promise<RoomPrunePreview> {
    if (!database.getRoom(roomId))
      throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
    return roomRetention.preview({
      roomId,
      before: retentionCutoff(input.days, clock()),
      scope: input.scope,
    });
  }
  /** 数据目录用量（设置 →「这台电脑」）；内存库（测试）没有数据目录：只数附件目录 */
  function dataUsage() {
    return databasePath === ":memory:"
      ? roomRetention.dataUsage(attachments.directory, databasePath)
      : roomRetention.dataUsage(path.dirname(databasePath), databasePath);
  }
  function roomStorage(roomId: string) {
    if (!database.getRoom(roomId))
      throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
    return roomRetention.storage(roomId);
  }
  /**
   * 房间被清空或删除：这个房间挂着的权限申请、代发邮件申请直接作废，不回执（提问消息已经不在了）。
   * Agent 执行中的申请告诉它被拒了，免得它一直等；代发邮件的申请就此不发
   */
  function dropRoomApprovals(roomId: string, reason?: string): void {
    for (const [requestId, pending] of approvals) {
      if (pending.roomId !== roomId) continue;
      clearTimeout(pending.timer);
      approvals.delete(requestId);
      approvalByQuestion.delete(pending.questionId);
      const target =
        reason && !pending.onSettle ? onlineAgent(roomId, pending.agentName) : undefined;
      if (target)
        send(target.socket, { type: "approval.decision", requestId, allow: false, reason });
    }
  }
  /** 删除房间后，正在看它的网页、IM 默认房间改去哪：默认房间还在就去默认房间，否则去最早的没归档房间 */
  function fallbackRoomFor(roomId: string): string | undefined {
    const remaining = database.listRooms(false).filter((room) => room.id !== roomId);
    return (remaining.find((room) => room.id === "general") ?? remaining[0])?.id;
  }

  /** 删除房间时这个房间登记的任务目录交给谁：同一个仓库、没归档、最近活跃的房间优先 */
  function worktreeHandoff(roomId: string): Promise<Map<string, string | undefined>> {
    const candidates = database
      .listRooms(false)
      .filter((room) => room.id !== roomId && room.workspace)
      .sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""))
      .map((room) => ({ id: room.id, workspace: room.workspace! }));
    return worktrees.roomHandoff(roomId, candidates);
  }

  /**
   * 删除前能删的检查：房间在、不是默认房间、删了以后还剩没归档的房间。
   * 不用先归档：没归档的房间里在线的 Agent 收到 room.deleted 后离开，和归档时一样不再重连
   */
  function deletableRoom(roomId: string): { room: RoomSummary; fallback: string } {
    const room = database.getRoom(roomId);
    if (!room) throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
    if (roomId === "general")
      throw new HiveError("ROOM_PROTECTED", serverText("error.room.deleteDefault"));
    const fallback = fallbackRoomFor(roomId);
    if (!fallback) throw new HiveError("ROOM_LAST", serverText("error.room.deleteLast"));
    return { room, fallback };
  }

  async function roomDeletePreview(
    roomId: string,
    expectedCreatedAt?: string,
  ): Promise<RoomDeletePreview> {
    if (expectedCreatedAt !== undefined) requireRoomInstance(roomId, expectedCreatedAt);
    const checked = deletableRoom(roomId);
    const plan = await worktreeHandoff(roomId);
    // 等仓库识别的时候房间可能被删掉重建：再查一遍，之后一路同步读完，不把两个房间的数拼在一起
    requireRoomInstance(roomId, checked.room.createdAt);
    const { fallback } = deletableRoom(roomId);
    const { active, ...records } = database.roomRecordCounts(roomId);
    const movedTo = [...plan.values()].find((target) => target);
    const im = imHub.roomDeletionPreview(roomId, fallback);
    const named = (id: string | undefined) => {
      const room = id ? database.getRoom(id) : undefined;
      return room ? { movedTo: { id: room.id, name: room.name } } : {};
    };
    return {
      counts: {
        ...records,
        attachments: attachments.countRoom(roomId),
        invites: access.countRoom(roomId),
        imGroups: imStore.groupsOfRoom(roomId).length,
      },
      active,
      worktrees: {
        moved: [...plan.values()].filter(Boolean).length,
        released: [...plan.values()].filter((target) => !target).length,
        ...named(movedTo),
      },
      imConnections: { count: im.count, ...named(im.movedTo) },
      mailboxes: mailHub.roomDeletionPreview(roomId, fallback),
    };
  }

  /**
   * 房主彻底删除一个房间（归档没归档都行）：先收尾，再在一个事务里删干净，最后按引用计数删附件文件。
   * 1. 还没结束的调用按「停止」的逻辑停掉（在线的 Agent 收到停止请求）；定时任务随房间记录删掉，不会再触发；
   * 2. 访客链接作废、访客断开；这个房间里的连接（网页、Agent）收到 room.deleted 后断开，Agent 不再重连；
   * 3. 飞书等 IM：绑定的群解绑，默认发到这里的连接改发到别的房间，粘性、改投、菜单里指向它的清掉；
   *    邮箱连接器：从可用房间里去掉，提醒发在这里的改成不提醒，只在这里可用的断开（见 MailHub.roomDeletionPlan）；
   * 4. 派到这里还在修的故障单重新打开；任务目录登记转到同一个仓库的其他房间，没有就解除登记；
   * 5. 一个事务里删掉这个房间在各表里的记录，记一条删除日志（谁、什么时候、删了哪个房间、各多少条）。
   * 工作区目录、仓库、任务线目录和代码都不动。本机 Agent 加入的是所有没归档的房间：房间没归档时它们在这里，
   * 收到 room.deleted 后离开这个房间（Agent 本身留着，别的房间照常）；同一个 ID 以后不会被加入请求自动建回来，
   * 要用由房主重新新建
   */
  async function deleteRoom(
    roomId: string,
    input: RoomDeleteRequest & { via: string },
  ): Promise<RoomDeleteResponse["deleted"]> {
    if (input.expectedCreatedAt !== undefined) requireRoomInstance(roomId, input.expectedCreatedAt);
    const checked = deletableRoom(roomId);
    if (input.confirmName.trim() !== checked.room.name.trim())
      throw new HiveError("ROOM_DELETE_CONFIRM", serverText("error.room.deleteConfirm"));
    const plan = await worktreeHandoff(roomId);
    // 等仓库识别的时候房间可能被恢复、被别人删了又用同一个 ID 重建：再查一遍，之后一路同步做完
    requireRoomInstance(roomId, checked.room.createdAt);
    const { room, fallback } = deletableRoom(roomId);
    // 群解绑在收尾里就做了：先数下来，记进删除日志
    const imGroups = imStore.groupsOfRoom(roomId).length;

    imHub.roomDeleting(roomId, fallback);
    incidentDesk.roomDeleted(roomId);
    const actor = { roomId, username: input.username };
    for (const invocation of database.listUnfinishedInvocations(roomId)) {
      try {
        cancelInvocation(actor, invocation.id, serverText("room.deletedStop"));
      } catch (error) {
        app.log.warn({ err: error, invocationId: invocation.id }, "stop before room delete failed");
      }
    }
    endSessionConnections(access.roomSessionIds(roomId), "revoked");
    const deletedEvent: ServerEvent = { type: "room.deleted", roomId, fallbackRoomId: fallback };
    for (const connection of [...connections]) {
      if (connection.participant?.roomId !== roomId) continue;
      send(connection.socket, deletedEvent);
      connection.socket.close(4404, "Room deleted");
      disconnect(connection);
    }
    const participantIds = database.listParticipants(roomId).map((participant) => participant.id);

    const result = database.connection().transaction(() => {
      const worktreeResult = worktrees.releaseRoom(roomId, plan);
      const attachmentResult = attachments.deleteRoom(roomId);
      imStore.deleteRoom(roomId);
      const mailboxesDisconnected = mailHub.applyRoomDeletion(roomId, fallback);
      const { count: invites, rehomed } = access.deleteRoom(roomId);
      // 第一次加入的是这个房间、还能进别的房间的访客：已读位置和个人设置换到新键上，免得下面按前缀一起清掉
      for (const guest of rehomed)
        database.moveReader(
          guestReaderKey(guest.from, guest.username),
          guestReaderKey(guest.to, guest.username),
        );
      incidentStore.deleteRoom(roomId);
      const records = database.deleteRoomRecords(roomId);
      const counts = {
        ...records,
        attachments: attachmentResult.rows,
        invites,
        imGroups,
        worktreesMoved: worktreeResult.moved,
        worktreesReleased: worktreeResult.released,
      };
      database.recordRoomDeletion({
        roomId,
        roomName: room.name,
        deletedBy: input.username,
        via: input.via,
        counts,
      });
      return { counts, blobs: attachmentResult.blobs, mailboxesDisconnected };
    })();

    // 事务已提交：文件按引用计数删，内存里的状态跟着清掉
    actionsWatches?.reschedule();
    const files = attachments.removeUnreferenced(result.blobs);
    void mailHub.forget(result.mailboxesDisconnected);
    for (const [invocationId, trace] of traces)
      if (trace.roomId === roomId) traces.delete(invocationId);
    dropRoomApprovals(roomId);
    // 接入的远端 Agent 在这个房间里的会话随房间删掉了：请远端停掉 Agent，等房主另选房间
    agentTunnels?.syncSessions();
    for (const id of participantIds) {
      agentSessions.delete(id);
      agentContexts.delete(id);
      agentModels.delete(id);
      pendingNewSessions.delete(id);
      worktreeRuntimeAgents.delete(id);
      bumpOfflineQuotaSeq(id);
      lastQuotas.delete(id);
      offlineQuotas.delete(id);
      offlineQuotaRefresh.delete(id);
    }
    const leadTimer = leadTimers.get(roomId);
    if (leadTimer) clearTimeout(leadTimer);
    leadTimers.delete(roomId);
    leadArrivals.delete(roomId);
    roomBranches.delete(roomId);
    armScheduleTimer();
    broadcastAll(deletedEvent);
    // 置顶的位置往前挪了：后面的房间（整组置顶的是组里的房间）各推一次新摘要
    const shifted = new Map(
      roomPins()
        .flatMap(roomsOfPin)
        .map((pinned) => [pinned.id, pinned]),
    );
    for (const pinned of shifted.values())
      broadcastAll({ type: "rooms.changed", room: withBranch(pinned) });
    // 转过去的任务目录尽快出现在新房间的清理提醒里
    if (result.counts.worktreesMoved)
      void worktrees.scan().catch((error) => app.log.warn({ err: error }, "worktree scan failed"));
    const deleted = { ...result.counts, files };
    app.log.info(
      { roomId, roomName: room.name, by: input.username, via: input.via, deleted },
      "room deleted",
    );
    return deleted;
  }

  /** 房间设置、清空、删除和任务目录都属于原房间。同一 ID 的新房间不能接收旧弹窗的操作。 */
  function requireRoomInstance(roomId: string, expectedCreatedAt?: string) {
    const room = database.getRoom(roomId);
    if (!room || (expectedCreatedAt !== undefined && room.createdAt !== expectedCreatedAt))
      throw new HiveError("ROOM_CHANGED", serverText("error.room.notFound"));
    return room;
  }

  /** 房间里登记的一条任务线；别的房间的一律当不存在 */
  function roomWorktree(roomId: string, id: string) {
    const workspace = database.getRoom(roomId)?.workspace;
    if (!workspace) throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
    const record = worktrees.allRecords().find((item) => item.id === id);
    if (!record || record.roomId !== roomId)
      throw new HiveError(
        "WORKTREE_UNREGISTERED",
        serverText("error.worktree.unregistered", { path: id }),
      );
    return { workspace, record };
  }

  function roomRepository(roomId: string) {
    const room = database.getRoom(roomId);
    if (!room?.workspace) throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
    return { roomId, roomCreatedAt: room.createdAt, workspace: room.workspace };
  }

  /** 我以访客身份加入的别人的房间（网页版侧栏列出）：沙箱、内存数据库默认不记 */
  const guestRoomsFile =
    options.guestRoomsFile === false
      ? undefined
      : (options.guestRoomsFile ??
        (sandbox || databasePath === ":memory:"
          ? undefined
          : path.join(path.dirname(databasePath), "guest-rooms.json")));
  const guestRooms = guestRoomsFile
    ? new GuestRooms({
        store: new GuestRoomsStore(guestRoomsFile, clock),
        ...(options.guestRoomsFetch ? { fetch: options.guestRoomsFetch } : {}),
        ...(options.guestRoomsSocket ? { socket: options.guestRoomsSocket } : {}),
        ...(options.guestRoomsPostTimeoutMs
          ? { postTimeoutMs: options.guestRoomsPostTimeoutMs }
          : {}),
        now: clock,
      })
    : undefined;

  /**
   * 别人的服务器（docs/research/remote-rooms-native-ui.md）：连对方的那一层、经本机取附件（块 B，/remote/…，
   * 见 remote/relay-routes.ts），和每台一条的后台连接（块 C）：收未读、@ 你的，推给本机房主页面
   * （remote.mention、guest-rooms.changed），开着推送的交给 ImHub 推飞书私聊
   */
  const remotePeers =
    guestRooms && guestRoomsFile
      ? new RemotePeers({
          store: guestRooms.store,
          selfPorts: () => {
            const address = app.server.address();
            return address && typeof address === "object" ? [address.port] : [];
          },
          ...options.remotePeers,
        })
      : undefined;
  const remoteAttachments =
    remotePeers && guestRoomsFile
      ? new RemoteAttachments({
          dir: options.remoteCacheDir ?? path.join(path.dirname(guestRoomsFile), "remote-cache"),
          peers: remotePeers,
        })
      : undefined;
  const remoteLinks =
    guestRooms && remotePeers && options.remoteLinks !== false && !sandbox
      ? new RemoteLinks({
          peers: remotePeers,
          guestRooms,
          ownerPagesOpen: () => [...connections].some(isOwnerPage),
          emit: emitToOwnerPages,
          onMention: (mention, context) => imHub.notifyOwnerRemoteMention(mention, context),
          onForget: (key) => imHub.dropRemoteMentions(key),
          now: clock,
          log: (message, detail) => app.log.info(detail ?? {}, message),
          ...(options.remoteLinks?.timings ? { timings: options.remoteLinks.timings } : {}),
        })
      : undefined;
  if (remoteLinks) guestRooms?.setOverlay((server) => remoteLinks.decorate(server));

  /** 这个请求看来哪些地址就是本机 Hive：粘贴自己的邀请链接时直接打开，不当别人的房间加入 */
  function localOrigins(request: FastifyRequest): string[] {
    const origins = new Set<string>();
    const add = (url: string | undefined) => {
      try {
        if (url) origins.add(new URL(url).origin);
      } catch {
        // 不是地址的跳过
      }
    };
    add(linkBase(request));
    const host = request.headers.host;
    if (typeof host === "string" && HOST_HEADER.test(host)) {
      add(`${request.protocol}://${host}`);
      const port = /:(\d+)$/.exec(host)?.[1];
      if (port)
        for (const name of ["localhost", "127.0.0.1", "[::1]"]) add(`http://${name}:${port}`);
    }
    for (const item of options.shareUrls?.() ?? []) add(item.url);
    return [...origins];
  }

  // 范围与房间先一起落库，成功后再断开连接、广播，避免建房时短暂加入或回滚时误踢。
  function applyRoomAgents(
    roomId: string,
    changes?: Array<{ id: string; join: boolean }>,
  ): string[] {
    if (!changes?.length) return [];
    const managed = database.listLocalAgents();
    return changes.map(({ id, join }) => {
      const local = managed.find((agent) => agent.id === id);
      if (local) {
        database.setAgentRoomScope(
          local.name,
          withAgentRoom(database.agentRoomScope(local.name), roomId, join),
        );
        return local.name;
      }
      const member = database.getParticipant(id);
      if (
        !member ||
        member.roomId !== roomId ||
        member.type !== "agent" ||
        (!guestSessionOf(member) &&
          managed.some((a) => a.name.toLocaleLowerCase() === member.username.toLocaleLowerCase()))
      )
        throw new HiveError("ROOM_SCOPE_INVALID", serverText("error.room.invalidScope"));
      database.setRoomBlocked(member, !join);
      return member.username;
    });
  }

  function syncRoomAgent(roomId: string, name: string) {
    const member = database.findParticipant(roomId, name);
    if (!member || member.type !== "agent") return;
    if (member.roomBlocked) {
      actionsWatches?.reschedule();
      const target = onlineAgent(roomId, name);
      if (target) {
        send(target.socket, {
          type: "error",
          code: "ROOM_AGENT_EXCLUDED",
          ...wsText(serverText("error.room.excluded")),
        });
        target.socket.close(1008, "Agent excluded");
        disconnect(target);
      }
      const room = database.getRoom(roomId);
      if (room?.leadAgent?.toLocaleLowerCase() === name.toLocaleLowerCase()) {
        database.updateRoom(roomId, { leadAgent: null });
        reconcileLead(roomId);
      }
    }
    broadcast(roomId, {
      type: "presence.changed",
      participant: withAccess(database.getParticipant(member.id)!),
    });
  }

  const mobileDevices = new MobileDevices(database.connection(), clock);
  const mobileOwner = (p: Participant) => p.type === "human" && !guestSessionOf(p);
  const authorizeRoomAgents = registerLocalAgentRoutes(app, localAgents, {
    mobile: {
      devices: mobileDevices,
      origin: () => mobileOrigin(options.publicUrl ? resolveUrl(options.publicUrl) : webBase()),
      choices: () =>
        database.listRooms(false).flatMap(({ id: roomId, name }) =>
          database
            .listParticipants(roomId)
            .filter(mobileOwner)
            .map(({ id: memberId, username }) => ({ roomId, name, memberId, username })),
        ),
    },
    members: {
      canRemove(agent, expected) {
        // 成员 ID 按房间和名字复用。只有最后一次接入核实过归属，离线时才仍可操作。
        const member = database.getParticipant(expected.memberId);
        if (
          !member ||
          member.roomId !== expected.roomId ||
          member.type !== "agent" ||
          member.managedRevision !== expected.revision ||
          member.status !== expected.memberStatus ||
          member.hidden ||
          member.roomBlocked ||
          guestSessionOf(member) ||
          member.provider !== agent.provider ||
          member.username !== agent.name ||
          !agentJoinsRoom(agent.roomScope, member.roomId) ||
          !database.isManagedMember(member.id, agent.id) ||
          localAgents?.isRemoving(agent.name)
        )
          return false;
        const current = onlineAgent(member.roomId, agent.name);
        if (
          member.status === "offline"
            ? !!current
            : agent.status !== "running" ||
              current?.participant?.managedRevision !== expected.revision
        )
          return false;
        // 全局停止会涉及同名连接和任务。另一房间有同名手工连接时也不能代它确认。
        for (const connection of connections) {
          const other = connection.participant;
          if (
            other?.type !== "agent" ||
            other.username.toLocaleLowerCase() !== agent.name.toLocaleLowerCase()
          )
            continue;
          if (expected.scope === "room" && other.roomId !== member.roomId) continue;
          if (
            connection.socket.readyState !== connection.socket.OPEN ||
            !connection.localLaunchId ||
            database.matchLocalLaunch(agent.name, agent.provider, connection.localLaunchId) !==
              agent.id
          )
            return false;
        }
        return true;
      },
      changeScope(name, scope) {
        for (const id of database.setAgentRoomScope(name, scope)) {
          syncRoomAgent(id, name);
          broadcastAll({ type: "rooms.changed", room: withBranch(database.getRoom(id)!) });
        }
      },
      removedAgents: () =>
        database
          .listRemovedLocalAgents()
          .filter(
            (agent) =>
              !database
                .participantsNamed(agent.name)
                .some(
                  (participant) =>
                    participant.type !== "agent" || Boolean(guestSessionOf(participant)),
                ),
          ),
      identityOwner(roomId, name) {
        const room = database.getRoom(roomId);
        if (!room || room.archivedAt)
          throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFoundOrArchived"));
        const owner = findIdentityOwner(roomId, name);
        if (!owner) throw new HiveError("NOT_A_MEMBER", serverText("error.im.ownerIdentity"));
        return owner.username;
      },
      requireRemoved: (id, name, roomId) => {
        const participant = database.getParticipant(id);
        if (!participant || (roomId && participant.roomId !== roomId))
          throw new HiveError("MEMBER_NOT_FOUND", serverText("error.member.notFound"));
        if (
          name !== undefined &&
          localAgents
            ?.list()
            .some(
              (agent) =>
                agent.name.toLocaleLowerCase() === participant.username.toLocaleLowerCase(),
            )
        )
          throw new HiveError(
            "LOCAL_AGENT_NAME_TAKEN",
            serverText("error.localAgent.nameExists", { name }),
          );
        if (name !== undefined && onlineAnywhere(participant.username, false))
          throw new HiveError(
            "LOCAL_AGENT_NAME_TAKEN",
            serverText("error.localAgent.nameInUse", { name }),
          );
        if (
          participant.type !== "agent" ||
          participant.status !== "offline" ||
          guestSessionOf(participant) ||
          (name !== undefined &&
            name.toLocaleLowerCase() !== participant.username.toLocaleLowerCase()) ||
          !database
            .listRemovedLocalAgents()
            .some(
              (agent) =>
                agent.name.toLocaleLowerCase() === participant.username.toLocaleLowerCase(),
            )
        )
          throw new HiveError("MEMBER_NOT_REMOVED", serverText("error.localAgent.notRemoved"));
      },
      hide: (id) => {
        const participant = database.hideParticipant(id);
        actionsWatches?.reschedule();
        bumpOfflineQuotaSeq(id);
        clearLastQuota(id);
        offlineQuotas.delete(id);
        offlineQuotaRefresh.delete(id);
        broadcast(participant.roomId, {
          type: "presence.changed",
          participant: withAccess(participant),
        });
        reconcileLead(participant.roomId);
      },
      agentRemoved: async (name) => {
        actionsWatches?.reschedule();
        const members = database.participantsNamed(name);
        reconcileLeads(members.map((participant) => participant.roomId));
        // 进程退出通知可能比本机连接的断开先到。只等删除当下的连接，不追着后来同名接入的成员等。
        const closing: Promise<unknown>[] = [];
        for (const member of members) {
          if (member.type !== "agent") continue;
          bumpOfflineQuotaSeq(member.id);
          offlineQuotas.delete(member.id);
          offlineQuotaRefresh.delete(member.id);
          if (!member.hidden && !onlineAgent(member.roomId, member.username)) notifyQuota(member);
          for (const connection of onlineByName.get(participantKey(member.roomId, name)) ?? []) {
            if (connection.local) {
              closing.push(
                once(connection.socket, "close", { signal: AbortSignal.timeout(STOP_GRACE_MS) }),
              );
            }
          }
        }
        // 超时或连接出错都不撤销删除；新建仍按实时在线名单判断。
        await Promise.allSettled(closing);
      },
      agentAppearanceChanged: (name) => broadcastAppearance(name),
    },
    worktrees: {
      list: async (roomId, options) => {
        const { workspace, createdAt: roomCreatedAt } = requireRoomInstance(roomId);
        if (!workspace)
          return { worktrees: [], roomCreatedAt, autoCleanup: worktrees.autoCleanup(roomId) };
        // 先看远端主分支，再列清单：刚取到的最新提交这一次就能用上
        const remote = await worktrees.remote(workspace, options?.fresh);
        const statuses = (await worktrees.list(workspace, options)).filter(
          (item) => item.worktree.roomId === roomId,
        );
        // 清单查询期间同一 ID 可能已被新房间占用，不把旧清单和新设置拼在一起。
        requireRoomInstance(roomId, roomCreatedAt);
        const batches = worktrees.roomBatches(roomId, statuses);
        return {
          worktrees: statuses,
          roomCreatedAt,
          ...(remote ? { remote } : {}),
          autoCleanup: worktrees.autoCleanup(roomId),
          cleanupBatch: batches[0] ? { id: batches[0].id, count: batches[0].items.length } : null,
        };
      },
      notice: (roomId) => {
        const { workspace, createdAt: roomCreatedAt } = requireRoomInstance(roomId);
        if (!workspace)
          return {
            worktrees: [],
            roomCreatedAt,
            autoCleanup: worktrees.autoCleanup(roomId),
            cleanupBatch: null,
          };
        return { worktrees: [], roomCreatedAt, ...worktrees.roomCleanupNotice(roomId) };
      },
      cleanup: async (roomId, input) => {
        const workspace = database.getRoom(roomId)?.workspace;
        if (!workspace) throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
        const results = [];
        for (const selection of input.items) {
          const record = worktrees
            .allRecords()
            .find((item) => item.id === selection.id && item.roomId === roomId);
          if (!record) {
            results.push({
              id: selection.id,
              removed: false,
              error: "Registered worktree no longer exists in this room",
            });
            continue;
          }
          try {
            const result = await worktrees.remove(workspace, {
              path: record.path,
              expected: record,
              expectedCommit: selection.headCommit,
              legacyCheckout: selection.legacyCheckout,
              leftovers: selection.leftovers,
              deleteBranch: input.deleteBranch,
              keepBranch: selection.keepBranch,
            });
            results.push({ id: selection.id, ...result });
          } catch (error) {
            results.push({
              id: selection.id,
              removed: false,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        return { results };
      },
      repair: async (roomId, id, action) => {
        const workspace = database.getRoom(roomId)?.workspace;
        if (!workspace) throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
        const record = worktrees.allRecords().find((item) => item.id === id);
        if (!record || record.roomId !== roomId)
          throw new HiveError(
            "WORKTREE_UNREGISTERED",
            serverText("error.worktree.unregistered", { path: id }),
          );
        return worktrees.repair(workspace, id, action);
      },
      discardPreview: async (roomId, id) => {
        const { workspace, record } = roomWorktree(roomId, id);
        return worktrees.discardPreview(workspace, record.path);
      },
      leftovers: async (roomId, id) => {
        const { workspace, record } = roomWorktree(roomId, id);
        return worktrees.leftoversPreview(workspace, record.path);
      },
      manual: (roomId, input) => worktrees.manualList(roomRepository(roomId), input),
      manualPreview: (roomId, path, context) =>
        worktrees.manualRoomPreview(roomRepository(roomId), path, context),
      removeManual: async (roomId, input) =>
        worktrees.removeManual(roomRepository(roomId), { ...input, roomId }),
      discard: async (roomId, id, { headCommit, by, legacyCheckout, confirmation, leftovers }) => {
        const { workspace, record } = roomWorktree(roomId, id);
        const result = await worktrees.discard(workspace, {
          path: record.path,
          expected: record,
          expectedCommit: headCommit,
          confirmation,
          legacyCheckout,
          leftovers,
          by,
        });
        return { ...result, branch: record.branch };
      },
      configure: (roomId, enabled, expectedCreatedAt) => {
        requireRoomInstance(roomId, expectedCreatedAt);
        worktrees.setAutoCleanup(roomId, enabled);
      },
      request: (roomId, batchId) => {
        const batch = worktrees.cleanupBatch(batchId);
        if (!batch || batch.roomId !== roomId) return false;
        const accepted = worktrees.requestCleanup(batch.id, batch.ownerName);
        if (accepted)
          void worktrees
            .scan()
            .catch((error) => app.log.warn({ err: error }, "worktree cleanup failed"));
        return accepted;
      },
    },
    clearRoom,
    deleteRoom,
    roomDeletePreview,
    storage: {
      checkRoom: (roomId, expectedCreatedAt) => {
        if (expectedCreatedAt !== undefined) requireRoomInstance(roomId, expectedCreatedAt);
      },
      room: roomStorage,
      setAttachmentQuota: (roomId, quotaBytes) => {
        attachmentSpace.setQuota(roomId, quotaBytes);
        return roomStorage(roomId);
      },
      setAttachmentRolling: (roomId, enabled) => {
        attachmentSpace.setRolling(roomId, enabled);
        return roomStorage(roomId);
      },
      dismissAttachmentNotice: (roomId, id) => attachmentSpace.dismiss(roomId, id),
      previewAttachments: (roomId, scope) => roomPruner.previewAttachments(roomId, scope),
      pruneAttachments: (roomId, input) => {
        const count = attachmentSpace.prune(roomId, input);
        return { count, storage: roomStorage(roomId) };
      },
      setRetention: (roomId, retention) => {
        roomStorage(roomId);
        return roomRetention.setRetention(roomId, retention);
      },
      prunePreview,
      prune: pruneRoom,
      // 内存库（测试）没有数据目录：只数附件目录
      dataUsage,
      compact: async () => {
        await roomRetention.compact();
        return dataUsage();
      },
    },
    ...(sandbox
      ? {
          openTerminal: () =>
            Promise.reject(new HiveError("SANDBOX_DISABLED", serverText("error.sandbox.disabled"))),
          spawnRuntimeLogin: () => {
            throw new HiveError("SANDBOX_DISABLED", serverText("error.sandbox.disabled"));
          },
        }
      : {
          ...(options.openTerminal ? { openTerminal: options.openTerminal } : {}),
          ...(options.spawnRuntimeLogin ? { spawnRuntimeLogin: options.spawnRuntimeLogin } : {}),
          ...(options.runtimeLoginTimeoutMs !== undefined
            ? { runtimeLoginTimeoutMs: options.runtimeLoginTimeoutMs }
            : {}),
          ...(options.runtimeLoginGraceMs !== undefined
            ? { runtimeLoginGraceMs: options.runtimeLoginGraceMs }
            : {}),
        }),
    ...(options.revealInFolder ? { revealInFolder: options.revealInFolder } : {}),
    ...(sandbox
      ? {
          openWithDefaultApp: () =>
            Promise.reject(new HiveError("SANDBOX_DISABLED", serverText("error.sandbox.disabled"))),
        }
      : options.openWithDefaultApp
        ? { openWithDefaultApp: options.openWithDefaultApp }
        : {}),
    attachmentFilesDir: options.attachmentFilesDir ?? path.join(attachmentRoot, "files"),
    // 产物 / 附件「用本机应用打开」「在访达中显示」：只认这个房间里随消息发出、没撤回的
    roomAttachment: (roomId, attachmentId) => {
      const item = attachments.get(attachmentId);
      if (!item || item.roomId !== roomId || !item.messageId)
        throw new HiveError("ATTACHMENT_NOT_FOUND", serverText("error.attachment.notInRoom"));
      if (item.revokedAt)
        throw new HiveError("ATTACHMENT_REVOKED", serverText("error.attachment.messageRecalled"));
      return item;
    },
    roomWorkspace: (roomId) => {
      const room = database.getRoom(roomId);
      if (!room) throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
      return room.workspace ?? undefined;
    },
    // 工作区面板「在访达中显示」：和只读浏览接口同样的来源解析与路径校验
    workspaceFile: async (roomId, source, file) => {
      const room = database.getRoom(roomId);
      const root =
        source === "workspace"
          ? room?.workspace
          : worktrees
              .allRecords()
              .find((record) => record.id === source && record.roomId === roomId)?.path;
      if (!root)
        throw new HiveError(
          "WORKSPACE_PATH_NOT_FOUND",
          serverText("error.workspaceFiles.sourceNotFound"),
        );
      return resolveInside(await userFsPromises.realpath(root), file);
    },
    agentSession: (roomId, agentName, sessionScope = "main") => {
      const agent = database.findParticipant(roomId, agentName);
      const session = agent ? agentSessions.get(agent.id)?.get(sessionScope) : undefined;
      if (!agent || !session) return undefined;
      const conn = onlineAgent(roomId, agentName);
      const concurrent = conn?.features?.includes(AGENT_FEATURES.concurrentSessions) === true;
      const targetSessionId = sessionScope === "main" ? undefined : sessionScope;
      const matchesScope = (item: Invocation) => !concurrent || item.sessionId === targetSessionId;
      // 排队中的也算：它马上会开始，终端开着就成了两边同时写一个会话
      const busy =
        database.listExecutingInvocations(agent.id).some(matchesScope) ||
        database
          .listInvocations(roomId)
          .some(
            (item) => item.agentId === agent.id && item.status === "queued" && matchesScope(item),
          );
      return { ...session, busy };
    },
    localSecret,
    isLocal,
    isLocalNetwork,
    now: clock,
    /** 房主给本机 Agent 在这个房间里换新会话：Bridge 确认后返回，queued 表示它手上有任务、做完再换 */
    newAgentSession: async (roomId: string, agentName: string, sessionScope?: string) => {
      if (!database.getRoom(roomId))
        throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFound"));
      const participant = database.findParticipant(roomId, agentName);
      if (!participant || participant.type !== "agent")
        throw new HiveError(
          "MEMBER_NOT_FOUND",
          serverText("error.newSession.notInRoom", { agent: agentName }),
        );
      // 只发给它自己在这个房间的连接：访客用同一个名字接进来的不算，旧版 Bridge 不认这条消息
      const named = onlineByName.get(participantKey(roomId, agentName));
      const live = [...(named ?? [])].filter(
        (connection) =>
          connection.participant?.id === participant.id &&
          connection.socket.readyState === connection.socket.OPEN,
      );
      const target = live.find(acceptsNewSession);
      if (!target)
        throw new HiveError(
          live.length ? "AGENT_NEW_SESSION_OUTDATED" : "AGENT_NEW_SESSION_OFFLINE",
          serverText(live.length ? "error.newSession.outdated" : "error.newSession.offline", {
            agent: agentName,
          }),
        );
      const scoped =
        sessionScope && target.features?.includes(AGENT_FEATURES.concurrentSessions)
          ? sessionScope
          : undefined;
      try {
        return {
          queued: await newSessionRequests.request(target, (requestId) =>
            send(target.socket, {
              type: "agent.new-session",
              requestId,
              ...(scoped ? { sessionId: scoped } : {}),
            }),
          ),
          scoped: Boolean(scoped),
        };
      } catch (error) {
        if (error instanceof BridgeRequestError)
          throw new HiveError(
            "AGENT_NEW_SESSION_NO_REPLY",
            serverText("error.newSession.noReply", { agent: agentName }),
          );
        throw error;
      }
    },
    ownerDevices: {
      list: () => ownerDevices.list(),
      revoke: revokeOwnerDevice,
      // 包括已超期但可能还连着 WS 的：全部退出不能漏掉
      revokeAll: (except) =>
        ownerDevices
          .unrevokedIds()
          .filter((id) => id !== except)
          .filter((id) => revokeOwnerDevice(id)),
      pair: () => ownerDevices.createPairTicket(),
      webBase,
      joinToken: () => joinToken,
      resolve: (token) => {
        const id = ownerDevices.resolve(token);
        return id ? ownerDevices.get(id) : undefined;
      },
    },
    ownerPassword: {
      status: () => {
        const updatedAt = ownerPassword.updatedAt();
        return { set: ownerPassword.isSet(), ...(updatedAt ? { updatedAt } : {}) };
      },
      check: checkOwnerPassword,
      acceptable: acceptablePassword,
      set: (password) => ownerPassword.set(password),
      clear: () => ownerPassword.clear(),
      signOutPasswordDevices: (except) =>
        ownerDevices
          .idsBySource("password")
          .filter((id) => id !== except)
          .filter((id) => revokeOwnerDevice(id)).length,
    },
    notifyOwner: (text) => void imHub.notifyOwner(text),
    remoteAgents: remoteAgentActions,
    ...(options.runtimeCredentials && !sandbox
      ? {
          runtimeCredentials: options.runtimeCredentials,
          ...(runtimeProfiles ? { runtimeProfiles } : {}),
          mcpHealth: {
            read: () => database.getSetting("mcpHealth"),
            write: (value: string) => database.setSetting("mcpHealth", value),
          },
        }
      : {}),
    ...(options.skillMarket ? { skillMarket: options.skillMarket } : {}),
    ...(options.agentClis && !sandbox ? { agentClis: options.agentClis } : {}),
    ...(options.npmUpdates && !sandbox ? { npmUpdates: options.npmUpdates } : {}),
    slowOps: () => slowOps.list(),
    ...(pluginRegistry ? { plugins: pluginRegistry } : {}),
    ...(pluginMarket ? { pluginMarket } : {}),
    incidents: {
      snapshot: () => incidentDesk.snapshot(),
      updateSettings: (patch) => incidentDesk.updateSettings(patch),
      act: (id, action) => incidentDesk.act(id, action),
      decide: (id, decision, by) => incidentDesk.decide(id, decision, by),
    },
    keepAwake: {
      state: () => keepAwake?.state(),
      update: (patch) => keepAwake?.update(patch),
    },
    stopImpact: () => ({
      imConnections: imHub
        .listAll()
        .filter(
          (connection) => connection.status === "connected" || connection.status === "connecting",
        ).length,
      ...countConnectionImpact(connections, isLocalAgentName),
      schedules: database.countPendingSchedules(),
    }),
    ...(networkProxy ? { networkProxy } : {}),
    ...(options.publicUrlSetting ? { publicUrl: options.publicUrlSetting } : {}),
    ...(options.remoteJoins && !sandbox ? { remoteJoins: options.remoteJoins } : {}),
    ...(guestRooms
      ? {
          guestRooms: {
            service: guestRooms,
            localOrigins,
            hooks: {
              changed: (server: GuestServer) =>
                emitToOwnerPages({ type: "guest-rooms.changed", server }),
              ...(remoteLinks
                ? {
                    mentions: (key?: string) => remoteLinks.mentions(key),
                    opened: (origin: string, roomId: string) =>
                      remoteLinks.viewed(remoteKeyOf(origin), roomId),
                  }
                : {}),
              // 忘掉的那台：RemotePeers 已经从 guest-rooms.json 的改动里自己 purge 了（断开连接、清附件缓存），
              // 这里只让后台连接对一遍
              serversChanged: () => remoteLinks?.reconcile(),
            },
          },
        }
      : {}),
    ...(remotePeers
      ? {
          remote: {
            peers: remotePeers,
            ...(remoteAttachments ? { attachments: remoteAttachments } : {}),
            // 网页用本机界面看别人的哪个房间（加入、room.switch）：后台连接下次连时进它
            ...(remoteLinks
              ? { onViewed: (key: string, roomId: string) => remoteLinks.viewed(key, roomId) }
              : {}),
          },
        }
      : {}),
    ...(agentTunnels ? { agentTunnels } : {}),
    ...(telemetry ? { telemetry } : {}),
  });

  /* ---------- 访问控制：房主（join token）与限时访客 ---------- */

  function principalForToken(token: string | undefined): Principal | undefined {
    if (!token) return undefined;
    if (token === joinToken) return { kind: "admin" };
    if (isOwnerDeviceToken(token)) {
      const deviceId = ownerDevices.resolve(token);
      return deviceId ? { kind: "admin", deviceId } : undefined;
    }
    if (!isGuestToken(token)) return undefined;
    const resolved = access.resolveToken(token, clock());
    return resolved ? guestPrincipal(resolved) : undefined;
  }

  function bearerToken(request: { headers: { authorization?: string | undefined } }) {
    const header = request.headers.authorization;
    return header?.startsWith("Bearer ") ? header.slice(7) : undefined;
  }

  function requestPrincipal(request: { headers: { authorization?: string | undefined } }) {
    return principalForToken(bearerToken(request));
  }

  function canAccessRoom(principal: Principal, roomId: string): boolean {
    return principal.kind === "admin" || principal.rooms.has(roomId);
  }

  /** 访客能看的房间；房主是 undefined（全部） */
  function guestRoomIds(principal: Principal): string[] | undefined {
    return principal.kind === "admin" ? undefined : [...principal.rooms.keys()];
  }

  /** 没有凭证 401；凭证有效但不属于这个房间 403。返回 undefined 时已经回复了错误 */
  function guard(
    request: { headers: { authorization?: string | undefined } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown } },
    roomId?: string,
  ): Principal | undefined {
    const principal = requestPrincipal(request);
    if (!principal) {
      reply
        .code(401)
        .send({ ...errorText(serverText("error.auth.unauthorized")), code: "UNAUTHORIZED" });
      return undefined;
    }
    if (roomId !== undefined && !canAccessRoom(principal, roomId)) {
      reply
        .code(403)
        .send({ ...errorText(serverText("error.auth.roomForbidden")), code: "ROOM_FORBIDDEN" });
      return undefined;
    }
    return principal;
  }

  function adminOnly(
    request: { headers: { authorization?: string | undefined } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  ): boolean {
    const principal = guard(request, reply);
    if (!principal) return false;
    if (principal.kind !== "admin") {
      reply
        .code(403)
        .send({ ...errorText(serverText("error.auth.ownerOnly")), code: "OWNER_ONLY" });
      return false;
    }
    return true;
  }

  /** 成员最近的访客会话（同类型）；房主与本机 Agent 没有 */
  function guestSessionOf(participant: Pick<Participant, "roomId" | "username" | "type">) {
    const session = access.latestSessionFor(participant.roomId, participant.username);
    return session && session.kind === participant.type
      ? access.resolve(session, clock())
      : undefined;
  }

  /** 在线 Agent 的代码版本，以及是否在跑旧代码（本机 Agent 按同一份代码精确判断，别处的只比包版本） */
  function withVersion(participant: Participant): Participant {
    if (participant.type !== "agent" || participant.status === "offline") return participant;
    const named = onlineByName.get(participantKey(participant.roomId, participant.username));
    let version: AgentCodeVersion | undefined;
    let workspace: AgentWorkspace | undefined;
    let hiveTools: AgentHiveTools | undefined;
    for (const connection of named ?? []) {
      version ??= connection.version;
      workspace ??= connection.workspace;
      hiveTools ??= connection.hiveTools;
    }
    const context = contextOf(participant);
    const lastModel = lastModelOf(participant);
    const pendingEntry = pendingNewSessions.get(participant.id);
    const newSessionPending = pendingEntry?.all === true;
    const newSessionPendingSessions =
      pendingEntry && pendingEntry.sessions.size > 0 ? [...pendingEntry.sessions] : undefined;
    const outdated =
      localAgents?.outdatedByName(participant.username) ??
      isAgentOutdated(version, localAgents?.currentCodeVersion(), false);
    if (
      !version &&
      !outdated &&
      !workspace &&
      !hiveTools &&
      !context &&
      !lastModel &&
      !newSessionPending &&
      !newSessionPendingSessions
    ) {
      return participant;
    }
    return {
      ...participant,
      ...(version ? { version } : {}),
      ...(workspace ? { workspace } : {}),
      ...(hiveTools ? { hiveTools } : {}),
      ...(context ? { context } : {}),
      ...(lastModel ? { lastModel } : {}),
      ...(outdated ? { outdated: true } : {}),
      ...(newSessionPending ? { newSessionPending: true } : {}),
      ...(newSessionPendingSessions ? { newSessionPendingSessions } : {}),
    };
  }

  /**
   * Agent 名字 → 它在任一房间最近一轮用的模型：「自动」头像按它认厂商，所以同一个 Agent 在各房间头像一致。
   * 没记过的第一次从用量账本里查（查不到记 null），之后跟着用量上报更新
   */
  const modelsByName = new Map<string, { id: string; at: string } | null>();
  function latestModelNamed(name: string): { id: string; at: string } | undefined {
    const key = name.toLocaleLowerCase();
    let known = modelsByName.get(key);
    if (known === undefined) {
      known = database.latestUsageModelNamed(name) ?? null;
      modelsByName.set(key, known);
    }
    return known ?? undefined;
  }

  /**
   * Agent 显示用的头像：本机 Agent 设置里选了就用选的；否则按设的模型认厂商（没设看最近实际用的，
   * 再没有用已经拉到的运行时默认模型，不为此起 CLI），不是运行时自家的模型才换成厂商图标。按模型名认不出（seed-2.0-code、k3 这类）再查 models.dev 资料库的厂商。
   * 返回 undefined 时界面按 provider 显示运行时图标
   */
  function avatarForAgent(username: string, participantProvider?: string): AgentAvatar | undefined {
    const local = localAgents?.appearanceByName(username);
    if (local?.avatar) return local.avatar;
    // 成员列表在没设模型、没跑过时显示的也是运行时默认模型：两边一致
    const model = local?.model || latestModelNamed(username)?.id || local?.defaultModel;
    const provider = local?.provider ?? participantProvider;
    const catalogVendor =
      model && !modelVendor(model) ? modelCatalog?.lookup(model, provider)?.vendor : undefined;
    return resolveAgentAvatar({ model, provider, catalogVendor });
  }

  function avatarOf(participant: Participant): AgentAvatar | undefined {
    if (participant.type !== "agent") return undefined;
    return avatarForAgent(participant.username, participant.provider);
  }

  type InvocationAppearance = { agentAvatar?: AgentAvatar; agentProvider?: string };

  /** 调用目标 Agent 的展示头像与运行时：跨房间和折叠分组无需成员快照也能显示真实图标 */
  function invocationAppearance(
    invocation: Pick<Invocation, "agentId" | "agentName">,
    cache?: Map<string, InvocationAppearance>,
  ): InvocationAppearance {
    const cached = cache?.get(invocation.agentId);
    if (cached) return cached;
    const participant = database.getParticipant(invocation.agentId);
    const name = participant?.username ?? invocation.agentName;
    const local = localAgents?.appearanceByName(name);
    const agentProvider = local?.provider ?? participant?.provider;
    const agentAvatar =
      participant && participant.type !== "agent"
        ? undefined
        : avatarForAgent(name, participant?.provider);
    const appearance: InvocationAppearance = {
      ...(agentAvatar ? { agentAvatar } : {}),
      ...(agentProvider ? { agentProvider } : {}),
    };
    cache?.set(invocation.agentId, appearance);
    return appearance;
  }

  /** 头像变了：这个名字在各房间的成员信息都重新下发 */
  function broadcastAppearance(name: string): void {
    for (const participant of database.participantsNamed(name)) {
      if (participant.type !== "agent") continue;
      broadcast(participant.roomId, {
        type: "presence.changed",
        participant: withAccess(participant),
      });
    }
  }

  /** 成员信息附上访客期限（成员列表据此显示剩余时间）、在线 Agent 的代码版本和 Agent 的头像 */
  function withAccess(input: Participant): Participant {
    const avatar = avatarOf(input);
    // 传进来的可能已经带过头像（之前算的）：按现在的设置重新算，「自动」又认不出时去掉
    const plain = { ...input };
    delete plain.avatar;
    const participant = withVersion(avatar ? { ...plain, avatar } : plain);
    const resolved = guestSessionOf(participant);
    if (!resolved) return participant;
    return {
      ...participant,
      access: {
        kind: "guest",
        sessionId: resolved.session.id,
        expiresAt: resolved.expiresAt,
        ...(resolved.sponsor ? { sponsorName: resolved.sponsor.username } : {}),
        ...(resolved.inviter && !resolved.sponsor
          ? { inviterName: resolved.inviter.session.username }
          : {}),
        ...(resolved.session.remote ? { remote: true } : {}),
        ...(resolved.state === "expired" || resolved.state === "revoked" ? { ended: true } : {}),
        ...(resolved.state === "revoked" ? { revoked: true } : {}),
        ...(resolved.state === "paused" ? { paused: true } : {}),
        // 凭邀请进来的人本人的四项权限：房主的「改权限…」打开时是这些值；他自己的页面据此开关「代码」面板、
        // 收起执行过程、去掉「邀请成员」。allowInvite 是实际能不能发（凭别的访客的链接进来的总是 false）
        ...(resolved.session.kind === "human" && resolved.session.identityId
          ? {
              showFiles: resolved.showFiles,
              allowAgents: resolved.allowAgents,
              showTrace: resolved.showTrace,
              allowInvite: resolved.allowInvite,
            }
          : {}),
      },
    };
  }

  /** 到期或被移除的访客留在离线列表里（带「已到期」标记），房主可续期，访客下次也可能再加入 */
  function participantsOf(roomId: string): Participant[] {
    return database.listParticipants(roomId).map(withAccess);
  }

  /** 设置身份时的署名只能用房主在本房间里的名字。 */
  function findIdentityOwner(roomId: string, name: string) {
    const owner = database.findParticipant(roomId, name);
    return owner?.type === "human" && !guestSessionOf(owner) ? owner : undefined;
  }

  /**
   * 设或清掉一个 Agent 在这个房间的身份（擅长什么、负责什么，rd #13880）：写库、换掉在线连接里记着的那份、
   * 广播给房间（成员栏、@ 补全跟着变）。各 Agent 下一轮取成员列表时看到新的，它自己的 Bridge
   * 也按成员列表里自己那条重拼提示词里的「你的角色描述」。identity 为空时清掉，回到接入时报的
   */
  function setAgentIdentity(target: Participant, identity: string, by: string): Participant {
    if (target.type !== "agent")
      throw new HiveError("NOT_AN_AGENT", serverText("error.identity.agentOnly"));
    const next = database.setParticipantIdentity(target.id, identity, by);
    for (const connection of onlineByName.get(participantKey(next.roomId, next.username)) ?? []) {
      if (connection.participant?.id === next.id) connection.participant = next;
    }
    broadcast(next.roomId, { type: "presence.changed", participant: withAccess(next) });
    return next;
  }

  const endedMessages = {
    expired: { code: "SESSION_EXPIRED", ...wsText(serverText("error.guest.expired")) },
    revoked: { code: "SESSION_REVOKED", ...wsText(serverText("error.guest.revoked")) },
    // 暂停不是结束：Agent 收到后照常隔一会儿重连，恢复后就能连上
    paused: { code: "SESSION_PAUSED", ...wsText(serverText("error.guest.paused")) },
  } as const;

  /**
   * 连接上记着的访客身份按现在的情况刷新，返回这个连接还能不能用：
   * - 一个房间都进不了了：发到期 / 移除 / 暂停的错误并断开（网页回到入口页；暂停的 Agent 隔一会儿再试）；
   * - 有房间结束了、但还能进别的：每个结束的房间发一条 room.access-ended，网页从侧栏拿掉它；
   *   连接正待在结束的那个房间里的，再断开，网页换到 fallbackRoomId 重连。
   * forceEnded：这几行按结束算，不管库里怎样（删房间时行还没删就要先断开）；reason 指定一个房间都不剩时说的原因。
   * ended 收集这次结束的行，调用方据此刷新成员列表里的期限。
   */
  function refreshGuestConnection(
    connection: Connection,
    options: {
      forceEnded?: ReadonlySet<string>;
      reason?: "expired" | "revoked" | "paused";
      ended?: Set<string>;
    } = {},
  ): boolean {
    const principal = connection.principal;
    if (principal?.kind !== "guest") return true;
    const current = access.accessOf(principal.access.grants[0]!.session, clock());
    const forced = options.forceEnded;
    const next = guestPrincipal(
      forced
        ? {
            ...current,
            grants: current.grants.map((grant) =>
              forced.has(grant.session.id) ? { ...grant, state: "revoked" as const } : grant,
            ),
          }
        : current,
    );
    const joinedRoomId = connection.participant?.roomId;
    const lost = new Set([...principal.rooms.keys()].filter((roomId) => !next?.rooms.has(roomId)));
    if (joinedRoomId && !next?.rooms.has(joinedRoomId)) lost.add(joinedRoomId);
    for (const roomId of lost) {
      const grant = principal.rooms.get(roomId);
      if (grant) options.ended?.add(grant.session.id);
    }
    if (!next) {
      const reason = options.reason ?? endedState(current);
      send(connection.socket, { type: "error", ...endedMessages[reason] });
      connection.socket.close(4401, reason);
      disconnect(connection);
      return false;
    }
    connection.principal = next;
    const fallbackRoomId = homeGrant(next).session.roomId;
    for (const roomId of lost) {
      const latest = [...current.grants].reverse().find((grant) => grant.session.roomId === roomId);
      send(connection.socket, {
        type: "room.access-ended",
        roomId,
        reason:
          latest?.state === "expired" && !forced?.has(latest.session.id) ? "expired" : "revoked",
        fallbackRoomId,
      });
    }
    if (joinedRoomId && lost.has(joinedRoomId)) {
      connection.socket.close(4000, "room-ended");
      disconnect(connection);
      return false;
    }
    return true;
  }

  /** 断开访客会话（及其带入的 Agent）在这几行所在房间的连接，并刷新成员列表里的期限 */
  function endSessionConnections(
    sessionIds: string[],
    reason: "expired" | "revoked" | "paused",
  ): void {
    const ids = new Set(sessionIds);
    for (const connection of [...connections]) {
      if (connection.principal?.kind !== "guest") continue;
      if (![...connection.principal.rooms.values()].some((grant) => ids.has(grant.session.id)))
        continue;
      refreshGuestConnection(connection, { forceEnded: ids, reason });
    }
    // 访客（及其带入的 Agent）被移除或到期：自动设的主 Agent 是它的话顺延；暂停不算离开
    if (reason !== "paused") {
      reconcileLeads(
        sessionIds.flatMap((id) => {
          const session = access.getSession(id);
          return session ? [session.roomId] : [];
        }),
      );
      // 房主在成员列表里移除了接入的远端 Agent：它不再待在那个房间（配对保留，设置里可以另选房间）
      agentTunnels?.syncSessions();
    }
  }

  /** 访客或其 Agent 的期限变化后，推送最新的成员信息 */
  function refreshAccessPresence(sessionIds: string[]): void {
    for (const id of sessionIds) {
      const session = access.getSession(id);
      if (!session) continue;
      const participant = database.findParticipant(session.roomId, session.username);
      if (participant) {
        broadcast(session.roomId, {
          type: "presence.changed",
          participant: withAccess(participant),
        });
      }
    }
  }

  /**
   * 房主改了访客在这个房间的权限：他开着的页面（含别的 Hive 替他连着的后台连接）刷新连接上记着的身份，
   * 能不能看房主电脑上的路径跟着变（mac-book #1782）。房间摘要和在线 Agent 按新权限重发一份：
   * 打开「查看工作区文件」后「代码」面板要房间工作区才出来，关掉后已经给过的路径要拿掉
   */
  function resendWorkspaceView(session: AccessSession): void {
    const roomId = session.roomId;
    const room = database.getRoom(roomId);
    for (const connection of connections) {
      const principal = connection.principal;
      if (principal?.kind !== "guest" || principal.access.kind !== "human") continue;
      if (!principal.access.grants.some((grant) => grant.session.id === session.id)) continue;
      if (!refreshGuestConnection(connection)) continue;
      const hide = hidesWorkspace(connection.principal, roomId);
      if (room && !room.archivedAt) {
        const summary = withBranch(room);
        send(connection.socket, {
          type: "rooms.changed",
          room: hide ? roomWithoutWorkspace(summary) : summary,
        });
      }
      if (connection.participant?.roomId !== roomId) continue;
      // 只重发带工作目录的（在线的 Agent）：离线的重发一遍会让开着「成员上下线提醒」的页面再弹一次
      for (const participant of participantsOf(roomId)) {
        if (!participant.workspace) continue;
        send(connection.socket, {
          type: "presence.changed",
          participant: hide ? participantWithoutWorkspace(participant) : participant,
        });
      }
    }
  }

  /**
   * 访客多了一个房间（兑换了别的房间的邀请、房主让他也进）：他开着的页面刷新身份，侧栏加上这个房间
   */
  function guestRoomAdded(session: AccessSession): void {
    const room = database.getRoom(session.roomId);
    for (const connection of connections) {
      const principal = connection.principal;
      if (principal?.kind !== "guest" || !session.identityId) continue;
      if (principal.access.identity?.id !== session.identityId) continue;
      if (!refreshGuestConnection(connection)) continue;
      if (room && connection.participant?.type === "human") {
        const summary = withBranch(room);
        send(connection.socket, {
          type: "rooms.changed",
          room: hidesWorkspace(connection.principal, room.id)
            ? roomWithoutWorkspace(summary)
            : summary,
        });
      }
    }
  }

  /** 连接上的访客会话、房主设备会话是否仍有效；失效时断开并返回 false */
  function ensureActive(connection: Connection, ended?: Set<string>): boolean {
    const principal = connection.principal;
    if (principal?.kind === "admin" && principal.deviceId) {
      // 设备会话超期、闲置太久或已退出：和 HTTP 一样不再放行
      if (ownerDevices.get(principal.deviceId)) return true;
      send(connection.socket, {
        type: "error",
        code: "SESSION_REVOKED",
        ...wsText(serverText("error.device.sessionInvalid")),
      });
      connection.socket.close(4401, "revoked");
      disconnect(connection);
      return false;
    }
    return refreshGuestConnection(connection, ended ? { ended } : {});
  }

  function sweepExpiredAccess(): void {
    const ended = new Set<string>();
    for (const connection of [...connections]) {
      if (connection.principal) ensureActive(connection, ended);
    }
    if (ended.size) refreshAccessPresence([...ended]);
  }

  /** 兑换邀请时：同名的有效成员不能被顶替；曾经的访客到期或被移除后，可以用同名重新加入 */
  function isNameTaken(roomId: string, username: string): boolean {
    // 同一链接多人共用：已兑换但还没连上的访客也占着名字
    const pending = access.latestSessionFor(roomId, username);
    if (pending && access.resolve(pending, clock()).state === "active") return true;
    const existing = database.findParticipant(roomId, username);
    if (!existing) return false;
    const resolved = guestSessionOf(existing);
    return !(existing.type === "human" && resolved && resolved.state !== "active");
  }

  /** 一个房间里那一行的样子（房主续期、移出后拿到的，访客带入的 Agent 的） */
  function sessionView(resolved: ResolvedSession) {
    return {
      role: "guest" as const,
      kind: resolved.session.kind,
      sessionId: resolved.session.id,
      roomId: resolved.session.roomId,
      username: resolved.session.username,
      expiresAt: resolved.expiresAt,
      allowAgents: resolved.allowAgents,
      showTrace: resolved.showTrace,
      showFiles: resolved.showFiles,
      allowInvite: resolved.allowInvite,
    };
  }

  /** 访客自己看到的身份：current 那个房间的几项（老客户端只认这些），加上现在能进的所有房间 */
  function guestView(principal: GuestPrincipal, current = homeGrant(principal)) {
    return {
      ...sessionView(current),
      rooms: [...principal.rooms.values()].map((grant) => ({
        roomId: grant.session.roomId,
        sessionId: grant.session.id,
        expiresAt: grant.expiresAt,
        allowAgents: grant.allowAgents,
        showTrace: grant.showTrace,
        showFiles: grant.showFiles,
        allowInvite: grant.allowInvite,
      })),
    };
  }

  function guestAgentCommand(
    request: Parameters<typeof requestPublicUrl>[0],
    session: AccessSession,
    token: string,
  ) {
    const prefix = options.agentCommandPrefix ?? "npx --yes superhive@latest";
    return `${prefix} join --server ${linkBase(request)} --room ${session.roomId} --name ${session.username} --token ${token}`;
  }

  function onlineAgent(roomId: string, username: string): Connection | undefined {
    return [...(onlineByName.get(participantKey(roomId, username)) ?? [])].find(
      (connection) => connection.participant?.type === "agent",
    );
  }

  // 推送给所有在线客户端：侧栏的跨房间"Agent 任务"计数需要实时更新，各房间视图按 roomId 自行过滤
  /** 收起已经过时的失败、被拦、结果未知，推送给所有能看到它们的页面 */
  function supersedeStale(roomId?: string): void {
    for (const invocation of database.supersedeStaleInvocations(roomId)) {
      broadcastAll({ type: "invocation.updated", invocation });
    }
  }

  /**
   * 执行过程只放内存：调用还在执行时按步合并，结束（或被停止、转为等人回答）就丢掉。
   * 发给房间里房主的页面（本机或已登录的房主设备），以及邀请时允许看执行过程、仍在有效期内的访客；
   * Agent、IM 都收不到。
   */
  const traces = new Map<
    string,
    { roomId: string; sessionId: string | undefined; steps: Map<string, TraceStep> }
  >();
  const TRACE_LIVE_STATUSES: readonly Invocation["status"][] = ["running", "cancelling"];

  function visibleInvocation(
    invocation: Invocation,
    recalled?: boolean,
    appearanceCache?: Map<string, InvocationAppearance>,
  ): Invocation {
    const appearance = invocationAppearance(invocation, appearanceCache);
    let enriched = invocation;
    if (
      invocation.agentAvatar !== appearance.agentAvatar ||
      invocation.agentProvider !== appearance.agentProvider
    ) {
      enriched = { ...invocation };
      if (appearance.agentAvatar) enriched.agentAvatar = appearance.agentAvatar;
      else delete enriched.agentAvatar;
      if (appearance.agentProvider) enriched.agentProvider = appearance.agentProvider;
      else delete enriched.agentProvider;
    }
    if (!(recalled ?? Boolean(database.getMessage(invocation.messageId)?.deletedAt)))
      return enriched;
    return {
      ...enriched,
      messageRecalled: true,
      detail: undefined,
      detailText: undefined,
      progress: undefined,
      progressText: undefined,
      runtime: undefined,
      usage: undefined,
      resolution: invocation.resolution
        ? { ...invocation.resolution, note: undefined, noteText: undefined }
        : undefined,
    };
  }

  /** 一批调用：撤回标记一次查完、同一 Agent 头像按 ID 缓存（快照里有 200 条，避免重连风暴占满主线程） */
  function visibleInvocations(invocations: Invocation[]): Invocation[] {
    const recalled = database.recalledMessageIds(invocations.map((item) => item.messageId));
    const appearanceCache = new Map<string, InvocationAppearance>();
    return invocations.map((item) =>
      visibleInvocation(item, recalled.has(item.messageId), appearanceCache),
    );
  }

  /**
   * 这台电脑上的房主页面：用总令牌（不是登录设备、不是访客）、从本机连进来并带有效本机凭证（或开启 --trust-loopback）的人。
   * 慢操作带着仓库路径和调用来源，只给他们看。
   */
  function isLocalOwner(connection: Connection): boolean {
    return (
      connection.localOwner &&
      connection.participant?.type === "human" &&
      connection.principal?.kind === "admin" &&
      connection.principal.deviceId === undefined
    );
  }

  /**
   * 附近的 SuperHive 的名单、收到的邀请和申请、发出去的申请只推给房主连接：本机页面和已登录的房主设备（不推给访客）
   */
  const stopNearbyPush =
    nearby?.subscribe((event) => {
      const payload: ServerEvent =
        event.type === "peers"
          ? { type: "nearby.peers", peers: event.peers }
          : event.type === "offers"
            ? { type: "nearby.offers", offers: event.offers }
            : event.type === "knocks"
              ? { type: "nearby.knocks", knocks: event.knocks }
              : event.type === "outgoing"
                ? { type: "nearby.outgoing", knocks: event.knocks }
                : { type: "nearby.state", state: event.state };
      const deliver = sender(payload);
      for (const connection of connections) {
        if (connection.participant?.type === "human" && connection.principal?.kind === "admin")
          deliver(connection.socket);
      }
    }) ?? (() => undefined);

  const stopSlowOpsPush = slowOps.subscribe((operation) => {
    for (const connection of connections) {
      if (isLocalOwner(connection))
        send(connection.socket, { type: "slow-op.recorded", operation });
    }
  });
  app.addHook("onClose", async () => {
    stopSlowOpsPush();
    stopStallWatch();
  });

  /** 这个连接能不能看执行过程：房主可以；访客看邀请时的开关，期限、撤销按当前状态重新核对 */
  function canSeeTrace(connection: Connection, roomId: string): boolean {
    const participant = connection.participant;
    if (participant?.roomId !== roomId || participant.type !== "human") return false;
    const principal = connection.principal;
    if (principal?.kind === "admin") return true;
    if (principal?.kind !== "guest") return false;
    const grant = principal.rooms.get(roomId);
    if (!grant) return false;
    // 连接上记着的可能是一会儿前的：期限、移出按现在的再核一次
    const current = access.getSession(grant.session.id);
    const resolved = current ? access.resolve(current, clock()) : undefined;
    return resolved?.state === "active" && resolved.showTrace;
  }

  function sendToTraceViewers(roomId: string, event: ServerEvent): void {
    for (const connection of connections) {
      if (canSeeTrace(connection, roomId)) send(connection.socket, event);
    }
  }

  function recordTrace(agent: Participant, messageId: string, steps: TraceStep[]): void {
    const invocation = database.getInvocationFor(messageId, agent.id);
    if (
      !invocation ||
      !TRACE_LIVE_STATUSES.includes(invocation.status) ||
      database.messageDeleted(messageId)
    )
      return;
    let trace = traces.get(invocation.id);
    if (!trace) {
      trace = { roomId: invocation.roomId, sessionId: invocation.sessionId, steps: new Map() };
      traces.set(invocation.id, trace);
    }
    for (const step of steps) {
      trace.steps.delete(step.id);
      trace.steps.set(step.id, { ...trace.steps.get(step.id), ...step });
      // 超过上限丢掉最早的几步：只是实时状态，不需要完整
      while (trace.steps.size > LIMITS.maxTraceSteps) {
        trace.steps.delete(trace.steps.keys().next().value!);
      }
    }
    sendToTraceViewers(invocation.roomId, {
      type: "invocation.trace",
      roomId: invocation.roomId,
      invocationId: invocation.id,
      steps,
    });
  }

  function endTrace(invocation: Invocation): void {
    if (
      (!database.getMessage(invocation.messageId)?.deletedAt &&
        TRACE_LIVE_STATUSES.includes(invocation.status)) ||
      !traces.delete(invocation.id)
    )
      return;
    sendToTraceViewers(invocation.roomId, {
      type: "invocation.trace",
      roomId: invocation.roomId,
      invocationId: invocation.id,
      steps: [],
      ended: true,
    });
  }

  /** Agent 在各房间各会话当前的 Provider 会话（成员 ID → 房间会话归属 → Provider 会话）：本机房主可以在终端里接着它 */
  const agentSessions = new Map<string, Map<string, { sessionId: string; cwd: string }>>();

  /**
   * Agent 在各房间最近一轮结束时的上下文和缓存（按成员 ID），从用量上报算出，成员列表显示。
   * 没记过的第一次从用量账本里补（Server 重启后不至于全空），null 表示当前话题里确实没有
   */
  const agentContexts = new Map<string, AgentContextStatus | null>();
  function contextOf(participant: Participant): AgentContextStatus | undefined {
    if (participant.type !== "agent") return undefined;
    let known = agentContexts.get(participant.id);
    if (known === undefined) {
      const usage = database.latestContextUsage(participant.id, participant.roomId);
      known = (usage && contextFromUsage(usage)) ?? null;
      agentContexts.set(participant.id, known);
    }
    return known ?? undefined;
  }

  /** 开新话题或清空房间后，Agent 下一轮从新会话开始：旧会话不再能在终端里接着 */
  function forgetAgentSessions(roomId: string, sessionScope?: string): void {
    for (const [participantId, byScope] of [...agentSessions.entries()]) {
      if (database.getParticipant(participantId)?.roomId !== roomId) continue;
      if (sessionScope) {
        byScope.delete(sessionScope);
        if (byScope.size === 0) agentSessions.delete(participantId);
      } else {
        agentSessions.delete(participantId);
      }
    }
    // 旧会话的上下文和缓存也不再适用：记成「没有」而不是删掉，免得又从账本里把旧会话的补回来
    // （清空房间时话题分隔还没写进去）
    for (const participant of database.listParticipants(roomId)) {
      if (participant.type !== "agent") continue;
      const had =
        !sessionScope || sessionScope === "main" ? agentContexts.get(participant.id) : null;
      if (!sessionScope || sessionScope === "main") agentContexts.set(participant.id, null);
      // 话题都换了，会话本来就要丢：不用再按「已安排换新会话」显示
      let pendingChanged = false;
      if (sessionScope) {
        const entry = pendingNewSessions.get(participant.id);
        if (entry) {
          if (entry.sessions.delete(sessionScope)) pendingChanged = true;
          if (sessionScope === "main" && entry.all) {
            entry.all = false;
            pendingChanged = true;
          }
          if (!entry.all && entry.sessions.size === 0) pendingNewSessions.delete(participant.id);
        }
      } else {
        pendingChanged = pendingNewSessions.delete(participant.id);
      }
      if (had || pendingChanged)
        broadcast(roomId, { type: "presence.changed", participant: withAccess(participant) });
    }
  }

  /** 一个 Agent 换了新会话：旧会话不再能在终端里接着，成员里的上下文和缓存也不再适用 */
  function forgetAgentSession(participant: Participant, sessionScope?: string): void {
    if (sessionScope) {
      const byScope = agentSessions.get(participant.id);
      byScope?.delete(sessionScope);
      if (byScope?.size === 0) agentSessions.delete(participant.id);
      if (sessionScope === "main") agentContexts.set(participant.id, null);
      const entry = pendingNewSessions.get(participant.id);
      if (entry) {
        entry.sessions.delete(sessionScope);
        if (!entry.all && entry.sessions.size === 0) pendingNewSessions.delete(participant.id);
      }
    } else {
      agentSessions.delete(participant.id);
      agentContexts.set(participant.id, null);
      pendingNewSessions.delete(participant.id);
    }
    broadcast(participant.roomId, {
      type: "presence.changed",
      participant: withAccess(participant),
    });
  }

  /** 这一轮用量里的上下文和缓存：最后一次请求的上下文、阈值、缓存过期时间；没有最后一次请求就不算 */
  function contextFromUsage(usage: AgentUsage): AgentContextStatus | undefined {
    const at = usage.lastRequestAt ? Date.parse(usage.lastRequestAt) : NaN;
    if (usage.lastContextTokens === undefined || !Number.isFinite(at)) return undefined;
    return {
      contextTokens: usage.lastContextTokens,
      ...(usage.compactWindow ? { compactWindow: usage.compactWindow } : {}),
      ...(usage.contextWindow ? { contextWindow: usage.contextWindow } : {}),
      ...(usage.cacheTtlMs
        ? { cacheExpiresAt: new Date(at + usage.cacheTtlMs).toISOString() }
        : {}),
      at: new Date(at).toISOString(),
    };
  }

  /**
   * Agent 最近一轮实际用的模型（按成员 ID）：没记过的第一次从用量账本里查（查不到记 null，不反复查），
   * 之后跟着用量上报更新
   */
  const agentModels = new Map<string, AgentLastModel | null>();
  function lastModelOf(participant: Participant): AgentLastModel | undefined {
    if (participant.type !== "agent") return undefined;
    let known = agentModels.get(participant.id);
    if (known === undefined) {
      known = database.latestUsageModel(participant.id) ?? null;
      agentModels.set(participant.id, known);
    }
    return known ?? undefined;
  }

  /** 等人批的权限申请（见 requestApproval） */
  const approvals = new Map<string, PendingApproval>();
  const approvalByQuestion = new Map<string, string>();

  /** 数据库已关闭（Server 停下时最后一步）：之后排到下一拍的收尾不再执行，重启后由补发、清扫接上 */
  let databaseClosed = false;
  /** emitInvocation 的后续处理放到下一拍；Server 停下时结束本机 Agent 也会走到这里，关库后就跳过 */
  function afterEmit(task: () => void): void {
    setImmediate(() => {
      if (!databaseClosed) task();
    });
  }

  function emitInvocation(invocation: Invocation): Invocation {
    broadcastAll({ type: "invocation.updated", invocation });
    endTrace(invocation);
    // 这一轮结束了：它还在等的权限申请作废
    if (isTerminal(invocation)) {
      for (const pending of [...approvals.values()]) {
        if (pending.invocationId === invocation.id)
          settleApproval(pending.requestId, "expired", { closed: "ended" });
      }
    }
    // 这个 Agent 在房间里正常完成了一次任务：它更早留下的异常多半已经过时，自动收起
    if (invocation.status === "completed") afterEmit(() => supersedeStale(invocation.roomId));
    // 任务结果和需要人处理的状态推到房主的 IM（失败、被拦下这些往往没有对应的聊天消息）
    imHub.onInvocationUpdated(invocation);
    scheduleKeepAwake();
    // 所有状态变更都经过这里：委派的子任务一结束就安排回执，放到下一拍避免在派发循环中重入
    if (
      invocation.continuation === "pending" &&
      CONTINUATION_READY_STATUSES.includes(invocation.status)
    ) {
      afterEmit(() => deliverContinuation(invocation.id));
    }
    // 定时任务触发的调用结束了：没有正常回复时由服务端补一条说明
    if (CONTINUATION_READY_STATUSES.includes(invocation.status)) {
      const schedule = database.scheduleForInvocation(invocation.id);
      if (schedule) afterEmit(() => reportSchedule(schedule.id));
    }
    // 失败或结果未知：归类后记进故障单（同一次只记一次）
    if (invocation.status === "failed" || invocation.status === "timed_out") {
      afterEmit(() => {
        const occurrence = classifyInvocation(invocation, {
          provider: database.getParticipant(invocation.agentId)?.provider,
          codeVersion: runningCommit,
        });
        if (occurrence) recordIncident(occurrence);
      });
    }
    return invocation;
  }

  /** 记一次故障：出错只写日志，不能让归档本身影响正在处理的请求 */
  function recordIncident(occurrence: Parameters<IncidentDesk["record"]>[0]): void {
    try {
      incidentDesk.record(occurrence);
    } catch (error) {
      app.log.warn({ err: error }, "incident record failed");
    }
  }

  /** 我们自己代码抛的异常（不是给人看的 HiveError）记进故障单 */
  function recordServerError(error: unknown, route: string, roomId?: string): void {
    if (error instanceof HiveError) return;
    recordIncident(
      classifyServerError(error, {
        route,
        ...(roomId ? { roomId } : {}),
        codeVersion: runningCommit,
      }),
    );
  }

  /** 以设置里的「派活人」名义在房间里 @ 修的 Agent；返回派出的调用 */
  function dispatchIncident(input: {
    roomId: string;
    requester: string;
    agent: string;
    text: ServerText;
    clientMessageId: string;
  }): { invocationId: string; messageId: string } {
    const requester = database.findParticipant(input.roomId, input.requester);
    const agent = database.findParticipant(input.roomId, input.agent);
    if (requester?.type !== "human" || agent?.type !== "agent") {
      throw new HiveError("INCIDENT_MEMBER_MISSING", serverText("error.incident.memberMissing"));
    }
    const { message } = createAndDispatchMessage(requester, {
      content: zhText(input.text),
      text: input.text,
      clientMessageId: input.clientMessageId,
    });
    const invocation = database.getInvocationFor(message.id, agent.id);
    if (!invocation) {
      throw new HiveError("INCIDENT_MEMBER_MISSING", serverText("error.incident.memberMissing"));
    }
    return { invocationId: invocation.id, messageId: message.id };
  }

  /** 代修的 Agent 提醒人（修好后又出现、升级给人）：@ 的是人，不唤醒任何 Agent */
  function notifyIncident(input: {
    roomId: string;
    agent: string;
    text: ServerText;
    clientMessageId: string;
  }): void {
    const agent = database.findParticipant(input.roomId, input.agent);
    if (agent?.type !== "agent") return;
    createAndDispatchMessage(
      agent,
      {
        content: zhText(input.text),
        text: input.text,
        clientMessageId: input.clientMessageId,
        kind: "receipt",
      },
      { receipt: true },
    );
  }

  /** 需要房主处理的故障单和规则提议数，推给这台电脑上的房主页面 */
  function incidentAttention(): number {
    return incidentDesk.attention();
  }

  function pushIncidentAttention(): void {
    const attention = incidentAttention();
    for (const connection of connections) {
      if (isLocalOwner(connection)) {
        send(connection.socket, { type: "incidents.changed", attention });
      }
    }
  }

  // 调用者一律取自在线连接，不能从面板参数指定成员、组别或房间。
  function pluginActor(member: Participant, principal: Principal): PluginActor {
    const agent = member.type === "agent";
    const guest = principal.kind === "guest" ? principal.rooms.get(member.roomId) : undefined;
    const current = database.getParticipant(member.id);
    if (
      (principal.kind === "guest" && !guest) ||
      current?.roomId !== member.roomId ||
      current.hidden
    )
      throw new PluginDataError("PERMISSION_DENIED", "Room membership required");
    return {
      member: current,
      identity: guest ? "guest:" + guest.session.id : member.id,
      group: guest ? (agent ? "guestAgent" : "guest") : agent ? "agent" : "owner",
      readOnly:
        agent &&
        !guest &&
        localAgents?.list().find((a) => a.name === member.username)?.access === "read-only",
    };
  }

  /** 插件批准状态变了：通知所有人类成员的页面重新取能用的插件（Agent 不需要） */
  function pushPluginsChanged(): void {
    for (const connection of connections) {
      if (connection.participant?.type === "human")
        send(connection.socket, { type: "plugins.changed" });
    }
  }

  /** 正被委派方 hive_wait 的子任务 ID 及等待者数量 */
  const activeWaits = new Map<string, number>();

  const continuationOutcome: Partial<Record<Invocation["status"], ServerText>> = {
    completed: serverText("receipt.status.completed"),
    failed: serverText("receipt.status.failed"),
    cancelled: serverText("receipt.status.cancelled"),
    timed_out: serverText("receipt.status.timedOut"),
  };

  /** 引用的正文里的 @ 换成全角，避免回执把原文中提到的成员再唤醒一遍 */
  function quoteWithoutMentions(text: string, limit: number): string {
    const quoted = text.replace(/@/g, "＠");
    return quoted.length > limit ? `${quoted.slice(0, limit)}…（已截断，全文见原消息）` : quoted;
  }

  /**
   * 子任务结束后，代被委派方给委派方发一条回执，把结果交回去：
   * 委派方不必轮询，也不依赖被委派方记得回头 @ 它。回执沿委派消息挂链，预算照常计算。
   * 先原子地占用回执状态再发消息，保证与 hive_wait、重启补发之间只回执一次。
   */
  function deliverContinuation(childId: string): void {
    // 委派方正在 hive_wait 这个子任务：结果由等待直接交回，等待结束时再决定是否补发回执
    if (activeWaits.has(childId)) return;
    const child = database.getInvocation(childId);
    if (
      !child ||
      child.continuation !== "pending" ||
      !CONTINUATION_READY_STATUSES.includes(child.status)
    ) {
      return;
    }
    const delegation = database.getMessage(child.messageId);
    const requester = child.requesterId ? database.getParticipant(child.requesterId) : undefined;
    const delegate = database.getParticipant(child.agentId);
    if (
      !delegation ||
      delegation.deletedAt ||
      !requester ||
      requester.type !== "agent" ||
      !delegate
    ) {
      if (database.claimContinuation(child.id, "failed")) {
        emitInvocation(database.getInvocation(child.id)!);
      }
      return;
    }
    if (!database.claimContinuation(child.id, "delivered")) return;
    const reply = child.replyMessageId ? database.getMessage(child.replyMessageId) : undefined;
    const summary = (
      delegation.content
        .replace(/^\s*@[^\s]+\s*/, "")
        .trim()
        .split(/\r?\n/)[0] ?? ""
    ).replace(/^#+\s*/, "");
    const task = quoteWithoutMentions(summary, 140);
    const text =
      reply && !reply.deletedAt
        ? serverText("receipt.compact", {
            requester: requester.username,
            delegate: delegate.username,
            status: continuationOutcome[child.status] ?? child.status,
            task,
            seq: reply.seq,
            resultMessageId: reply.id,
            id: child.id,
          })
        : serverText("receipt.delegation", {
            requester: requester.username,
            delegate: delegate.username,
            status: continuationOutcome[child.status] ?? child.status,
            task,
            outcome: child.detail
              ? serverText("receipt.note", { note: quotedDetail(child, 500) })
              : "",
            id: child.id,
          });
    try {
      createAndDispatchMessage(
        delegate,
        {
          content: zhText(text),
          text,
          clientMessageId: child.gitHandoff
            ? `receipt-${child.id}-${child.attempts}`
            : `receipt-${child.id}`,
          parentMessageId: delegation.id,
          kind: "receipt",
        },
        { receipt: true },
      );
      emitInvocation(database.getInvocation(child.id)!);
    } catch (error) {
      // 派活消息已不在这类错误重试也无济于事；限流等暂时性错误放回待发，由扫描重试
      const permanent =
        error instanceof HiveError && ["PARENT_NOT_FOUND", "SELF_RESPONSE"].includes(error.code);
      database.releaseContinuation(child.id, permanent ? "failed" : "pending");
      emitInvocation(
        database.updateInvocation(child.id, {
          detail: permanent
            ? serverText("invocation.receiptUndeliverable", {
                name: requester.username,
                reason: errorReason(error),
              })
            : (child.detailText ?? child.detail ?? null),
        }),
      );
    }
  }

  function isTerminal(invocation: Invocation): boolean {
    return TERMINAL_INVOCATION_STATUSES.includes(invocation.status);
  }

  function deliverMention(
    message: ChatMessage,
    agent: Participant,
    retry = false,
    steer = false,
    first = false,
    model?: string,
    resume = false,
    effort?: string,
  ): void {
    const target = onlineAgent(message.roomId, agent.username);
    if (!target) return;
    const invocation = database.getInvocationFor(message.id, agent.id);
    if (message.sessionId && !target.features?.includes(AGENT_FEATURES.roomSessions)) {
      if (invocation && invocation.status === "queued")
        emitInvocation(
          database.updateInvocation(invocation.id, {
            status: "failed",
            finishedAt: new Date(clock()).toISOString(),
            detail: "请升级 Agent 的 Bridge 后重试子会话任务。",
          }),
        );
      return;
    }
    if (invocation?.gitHandoff && target.gitProject !== invocation.gitHandoff.project) {
      emitInvocation(
        database.updateInvocation(invocation.id, {
          status: "failed",
          finishedAt: new Date(clock()).toISOString(),
          detail: "接收端未授权此 Git 项目。请重新接入后重试。",
        }),
      );
      return;
    }
    const laneKey = invocation?.laneKey;
    const lead = invocation?.lead ?? legacyLeadDispatch(message, agent);
    send(target.socket, {
      type: "agent.mentioned",
      message,
      ...(invocation ? { attempt: invocation.attempts } : {}),
      ...(laneKey ? { laneKey } : {}),
      latestSeq: database.latestSeq(message.roomId),
      ...(retry ? { retry: true } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(steer ? { steer: true } : {}),
      ...(first ? { first: true } : {}),
      ...(resume ? { resume: true } : {}),
      ...(lead ? { lead: true } : {}),
    });
  }

  function sameTurnMap(
    a: Map<string, number> | undefined,
    b: Map<string, number> | undefined,
  ): boolean {
    if (a === b) return true;
    if (!a || !b || a.size !== b.size) return false;
    for (const [id, attempt] of a) if (b.get(id) !== attempt) return false;
    return true;
  }

  /**
   * 重试倒计时和重新排队也会上报 running。由 Bridge 指出当前批次，房间、状态、轮次和会话由服务端核对。
   * 传 sessionScope（"main" 或子会话 UUID）时只看该会话槽，支持同一 Agent 跨子会话并行执行；
   * 省略时兼容单会话旧 Bridge，一旦发现同一 Agent 在多个不同会话同时执行，返回 undefined 拒绝猜测归属。
   */
  function executingBatch(agent: Participant, sessionScope?: string): Invocation[] | undefined {
    const conn = onlineAgent(agent.roomId, agent.username);
    const executing = database
      .listExecutingInvocations(agent.id)
      .filter((item) => item.roomId === agent.roomId);
    if (sessionScope !== undefined) {
      const targetSessionId = sessionScope === "main" ? undefined : sessionScope;
      const scoped = executing.filter((item) => item.sessionId === targetSessionId);
      if (conn?.turnsBySession) {
        const slotTurn = conn.turnsBySession.get(sessionScope);
        if (!slotTurn) return [];
        return scoped.filter((item) => slotTurn.get(item.messageId) === item.attempts);
      }
      if (conn?.turn) {
        return scoped.filter((item) => conn.turn!.get(item.messageId) === item.attempts);
      }
      return scoped;
    }
    const turn = conn?.turn;
    const batch = executing.filter((item) => !turn || turn.get(item.messageId) === item.attempts);
    // 不能把两个会话当成同一批，更不能在归属不明时回退到主对话。
    if (batch.length > 0 && batch.some((item) => item.sessionId !== batch[0]!.sessionId))
      return undefined;
    return batch;
  }

  /** 这个 Agent 在这个房间（或指定会话）里正在执行的调用（引导、停下改做都要有它） */
  function runningInvocations(
    agent: Participant,
    except?: string,
    sessionScope?: string,
  ): Invocation[] {
    return (executingBatch(agent, sessionScope) ?? []).filter(
      (item) => item.status === "running" && item.id !== except,
    );
  }

  /**
   * 能不能用来引导当前任务：只有人发的普通消息（不含定时触发）、还在排队（没被拦下）、
   * 这个 Agent 在这个房间里正有任务在执行。其他 Agent 的消息、回执、定时触发一律照常排队。
   */
  function steerableInvocation(actor: Participant, invocationId: string) {
    const invocation = invocationInRoom(actor, invocationId);
    const message = database.getMessage(invocation.messageId);
    const agent = database.getParticipant(invocation.agentId);
    if (!message || message.deletedAt || !agent || agent.roomBlocked) {
      throw new HiveError("STEER_UNAVAILABLE", serverText("error.steer.messageGone"));
    }
    if (message.senderType !== "human" || message.kind === "schedule") {
      throw new HiveError("STEER_UNAVAILABLE", serverText("error.steer.humanOnly"));
    }
    if (invocation.status !== "queued") {
      throw new HiveError("STEER_UNAVAILABLE", serverText("error.steer.notQueued"));
    }
    const running = runningInvocations(agent, invocation.id, message.sessionId ?? "main").filter(
      (item) => item.sessionId === message.sessionId,
    );
    if (running.length === 0) {
      throw new HiveError(
        "STEER_UNAVAILABLE",
        serverText("error.steer.agentIdle", { agent: agent.username }),
      );
    }
    return { invocation, message, agent, running };
  }

  /** 引导当前任务：让 Agent 把这条并进正在执行的这一轮（插不进去时 Agent 会说明并留在队里） */
  function steerInvocation(actor: Participant, invocationId: string): void {
    const { invocation, message, agent } = steerableInvocation(actor, invocationId);
    emitInvocation(
      database.updateInvocation(invocation.id, {
        detail: serverText("invocation.steerRequested", { name: actor.username }),
      }),
    );
    deliverMention(message, agent, false, true);
  }

  /**
   * 停下当前，改做这条：先请求停止正在执行的任务（它会变成已停止或结果未知），
   * 确认停下后 Agent 从队里接着做这一条；不会两份同时在跑。
   */
  function preemptInvocation(actor: Participant, invocationId: string): void {
    const { invocation, message, agent, running } = steerableInvocation(actor, invocationId);
    // 先让 Agent 把这条排到队首、下一轮单独做，再停当前任务
    deliverMention(message, agent, false, false, true);
    // 停的是整轮：同一轮一起处理的几条一并停下
    if (running[0]) cancelInvocation(actor, running[0].id);
    emitInvocation(
      database.updateInvocation(invocation.id, {
        detail: serverText("invocation.preemptRequested", { name: actor.username }),
      }),
    );
  }

  /** 这个 Agent 打开了「人发的消息自动引导」 */
  function autoSteers(agent: Participant): boolean {
    return database.getSetting(autoSteerKey(agent.username)) === "1";
  }

  /**
   * 防循环预算（参考 yobiru）：只拦真正的失控，不拦正常推进（rd #6608）。
   * - 转交链不限深度、不限总条数：hive_invoke 派活 → 回执 → 再派活多少轮都照常派发；
   * - 来回检测：同一对 Agent 不经人、没有实际产出地互相 @ 太多条，暂停等人确认；
   * - 人类缺席时 Agent 普通 @ 的连续轮数（费用刹车）、每对 Agent 每天经普通 @ 的次数；
   * - 每个 Agent 每分钟条数在发消息时就拦（database.createMessage）。
   * 人发出的 @ 不受这些限制；人在 UI 中追加轮数后，被拦下的调用会被恢复。
   */
  function budgetBlock(
    sender: Participant,
    message: ChatMessage,
    agent: Participant,
  ): { reason: InvocationBlockReason; detail: ServerText } | undefined {
    if (sender.type !== "agent") return undefined;
    // 回执把已放行的委派结果交回发起方：拦下它，发起方就永远等不到结果；
    // 派活是上游调用在等结果的结构化委派（互相等待已由 DELEGATION_CYCLE 拒绝），两者都不受轮数预算约束
    if (message.kind === "receipt" || message.kind === "delegation") return undefined;
    const allowance = database.turnAllowance(message.roomId);
    // 这对 Agent 已经不经人来回了 limit 条，再往下的唤醒先停一停
    const pingPongLimit = LIMITS.maxAgentPingPongMessages + allowance;
    const run = database.pingPongRun(message, sender.id, agent.id, pingPongLimit + 1);
    if (run > pingPongLimit) {
      return {
        reason: "ping_pong",
        detail: serverText("invocation.blockedPingPong", {
          sender: sender.username,
          agent: agent.username,
          count: run - 1,
        }),
      };
    }
    const budget = database.agentTurnBudget(message.roomId);
    if (budget.used > budget.limit) {
      return {
        reason: "consecutive_limit",
        detail: serverText("invocation.blockedTurns", {
          used: budget.used - 1,
          limit: budget.limit,
        }),
      };
    }
    const extra = budget.limit - LIMITS.maxConsecutiveAgentTurns;
    const pairLimit = LIMITS.maxAgentPairTurnsPerDay + extra;
    if (database.pairTurnsToday(message.roomId, sender.id, agent.id) >= pairLimit) {
      return {
        reason: "pair_limit",
        detail: serverText("invocation.blockedPair", {
          sender: sender.username,
          agent: agent.username,
          limit: pairLimit,
        }),
      };
    }
    return undefined;
  }

  /**
   * Agent 经 MCP 发消息却没带 parentMessageId 时，若它正在执行调用，就用触发消息补上 parent。
   * hop / trace 预算只沿 parent 链累计，不能交给提示词规则自觉遵守——
   * 否则执行中省略 parent 就能从 hop 0 另起一条链，绕过防循环上限。
   * 合批时取传递深度最大的触发消息（同深度取最新），与 bridge 的 pickReplyParent 一致。
   */
  function inferExecutingParent(
    agent: Participant,
    batch?: Invocation[],
    sessionScope?: string,
  ): ChatMessage | undefined {
    return executingTriggers(agent, batch, sessionScope).parent;
  }

  /** 合批或引导后，回复挂靠的消息可能晚于本轮首次触发。 */
  function executingTriggers(
    agent: Participant,
    batch?: Invocation[],
    sessionScope?: string,
    purpose: "message" | "question" = "message",
  ) {
    const resolved = batch ?? executingBatch(agent, sessionScope);
    let best: ChatMessage | undefined;
    let firstSeq = Infinity;
    for (const invocation of resolved ?? []) {
      const trigger = database.getMessage(invocation.messageId);
      if (!trigger || trigger.roomId !== agent.roomId) continue;
      // 首条触发被撤回或停止后不再挂提问，但它之后排队的补充仍要核对，所以先记序号再跳过。
      firstSeq = Math.min(firstSeq, trigger.seq);
      // 提问与 Bridge 交付正文时的 liveMessages 对齐。其他工具仍沿完整调用链计算预算。
      if (purpose === "question" && (trigger.deletedAt || database.questionStopped(invocation)))
        continue;
      if (
        !best ||
        trigger.hopCount > best.hopCount ||
        (trigger.hopCount === best.hopCount && trigger.seq > best.seq)
      ) {
        best = trigger;
      }
    }
    return { parent: best, firstSeq };
  }

  /**
   * Agent 带 parentMessageId 的回复同时推进对应调用。
   * 返回 false 表示回复属于已被人停止的调用：消息照常展示，但不再据此唤醒其他 Agent。
   * parent 由服务端推断时（见 inferExecutingParent）只做防循环记账，不推进完成：
   * 执行中途的一条进度消息不代表这一轮结束，完成由 bridge 在轮末报告。
   */
  function completeFromReply(
    agent: Participant,
    reply: ChatMessage,
    options: { inferredParent?: boolean; fromTool?: boolean } = {},
  ): boolean {
    if (!reply.parentMessageId) return true;
    const invocation = database.getInvocationFor(reply.parentMessageId, agent.id);
    if (!invocation) return true;
    if (invocation.status === "cancelled") return false;
    if (options.inferredParent) return invocation.status !== "cancelling";
    if (isTerminal(invocation)) return true;
    // 提过问的调用等人回答才算结束；这一轮的回复只记下来，不把它推进到完成
    if (invocation.status === "waiting_human") {
      // Bridge 已经交付后，同一父消息下的补充照常发出，不再覆盖正式答复。
      if (!invocation.finishedAt) {
        emitInvocation(database.updateInvocation(invocation.id, { replyMessageId: reply.id }));
      }
      return true;
    }
    // 有 Bridge 在执行这一轮（报过执行中、在发心跳）：Agent 用工具中途发的消息只是进度，不结束这一轮；
    // 结束与最终回复以 Bridge 轮末上报为准。没有 Bridge 的 Agent（手动接入）仍以这条回复作为结束
    if (options.fromTool && invocation.status === "running" && invocation.runtime) {
      emitInvocation(
        database.updateInvocation(invocation.id, {
          progress: serverText("invocation.toolMessageSent", { seq: reply.seq }),
        }),
      );
      return true;
    }
    if (askOnFinish(agent, invocation, reply)) return true;
    const stopping = invocation.status === "cancelling";
    emitInvocation(
      database.updateInvocation(invocation.id, {
        status: stopping ? "cancelling" : "completed",
        replyMessageId: reply.id,
        ...(stopping ? {} : { finishedAt: new Date().toISOString() }),
        progress: null,
        detail: stopping
          ? serverText("invocation.replyWhileStopping")
          : invocation.status === "timed_out"
            ? serverText("invocation.lateResult")
            : null,
      }),
    );
    return !stopping;
  }

  /** 写入成功后再广播。调研答复和提问共用一次提交，两个客户端也会按相同顺序收到。 */
  function publishMessage(
    participant: Participant,
    result: CreateMessageResult,
    beforeQuestion?: Invocation,
  ) {
    const { message } = result;
    broadcast(participant.roomId, { type: "message.created", message });
    pushMentions(message);
    if (result.participant) {
      for (const connection of connections) {
        if (connection.participant?.id === result.participant.id)
          connection.participant = result.participant;
      }
      broadcast(participant.roomId, {
        type: "presence.changed",
        participant: withAccess(result.participant),
      });
    }
    // 同一事务中的两条都已可见。只在卡片发出后公布最新序号，避免跨窗口提前提示。
    if (!beforeQuestion) broadcastRoomActivity(participant.roomId);
    imHub.onMessageCreated(message, beforeQuestion);
  }

  function createAndDispatchMessage(
    participant: Participant,
    input: CreateMessageInput,
    options: {
      inferredParent?: boolean;
      delegateTo?: string;
      receipt?: boolean;
      /** 发送并引导：@ 到的 Agent 正在执行时用来引导当前任务 */
      steer?: boolean;
      /** Agent 经 hive_message_send 发出（不是 Bridge 代发的最终回复） */
      fromTool?: boolean;
      /** 把已经发过的附件随本条消息一起转发。 */
      forward?: AttachmentForward | undefined;
      /** 只有通过 Bridge 最终交付校验的正文才能带出暂存的提问。 */
      finalFor?: Invocation;
      /**
       * hive_room_post 替房主转到另一个房间的派活：@ 到发送者自己也要派发。
       * Agent 在每个房间是不同的成员、各有各的会话，在 A 房间让「自己」去 B 房间干活是正常用法
       */
      relay?: boolean;
    } = {},
  ) {
    const answered = answeredQuestion(participant, input);
    const final = options.finalFor;
    const pending =
      final?.status === "running" && (input.content.trim() || input.attachments?.length)
        ? pendingResearch(participant, final)
        : undefined;
    const pair = final && pending ? deliverResearch(participant, input, final, pending) : undefined;
    const result =
      pair?.reply ??
      (options.forward
        ? attachments.forward(participant.roomId, options.forward, (copies) =>
            database.createMessage(participant, { ...input, attachments: copies }),
          )
        : database.createMessage(participant, input));
    if (!result.created) return result;
    const message = result.message;
    // 匿名使用统计：这天有人在用（心跳的 active）。定时任务的触发消息、房间提示虽以人的名义发出，那时人并不在场
    if (
      participant.type === "human" &&
      message.kind !== "schedule" &&
      message.kind !== "notice" &&
      message.kind !== "mail" &&
      !message.via?.passive &&
      !message.via?.bot
    )
      telemetry?.humanMessage();
    publishMessage(participant, result, pair?.waiting);
    if (pair) {
      // 提问只通知人。正常答复里的提及仍走下方的派发和预算检查。
      publishMessage(participant, pair.card);
      emitInvocation(pair.waiting);
    }
    if (message.kind === "topic") {
      supersedeStale(message.roomId);
      forgetAgentSessions(message.roomId, message.sessionId ?? "main");
    }
    // 房间提示（自动设了主 Agent）只是告知：不推进调用，也不唤醒任何人
    if (message.kind === "notice") return result;
    // 新邮件提醒：服务端代房主发出、正文来自外部发件人，只给人看，不唤醒任何 Agent（主 Agent 也不接）
    if (message.kind === "mail") return result;
    // 飞书群里没 @ 机器人、只同步进房间的消息：只记下来给人看、给 Agent 当上下文，不唤醒任何人（主 Agent 也不接）
    if (message.via?.passive) return result;
    // 进度只是给人看的：不推进调用，也不唤醒任何 Agent；调用上记一笔最近进度
    if (message.kind === "progress") {
      const invocation = message.parentMessageId
        ? database.getInvocationFor(message.parentMessageId, participant.id)
        : undefined;
      if (invocation && !isTerminal(invocation)) {
        emitInvocation(
          database.updateInvocation(invocation.id, {
            progress: oneLineProgress(message.content),
          }),
        );
      }
      return result;
    }
    // 回执由服务端代发，不是被委派方的回复：既不推进子任务，也不因子任务已停止而吞掉对委派方的 @
    if (
      participant.type === "agent" &&
      !options.receipt &&
      !completeFromReply(participant, message, options)
    ) {
      return result;
    }
    // 人批了 Agent 执行中申请的权限：结果直接交回正在跑的那一轮，不另起一轮、不唤醒任何人
    if (participant.type === "human" && message.replyToMessageId) {
      const requestId = approvalByQuestion.get(message.replyToMessageId);
      const pending = requestId ? approvals.get(requestId) : undefined;
      if (pending?.ask && canApprove(participant, pending)) {
        // 执行中的提问：答案交回这一轮。认不出是哪一项的回复（选择题）照普通消息处理
        const answer = askAnswer(message, pending.ask);
        if (answer) {
          settleApproval(pending.requestId, "allowed", { by: participant.username, answer });
          return result;
        }
      }
      const allow = pending && !pending.ask ? approvalChoice(message) : undefined;
      if (pending && allow !== undefined && canApprove(participant, pending)) {
        settleApproval(pending.requestId, allow ? "allowed" : "denied", {
          by: participant.username,
        });
        return result;
      }
    }
    // 人回复了 Agent 的提问：结束等待中的调用，并用这条回答重新唤醒提问的 Agent（不必再 @ 它）
    const targets = [...message.mentions];
    // 访客（及其 Agent）发出的 @：房主的 Agent 可能有本机完全权限，未获授权时等房主批准
    const senderGuest = options.receipt ? undefined : guestSessionOf(participant);
    // 房间设了主 Agent 时，人发的、没有 @ 任何人的消息也有人接（未授权访客的不算，免得闲聊堆满待批准）
    const implicit =
      !answered && !(senderGuest && !senderGuest.allowAgents) ? implicitTarget(message) : undefined;
    if (implicit) targets.push(implicit.agent.username);
    if (
      answered &&
      !targets.some((name) => name.toLocaleLowerCase() === answered.agentName.toLocaleLowerCase())
    ) {
      targets.push(answered.agentName);
    }
    // Agent 在执行中发出的 @ 记下上游调用，任务概览才能画出真实的委派关系
    const parentInvocation =
      participant.type === "agent" && message.parentMessageId
        ? database.getInvocationFor(message.parentMessageId, participant.id)
        : undefined;
    const requester = replyRequester(participant, message, parentInvocation, targets, options);
    if (requester) targets.push(requester.username);
    for (const mention of targets) {
      if (mention.toLocaleLowerCase() === "all") continue;
      const agent = database.findParticipant(participant.roomId, mention);
      if (!agent || agent.type !== "agent" || agent.roomBlocked) continue;
      if (agent.id === participant.id && !options.relay) continue;
      // 主 Agent 接手了：@ 到的离线 Agent 不再另外排队，免得它回来后把同一件事再做一遍
      if (implicit && agent.id !== implicit.agent.id && awayAgent(agent)) continue;
      // 访客自己带的 Agent 不用批准；房主的 Agent（本机的、房主接入的远端 Agent）要
      const targetGuest = guestSessionOf(agent);
      const needsApproval =
        senderGuest &&
        !senderGuest.allowAgents &&
        (!targetGuest || targetGuest.session.remote === true) &&
        !(answered && answered.agentId === agent.id);
      const blocked = needsApproval
        ? {
            reason: "guest_approval" as const,
            detail: serverText("invocation.blockedGuest", { name: participant.username }),
          }
        : budgetBlock(participant, message, agent);
      const { invocation: createdInvocation, created } = database.createInvocation({
        message,
        agent,
        lead: implicit?.agent.id === agent.id && implicit.lead,
        status: blocked ? "blocked" : "queued",
        ...(blocked ? { blockReason: blocked.reason, detail: blocked.detail } : {}),
        ...(parentInvocation ? { parentInvocationId: parentInvocation.id } : {}),
        ...(options.delegateTo === agent.id ? { continuation: "pending" as const } : {}),
      });
      if (!created) continue;
      let invocation = createdInvocation;
      // 提问后没结束这一轮、还在接着干（这一轮没报完，Agent 也在线）：回答直接插进这一轮，
      // 提问的那条改回执行中，不能当成做完了——否则它发不了进度、人后来的消息也插不进去，网页上像闲着
      const answeredInTurn =
        answered?.agentId === agent.id &&
        !answered.finishedAt &&
        !blocked &&
        Boolean(onlineAgent(agent.roomId, agent.username));
      if (answered && answered.agentId === agent.id) {
        // 回执只跟着回答这条走：委派来的子任务等回答处理完才回执，而且只回一次
        if (database.adoptContinuation(answered.id, invocation.id)) {
          invocation = database.getInvocation(invocation.id)!;
        }
        // 提问前发过的进度接着算：一问一答不能把名额重新刷满
        database.setProgressCount(invocation.id, database.progressCount(answered.id));
        // 定时任务那一轮提过问：后续结果在续上的新调用里，状态与补发说明都跟着它走
        const schedule = database.scheduleForInvocation(answered.id);
        if (schedule) {
          emitSchedule(database.updateSchedule(schedule.id, { invocationId: invocation.id }));
        }
        const answerText = { name: participant.username, seq: message.seq };
        emitInvocation(
          database.updateInvocation(
            answered.id,
            answeredInTurn
              ? // 和同一轮里收回提问一样回到执行中，结束仍以 Bridge 轮末上报为准
                {
                  status: "running",
                  progress: null,
                  detail: serverText("invocation.answeredInTurn", answerText),
                  questionMessageId: null,
                  questionSeq: null,
                }
              : {
                  status: "completed",
                  finishedAt: answered.finishedAt ?? new Date().toISOString(),
                  progress: null,
                  detail: serverText("invocation.answered", answerText),
                },
          ),
        );
      }
      emitInvocation(invocation);
      if (blocked) continue;
      // 人发的消息、Agent 正在执行：按人的要求（发送并引导）或 Agent 的自动引导设置用来引导当前任务；
      // 对还在跑的那一轮提问的回答一律引导进去，不看这两个设置（插不进去时 Bridge 会退回排队）
      const steer =
        answeredInTurn ||
        (participant.type === "human" &&
          message.kind !== "schedule" &&
          !answered &&
          (options.steer === true || autoSteers(agent)) &&
          runningInvocations(agent, invocation.id, message.sessionId ?? "main").some(
            (item) => item.sessionId === message.sessionId,
          ));
      if (steer && !answeredInTurn) {
        emitInvocation(
          database.updateInvocation(invocation.id, {
            detail: serverText(options.steer ? "invocation.steerSend" : "invocation.steerAuto"),
          }),
        );
      }
      deliverMention(message, agent, false, steer);
    }
    return result;
  }

  /**
   * Agent 回复另一个 Agent 用 @ 发来的请求、正文却没 @ 回对方时，把回复也送到请求方，
   * 否则请求方收不到结果、只能靠人提醒。照常走下面的派发循环，来回检测和轮数预算一样生效。
   * 不送的情况：已经 @ 了请求方；请求来自人（人看得到回复）；hive_invoke 的委派（有子任务回执）；
   * 进度、回执、委派消息；同一个请求已经送过一次回复。
   */
  function replyRequester(
    participant: Participant,
    message: ChatMessage,
    request: Invocation | undefined,
    targets: string[],
    options: { receipt?: boolean; delegateTo?: string; relay?: boolean },
  ): Participant | undefined {
    if (participant.type !== "agent" || !request || options.receipt || options.delegateTo) {
      return undefined;
    }
    if (message.kind || request.requesterType !== "agent" || request.continuation) return undefined;
    if (request.requesterId === participant.id) return undefined;
    // 只认对方亲手发的、@ 了自己的普通消息：子任务回执、定时触发等由服务端代发的不算请求
    const asked = database.getMessage(request.messageId);
    const self = participant.username.toLocaleLowerCase();
    if (
      !asked ||
      asked.kind ||
      asked.senderId !== request.requesterId ||
      !asked.mentions.some((mention) => mention.toLocaleLowerCase() === self)
    ) {
      return undefined;
    }
    const requester = database.getParticipant(request.requesterId);
    if (!requester || requester.type !== "agent" || requester.roomId !== message.roomId) {
      return undefined;
    }
    const name = requester.username.toLocaleLowerCase();
    if (targets.some((mention) => mention.toLocaleLowerCase() === name)) return undefined;
    if (database.hasReplyDelivery(requester.id, participant.id, request.messageId, message.id)) {
      return undefined;
    }
    return requester;
  }

  /** 房间设了主 Agent 且它还在房间里时返回它 */
  function leadAgentOf(roomId: string): Participant | undefined {
    const name = database.getRoom(roomId)?.leadAgent;
    const agent = name ? database.findParticipant(roomId, name) : undefined;
    return agent?.type === "agent" && !agent.roomBlocked ? agent : undefined;
  }

  /* ---------- 默认主 Agent ---------- */

  const autoLead = options.autoLead
    ? { delayMs: 1500, ...(options.autoLead === true ? {} : options.autoLead) }
    : undefined;
  /** 房间 → 等着挑主 Agent 的计时器；同一个窗口里陆续上线的 Agent 按上线顺序记下 */
  const leadTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const leadArrivals = new Map<string, string[]>();

  function isLocalAgentName(name: string): boolean {
    if (autoLead?.isLocal) return autoLead.isLocal(name);
    const key = name.toLocaleLowerCase();
    return localAgents?.list().some((agent) => agent.name.toLocaleLowerCase() === key) ?? false;
  }

  /**
   * 这个 Agent 已经不在房间了：成员没了或被隐藏、本机 Agent 被删了、访客会话被移除或到期。
   * 只是离线（重启、断线、关机）不算
   */
  function leftRoom(participant: Participant | undefined): boolean {
    if (!participant || participant.type !== "agent" || participant.hidden) return true;
    const guest = guestSessionOf(participant);
    if (guest) return guest.state === "revoked" || guest.state === "expired";
    // 刚删掉的本机 Agent 可能还没来得及断开，不看在线状态
    const key = participant.username.toLocaleLowerCase();
    return database
      .listRemovedLocalAgents()
      .some((agent) => agent.name.toLocaleLowerCase() === key);
  }

  /** 该接任主 Agent 的人：在线的本机 Agent 优先，其次按这次上线的先后，再按加入房间的先后 */
  function leadCandidate(
    roomId: string,
    arrivals: readonly string[] = [],
  ): Participant | undefined {
    const order = (participant: Participant) => {
      const index = arrivals.indexOf(participant.id);
      return index === -1 ? arrivals.length : index;
    };
    return database
      .listParticipants(roomId)
      .filter(
        (participant) =>
          participant.type === "agent" &&
          participant.status !== "offline" &&
          !leftRoom(participant),
      )
      .map((participant) => ({ participant, local: isLocalAgentName(participant.username) }))
      .sort(
        (a, b) =>
          Number(b.local) - Number(a.local) ||
          order(a.participant) - order(b.participant) ||
          a.participant.joinedAt.localeCompare(b.participant.joinedAt),
      )[0]?.participant;
  }

  /** 有 Agent 上线：没有主 Agent 的房间等一小会儿再挑，让同时进来的几个都到齐 */
  function scheduleAutoLead(roomId: string, participantId: string): void {
    if (!autoLead) return;
    const room = database.getRoom(roomId);
    if (!room || room.leadMode === "manual") return;
    // 已经有主 Agent 而且它还在房间（重连、重启的常见情况）：不用挑
    if (room.leadAgent && !leftRoom(database.findParticipant(roomId, room.leadAgent))) return;
    const arrivals = leadArrivals.get(roomId) ?? [];
    if (!arrivals.includes(participantId)) arrivals.push(participantId);
    leadArrivals.set(roomId, arrivals);
    if (leadTimers.has(roomId)) return;
    const timer = setTimeout(() => {
      leadTimers.delete(roomId);
      try {
        reconcileLead(roomId);
      } catch (error) {
        app.log.warn({ err: error, roomId }, "auto lead failed");
      }
    }, autoLead.delayMs);
    timer.unref?.();
    leadTimers.set(roomId, timer);
  }

  /**
   * 按规则补上主 Agent：房主手动设过或手动取消过的（manual）一概不动；
   * 没有主 Agent、或自动设的那个已经不在房间时，交给下一个在线的 Agent，并在房间里发一条不 @ 任何人的提示
   */
  function reconcileLead(roomId: string): void {
    if (!autoLead) return;
    const arrivals = leadArrivals.get(roomId) ?? [];
    leadArrivals.delete(roomId);
    const room = database.getRoom(roomId);
    if (!room || room.archivedAt || room.leadMode === "manual") return;
    const previous = room.leadAgent ? database.findParticipant(roomId, room.leadAgent) : undefined;
    if (room.leadAgent && !leftRoom(previous)) return;
    const next = leadCandidate(roomId, arrivals);
    if (!next) {
      // 自动设的走了、眼下又没有在线的：先空着，下一个上线的接任
      if (room.leadAgent) {
        const updated = database.updateRoom(roomId, { leadAgent: null, leadMode: "auto" });
        broadcastAll({ type: "rooms.changed", room: withBranch(updated) });
      }
      return;
    }
    const updated = database.updateRoom(roomId, { leadAgent: next.username, leadMode: "auto" });
    broadcastAll({ type: "rooms.changed", room: withBranch(updated) });
    const text = room.leadAgent
      ? serverText("notice.leadSucceeded", { previous: room.leadAgent, name: next.username })
      : serverText("notice.leadAuto", { name: next.username });
    createAndDispatchMessage(next, {
      content: zhText(text),
      text,
      clientMessageId: `lead-auto-${randomUUID()}`,
      kind: "notice",
    });
  }

  /**
   * 本机 Agent 改了名（库里已迁好、旧进程已结束）：缓存里的旧名字作废，各房间刷新成员和主 Agent，
   * 并发一条不 @ 任何人的提示，让人和其他 Agent 知道以后找它用新名字
   */
  function agentRenamed({ previous, name, participants, leadRooms }: LocalAgentRename): void {
    worktrees.agentRenamed();
    // 用量账本已经迁到新名字：两个名字下记的最近模型都作废，下次重新查
    modelsByName.delete(previous.toLocaleLowerCase());
    modelsByName.delete(name.toLocaleLowerCase());
    try {
      imHub.agentRenamed(previous, name);
    } catch (error) {
      app.log.warn({ err: error }, "im target rename failed");
    }
    for (const participant of participants) {
      broadcast(participant.roomId, {
        type: "presence.changed",
        participant: withAccess(participant),
      });
    }
    for (const roomId of leadRooms) {
      const room = database.getRoom(roomId);
      if (room) broadcastAll({ type: "rooms.changed", room: withBranch(room) });
    }
    const text = serverText("notice.agentRenamed", { previous, name });
    for (const participant of participants) {
      const room = database.getRoom(participant.roomId);
      // 移出过的房间、归档的房间不打扰
      if (!room || room.archivedAt || participant.hidden) continue;
      try {
        createAndDispatchMessage(participant, {
          content: zhText(text),
          text,
          clientMessageId: `agent-renamed-${randomUUID()}`,
          kind: "notice",
        });
      } catch (error) {
        app.log.warn({ err: error, roomId: room.id }, "rename notice failed");
      }
    }
  }

  /** 成员被删除或移出后：这些房间里自动设的主 Agent 要是走了就顺延 */
  function reconcileLeads(roomIds: Iterable<string>): void {
    for (const roomId of new Set(roomIds)) reconcileLead(roomId);
  }

  /** Agent 离线超过这么久才算「不在」；重启、断线重连这种几秒钟的离线照旧排队等它回来 */
  const AWAY_AFTER_MS = 2 * 60_000;

  /** 被 @ 的 Agent 已经离线一阵子了：消息交给主 Agent 接手，不再排队等它 */
  function awayAgent(agent: Participant): boolean {
    return (
      agent.type === "agent" &&
      agent.status === "offline" &&
      Date.now() - Date.parse(agent.lastSeenAt) > AWAY_AFTER_MS
    );
  }

  /**
   * 人发的普通消息、没有真正 @ 到人（Agent 的消息、回执、定时触发、话题分隔都不算）：
   * 一个 @ 都没有，或者 @ 的名字都不是房间成员、@ 的 Agent 都已离线一阵子——这些都交给主 Agent。
   * @ 到任何一个在场的成员（包括人、@all）就算有人接，主 Agent 不插手
   */
  function unaddressed(message: ChatMessage): boolean {
    if (message.senderType !== "human" || message.kind || message.via?.passive || message.via?.bot)
      return false;
    return message.mentions.every((name) => {
      if (name.toLocaleLowerCase() === "all") return false;
      const member = database.findParticipant(message.roomId, name);
      return !member || member.id === message.senderId || awayAgent(member);
    });
  }

  /** 回复的是哪个 Agent 的消息（它还在房间里时） */
  function repliedAgent(message: ChatMessage): Participant | undefined {
    const replied = message.replyToMessageId
      ? database.getMessage(message.replyToMessageId)
      : undefined;
    if (!replied || replied.deletedAt || replied.senderType !== "agent") return undefined;
    const agent = database.getParticipant(replied.senderId);
    return agent?.type === "agent" && !agent.roomBlocked && agent.roomId === message.roomId
      ? agent
      : undefined;
  }

  /**
   * 设了主 Agent 的房间里，没有 @ 任何人的消息交给谁：回复的是某个 Agent 的消息就交给它，
   * 否则交给主 Agent。没设主 Agent 时和以前一样没人接。
   */
  function implicitTarget(message: ChatMessage): { agent: Participant; lead: boolean } | undefined {
    if (!unaddressed(message)) return undefined;
    const lead = leadAgentOf(message.roomId);
    if (!lead) return undefined;
    const replied = repliedAgent(message);
    return replied ? { agent: replied, lead: false } : { agent: lead, lead: true };
  }

  /** 只有升级前的调用没有保存派发原因，按原有逻辑尽量还原。 */
  function legacyLeadDispatch(message: ChatMessage, agent: Participant): boolean {
    const target = implicitTarget(message);
    return target?.agent.id === agent.id && target.lead;
  }

  /** 重试沿用同一条调用和触发消息，同一轮又可能有多个问题，不能只认最新一条。 */
  function isCurrentQuestion(question: ChatMessage, invocation: Invocation): boolean {
    // 一次回答结束当时的等待。旧版收回后一个问题时可能把入口指回已答的前一个，不能只看入口。
    const laterSeq = database.laterQuestionSeq(question);
    if (laterSeq && database.hasInterveningAnswer(question, laterSeq)) return false;
    if (invocation.attempts === 1) return true;
    const attempt = database.questionAttempt(question.id);
    if (attempt !== undefined) return attempt === invocation.attempts;
    if (!invocation.startedAt) return false;
    if (question.createdAt !== invocation.startedAt)
      return question.createdAt > invocation.startedAt;
    // 旧版重试可能保留上轮的提问 ID。同毫秒时，只认仍在等回答或已因回答结束的最后一问。
    return (
      laterSeq === undefined &&
      invocation.questionMessageId === question.id &&
      (invocation.status === "waiting_human" ||
        invocation.detailText?.key === "invocation.answered")
    );
  }

  function waitingForQuestion(
    question: ChatMessage | undefined,
    intent: "lookup" | "answer" = "lookup",
  ): Invocation | undefined {
    if (
      !question ||
      question.kind !== "question" ||
      question.deletedAt ||
      question.approval ||
      !question.parentMessageId
    ) {
      return undefined;
    }
    if (question.withdrawn) {
      if (intent === "answer") throw withdrawnQuestionError(question);
      return undefined;
    }
    const invocation = database.getInvocationFor(question.parentMessageId, question.senderId);
    if (invocation?.status === "waiting_human" && isCurrentQuestion(question, invocation))
      return invocation;
    if (intent === "answer")
      throw new HiveError("QUESTION_CLOSED", serverText("error.question.closed"));
    return undefined;
  }

  /**
   * 网页点选回答：按提问里保存的题目校验所选，生成完整正文（带选项原文，历史被裁剪也看得懂），
   * 再作为对提问的回复走普通的回答续接。同一 clientMessageId 的重试直接返回已发出的答案；
   * 提问已被回答（另一个标签页、手打回复）后再点选会被拒绝，保证只续接一次。
   */
  function submitAnswer(
    human: Participant,
    input: Extract<ClientEvent, { type: "question.answer" }>,
  ): { message: ChatMessage; created: boolean } {
    const existing = database.findMessageByClientId(human.id, input.clientMessageId);
    if (existing) return { message: existing, created: false };
    const question = database.getMessage(input.questionMessageId);
    if (
      !question ||
      question.roomId !== human.roomId ||
      question.kind !== "question" ||
      question.deletedAt ||
      !question.question
    ) {
      throw new HiveError("QUESTION_NOT_FOUND", serverText("error.question.notFound"));
    }
    if (question.withdrawn) throw withdrawnQuestionError(question);
    const approval = approvalByQuestion.get(question.id);
    if (!waitingForQuestion(question) && !approval) {
      throw new HiveError("QUESTION_CLOSED", serverText("error.question.closed"));
    }
    if (approval) {
      if (!canApprove(human, approvals.get(approval)!)) {
        throw new HiveError("FORBIDDEN", serverText("error.approval.forbidden"));
      }
      if (input.other?.trim() && approvals.get(approval)?.ask?.kind !== "text") {
        throw new HiveError("INVALID_ANSWER", serverText("error.approval.invalidAnswer"));
      }
    }
    const spec = question.question;
    const selected = [...new Set(input.selected)];
    if (selected.length !== input.selected.length) {
      throw new HiveError("INVALID_ANSWER", serverText("error.answer.duplicateOption"));
    }
    const labels = new Map(spec.options.map((option) => [option.key, option.label]));
    const unknown = selected.find((key) => !labels.has(key));
    if (unknown)
      throw new HiveError(
        "INVALID_ANSWER",
        serverText("error.answer.unknownOption", { option: unknown }),
      );
    const other = input.other?.trim() || undefined;
    const picks = selected.length + (other ? 1 : 0);
    if (picks === 0) throw new HiveError("INVALID_ANSWER", serverText("error.answer.empty"));
    if (!spec.multiple && picks > 1) {
      throw new HiveError("INVALID_ANSWER", serverText("error.answer.singleChoice"));
    }
    const ordered = spec.options.filter((option) => selected.includes(option.key));
    const parts = [
      ...(ordered.length
        ? [`选择 ${ordered.map((option) => `${option.key}：${option.label}`).join("；")}`]
        : []),
      ...(other ? [`其它：${other}`] : []),
    ];
    return createAndDispatchMessage(human, {
      content: parts.join("；"),
      clientMessageId: input.clientMessageId,
      replyToMessageId: question.id,
      answer: {
        questionMessageId: question.id,
        questionSeq: question.seq,
        selected: ordered.map((option) => option.key),
        ...(other ? { other } : {}),
      },
    });
  }

  /**
   * 引导并入本轮后，Bridge 可能把答复挂到更新的消息。只有明确上报的同批次、
   * 同会话、同一道且各自轮次吻合的调用才可共用登记。旧接入仅认原调用。
   */
  function pendingResearch(agent: Participant, invocation: Invocation) {
    const own = database.deferredQuestion(invocation);
    if (own) return { source: invocation, draft: own };
    const turn = onlineAgent(agent.roomId, agent.username)?.turn;
    if (!turn || turn.size < 2 || turn.get(invocation.messageId) !== invocation.attempts) return;
    if (database.questionStopped(invocation)) return;
    const batch = executingBatch(agent, invocation.sessionId ?? "main");
    if (!batch?.some((item) => item.id === invocation.id)) return;
    for (const source of batch) {
      if (
        source.id === invocation.id ||
        source.status !== "running" ||
        source.laneKey !== invocation.laneKey
      )
        continue;
      const draft = database.deferredQuestion(source);
      if (!draft) continue;
      const original = database.getMessage(source.messageId);
      if (original && !original.deletedAt) return { source, draft };
    }
  }

  /**
   * hive_ask_human：执行中受阻时立即提问。调研待决策时只登记，正式交付后才发卡。
   * 这一轮照常结束、不占进程；人回复提问后由服务端以回答重新唤醒它，等待期间不算卡住。
   */
  function askHuman(agent: Participant, input: AskHumanInput, sessionScope?: string) {
    const labels = (input.options ?? []).map((label) => label.replace(/\s+/g, " ").trim());
    if (labels.length > 0) {
      if (labels.length < 2 || labels.length > LIMITS.maxQuestionOptions) {
        throw new HiveError(
          "INVALID_OPTIONS",
          serverText("error.question.optionCount", { max: LIMITS.maxQuestionOptions }),
        );
      }
      if (labels.some((label) => !label || label.length > LIMITS.maxQuestionOptionLength)) {
        throw new HiveError(
          "INVALID_OPTIONS",
          serverText("error.question.optionLength", { max: LIMITS.maxQuestionOptionLength }),
        );
      }
      if (new Set(labels.map((label) => label.toLocaleLowerCase())).size !== labels.length) {
        throw new HiveError("INVALID_OPTIONS", serverText("error.question.duplicateOptions"));
      }
    }
    const spec = labels.length
      ? {
          options: labels.map((label, index) => ({
            key: String.fromCharCode(65 + index),
            label,
          })),
          multiple: input.multiple === true,
        }
      : undefined;
    const { parent, firstSeq } = executingTriggers(agent, undefined, sessionScope, "question");
    const invocation = parent ? database.getInvocationFor(parent.id, agent.id) : undefined;
    if (!parent || !invocation || invocation.status === "cancelling") {
      throw new HiveError("NOT_EXECUTING", serverText("error.agent.askOutsideTask"));
    }
    const request = {
      clientMessageId: input.clientMessageId,
      question: input.question,
      ...(spec ? { spec } : {}),
    };
    const pending = pendingResearch(agent, invocation);
    if (input.afterReply) {
      if (
        invocation.status !== "running" ||
        database.findMessageByClientId(agent.id, input.clientMessageId)
      )
        throw new HiveError("QUESTION_CLOSED", serverText("error.question.closed"));
      const previous = pending?.draft;
      if (previous) {
        if (
          previous.question !== input.question ||
          JSON.stringify(previous.spec) !== JSON.stringify(spec)
        )
          throw new ToolInputError(
            `已登记调研提问（questionMessageId=${previous.id}）。需要更换时，请先用 hive_question_withdraw 收回原问题。`,
          );
        database.setDeferredQuestion(pending.source, previous, input.clientMessageId);
        return { invocation: pending.source, deferredId: previous.id };
      }
    }
    // 已发出的请求沿用下方的幂等和旧卡校验。新问题在写入、广播、推送前同步核对，
    // 版本只表示 Agent 核对过哪批消息，不授予权限，也不把排队任务并入当前轮。
    if (!database.findMessageByClientId(agent.id, input.clientMessageId)) {
      // 旧 Bridge 不上报 turn，手上几条 running 未必属于同一轮，按实际挂靠的触发消息划界。
      const afterSeq = onlineAgent(agent.roomId, agent.username)?.turn ? firstSeq : parent.seq;
      const queued = database.queuedHumanMessages(agent, afterSeq, parent.sessionId);
      const queueVersion = queued.length
        ? createHash("sha256")
            .update(JSON.stringify([invocation.id, invocation.attempts, queued]))
            .digest("hex")
        : undefined;
      if (input.reviewedQueueVersion !== queueVersion) {
        return { invocation, queued, queueVersion };
      }
    }
    if (input.afterReply) {
      const draft = { ...request, id: randomUUID() };
      database.setDeferredQuestion(invocation, draft);
      return { invocation, deferredId: draft.id };
    }
    const { message, created } = createAndDispatchMessage(
      agent,
      questionInput(invocation, request),
      { inferredParent: true },
    );
    // 同一请求重发只返回原卡，不改变当前入口，也不能把已经结束的旧卡重新挂上来。
    if (!created) {
      if (waitingForQuestion(message)?.id !== invocation.id) {
        throw new HiveError("QUESTION_CLOSED", serverText("error.question.closed"));
      }
      return { invocation, message };
    }
    // 先确认即时提问已发出，再取消本轮待发卡，避免限流或无效请求误删登记。
    if (pending) database.retireDeferredQuestion(pending.source, pending.draft.id);
    return {
      invocation: emitInvocation(waitForAnswer(invocation, message, input.question)),
      message,
    };
  }

  function questionInput(
    invocation: Invocation,
    { question, clientMessageId, spec }: Omit<DeferredQuestion, "id">,
  ): CreateMessageInput {
    const asker =
      invocation.requesterType === "human"
        ? `@${invocation.requesterName} `
        : (() => {
            // 委派链上的子任务：问链条源头的人（别的房间替房主转来的问房主），没有就不 @ 任何人，靠「等回答」收件箱提醒
            const { requester } = chainOwner([
              invocation,
              ...database.invocationAncestors(invocation.id),
            ]);
            return requester?.type === "human" ? `@${requester.username} ` : "";
          })();
    const questionText = serverText("question.ask", {
      asker,
      question: quoteWithoutMentions(question, LIMITS.maxMessageLength - 2_000),
      choices: spec
        ? serverText("question.choices", {
            mode: serverText(spec.multiple ? "question.multiple" : "question.single"),
            options: spec.options
              .map((option) => `${option.key}. ${quoteWithoutMentions(option.label, 100)}`)
              .join("\n"),
          })
        : "",
      hint: serverText(spec ? "question.hintOptions" : "question.hintReply", {
        agent: invocation.agentName,
      }),
    });
    return {
      // 选项也逐行写进正文，不渲染选项的客户端同样能手打回答。
      content: zhText(questionText),
      text: questionText,
      clientMessageId,
      parentMessageId: invocation.messageId,
      kind: "question",
      questionAttempt: invocation.attempts,
      ...(spec ? { question: spec } : {}),
    };
  }

  function waitForAnswer(
    invocation: Invocation,
    message: ChatMessage,
    question: string,
    /** 这一轮已经结束：立刻点选也应续到下一轮，不能把回答插回正在收尾的旧一轮 */
    ended?: { replyMessageId?: string },
  ) {
    return database.updateInvocation(invocation.id, {
      status: "waiting_human",
      progress: null,
      questionMessageId: message.id,
      questionSeq: message.seq,
      detail: serverText("invocation.waitingAnswer", {
        question: question.replace(/\s+/g, " ").slice(0, 440),
      }),
      ...(ended ? { ...ended, finishedAt: message.createdAt } : {}),
    });
  }

  function deliverResearch(
    agent: Participant,
    input: CreateMessageInput,
    final: Invocation,
    { source, draft }: { source: Invocation; draft: DeferredQuestion },
  ) {
    // 同一个人的补充跟随 Bridge 选定的新父消息。其他人插入引导时不能把问题
    // 和提醒转交给引导者，正文、卡片和等待状态仍一起挂到原发起人的调用。
    const invocation = source.requesterId === final.requesterId ? final : source;
    // 两条消息、附件绑定和等待状态一起提交。只剩一个发言名额时整体回滚，由 Bridge 重试。
    return database.connection().transaction(() => {
      const reply = database.createMessage(agent, {
        ...input,
        parentMessageId: invocation.messageId,
      });
      const card = database.createMessage(agent, {
        ...questionInput(invocation, draft),
        reservedQuestionId: draft.id,
        replyToMessageId: reply.message.id,
      });
      if (!reply.created || !card.created)
        throw new HiveError("QUESTION_CLOSED", serverText("error.question.closed"));
      if (source.id !== invocation.id) database.retireDeferredQuestion(source, draft.id);
      const waiting = waitForAnswer(invocation, card.message, draft.question, {
        replyMessageId: reply.message.id,
      });
      return { reply, card, waiting };
    })();
  }

  /**
   * 任务正常结束时兜底：旧 Bridge 的回复不走上面的成对交付，分析也可能只用进度或工具发过、最后静默。
   * 登记的提问这时还没发出，就直接发卡等人回答，不随任务结束丢掉。已撤回、停止、被人收起的不补。
   */
  function askOnFinish(
    agent: Participant,
    invocation: Invocation,
    reply?: ChatMessage,
  ): Invocation | undefined {
    const draft = database.deferredQuestion(invocation);
    const trigger = draft && database.getMessage(invocation.messageId);
    if (!trigger || trigger.deletedAt || invocation.resolution?.kind === "dismissed") return;
    const { card, waiting } = database.connection().transaction(() => {
      const card = database.createMessage(agent, {
        ...questionInput(invocation, draft),
        reservedQuestionId: draft.id,
        skipRateLimit: true,
        ...(reply ? { replyToMessageId: reply.id } : {}),
      });
      const waiting = waitForAnswer(
        invocation,
        card.message,
        draft.question,
        reply ? { replyMessageId: reply.id } : {},
      );
      return { card, waiting };
    })();
    // 这条答复不会再经过「已完成」，IM 按最终结果推它的时机就在这里：排在提问卡前面，同一条按消息去重
    if (reply) imHub.onMessageCreated(reply, waiting);
    publishMessage(agent, card);
    return emitInvocation(waiting);
  }

  /** 回答已收回的提问（点选、手打回复、IM 里作答）一律拒，说清是谁收回的、为什么 */
  function withdrawnQuestionError(question: ChatMessage): HiveError {
    return new HiveError(
      "QUESTION_WITHDRAWN",
      serverText("error.question.withdrawn", {
        agent: question.senderName,
        reason: question.withdrawn?.reason ?? "",
      }),
    );
  }

  /** 写入前检查手打、点选及 IM 的回复。迟到的回答也不能作为普通消息唤醒 Agent。 */
  function answeredQuestion(
    participant: Participant,
    input: CreateMessageInput,
  ): Invocation | undefined {
    if (participant.type !== "human" || !input.replyToMessageId) return;
    // 同一 clientMessageId 的重试：收回之前已经发出去的那条照旧返回
    if (database.findMessageByClientId(participant.id, input.clientMessageId)) return;
    const question = database.getMessage(input.replyToMessageId);
    if (!question || question.roomId !== participant.roomId || question.deletedAt)
      throw new HiveError("QUESTION_NOT_FOUND", serverText("error.question.notFound"));
    if (question.approval?.ask !== "text") return waitingForQuestion(question, "answer");

    // 执行中的填空题没有选项，整段回复就是答案。写入和广播前确认它仍能交回原请求，
    // 不让别处已答、已过期或已收回的回答落成普通发言。普通引用走 quotedMessageId。
    const requestId = approvalByQuestion.get(question.id);
    const pending = requestId ? approvals.get(requestId) : undefined;
    if (pending?.ask?.kind !== "text" || pending.questionId !== question.id)
      throw new HiveError("QUESTION_CLOSED", serverText("error.question.closed"));
    // 电脑刚从睡眠中恢复时，回复可能先于已到期的定时器被处理。
    if (pending.ask.expiresAt <= clock()) {
      settleApproval(pending.requestId, "expired");
      throw new HiveError("QUESTION_CLOSED", serverText("error.question.closed"));
    }
    if (!canApprove(participant, pending))
      throw new HiveError("FORBIDDEN", serverText("error.approval.forbidden"));
    if (!stripUnsafeCharacters(input.content).trim())
      throw new HiveError("INVALID_ANSWER", serverText("error.answer.empty"));
  }

  /**
   * hive_question_withdraw：提问的 Agent 收回自己提过、现在不用再回答的问题（人在别处已经交代，或它换了路子办完了），
   * 免得人再点一次又执行一遍。只能收回自己的、还在等回答的；本房间别的任务里也能收回，别的房间的够不着（Agent 在每个房间是不同的成员）。
   * 卡片改成「已收回：原因」，不发新消息、不唤醒任何 Agent，推到 IM 的卡片只就地去掉按钮。
   * 等着的那次调用落定为已完成（不能重试，免得把原来的事再做一遍）；委派来的子任务照常给委派方回执，
   * 和房主停止一样，否则委派方永远等不到结果。
   */
  function withdrawQuestion(
    agent: Participant,
    input: { questionMessageId: string; reason: string },
    sessionId?: string,
  ) {
    const question = database.getMessage(input.questionMessageId);
    if (!question) {
      for (const active of database.listExecutingInvocations(agent.id)) {
        if (active.sessionId !== sessionId) continue;
        const retired = database.retireDeferredQuestion(active, input.questionMessageId);
        if (retired)
          return { deferred: true as const, invocation: active, already: retired.already };
      }
    }
    if (
      !question ||
      question.roomId !== agent.roomId ||
      question.sessionId !== sessionId ||
      question.kind !== "question" ||
      question.deletedAt
    ) {
      throw new HiveError("QUESTION_NOT_FOUND", serverText("error.question.withdrawNotFound"));
    }
    if (question.senderId !== agent.id) {
      throw new HiveError("FORBIDDEN", serverText("error.question.withdrawOwnOnly"));
    }
    if (question.approval) {
      throw new HiveError("INVALID_QUESTION", serverText("error.question.withdrawApproval"));
    }
    // 重复收回（重试、换个说法再调一次）：保持第一次的原因
    if (question.withdrawn) return { question, already: true };
    const waiting = waitingForQuestion(question);
    if (!waiting || !question.parentMessageId) {
      throw new HiveError("QUESTION_CLOSED", serverText("error.question.withdrawClosed"));
    }
    // 原因显示在卡片和调用说明上：压成一行，@ 换成全角，不能借机唤醒谁
    const reason = input.reason
      .replace(/\s+/g, " ")
      .trim()
      .replace(/@/g, "＠")
      .slice(0, LIMITS.maxQuestionWithdrawReasonLength);
    if (!reason) throw new HiveError("INVALID_REASON", serverText("error.request.invalid"));
    const updated = database.withdrawQuestion(question.id, {
      reason,
      at: new Date().toISOString(),
    });
    if (!updated) return { question: database.getMessage(question.id) ?? question, already: true };
    broadcast(agent.roomId, { type: "message.updated", message: updated });
    imHub.onQuestionClosed(updated);
    // 同一次调用里还有别的提问在等（同一轮问了两个）：调用接着等它们，「等你回答」的入口指到还在等的最新一条
    const latest = database
      .questionsFor(question.parentMessageId, agent.id)
      .reverse()
      .find(
        (item) =>
          item.id !== question.id &&
          !item.withdrawn &&
          !item.approval &&
          isCurrentQuestion(item, waiting),
      );
    const detail = serverText("invocation.questionWithdrawn", { name: agent.username, reason });
    const invocation = latest
      ? waiting.questionMessageId === question.id
        ? emitInvocation(
            database.updateInvocation(waiting.id, {
              questionMessageId: latest.id,
              questionSeq: latest.seq,
            }),
          )
        : waiting
      : emitInvocation(
          database.updateInvocation(
            waiting.id,
            waiting.finishedAt
              ? { status: "completed", progress: null, detail }
              : // 提问的这一轮还没跑完（同一轮里改了主意）：回到执行中，这一轮结束时照常落定
                {
                  status: "running",
                  progress: null,
                  detail,
                  questionMessageId: null,
                  questionSeq: null,
                },
          ),
        );
    return { question: updated, invocation, already: false };
  }

  /**
   * Agent 执行中申请权限（Codex 的命令 / 改文件审批、MCP 确认、ACP 权限、Claude 的工具许可）：
   * 发一条带「允许 / 拒绝」的提问给任务源头的人，人点了或回复了，结果直接交回正在跑的这一轮。
   * 只在内存里：Server 重启或超过 LIMITS.approvalTimeoutMs 都按拒绝，Agent 那边同样会超时拒绝。
   */
  type PendingApproval = {
    requestId: string;
    roomId: string;
    agentId: string;
    agentName: string;
    /** 申请挂在哪一轮上：这一轮结束申请就作废。代发邮件不挂（Agent 交出草稿就可以结束这一轮） */
    invocationId?: string;
    questionId: string;
    timer: NodeJS.Timeout;
    /** 只有房主本人能批（代发房主的邮件），访客不行 */
    ownerOnly?: boolean;
    /** 由服务端自己执行的申请（代发邮件）：批了以后在这里做，不交回 Agent */
    onSettle?: (state: "allowed" | "denied" | "expired", by?: string) => void;
    /** 不是申请权限，是要人回答的问题：choice 选第几项（labels 是显示的选项），text 写一段文字 */
    ask?: { kind: "choice"; labels: string[] } | { kind: "text"; expiresAt: number };
  };

  function requestApproval(
    agent: Participant,
    event: Extract<ClientEvent, { type: "approval.request" }>,
  ): void {
    if (approvals.has(event.requestId)) return;
    const deny = (reason: string) => {
      const target = onlineAgent(agent.roomId, agent.username);
      if (target) {
        send(target.socket, {
          type: "approval.decision",
          requestId: event.requestId,
          allow: false,
          reason,
        });
      }
    };
    const invocation = database.getInvocationFor(event.messageId, agent.id);
    if (!invocation || !["running", "waiting_human"].includes(invocation.status)) {
      deny("这一轮已经不在执行，申请作废。");
      return;
    }
    const { requester: root } = chainOwner([
      invocation,
      ...database.invocationAncestors(invocation.id),
    ]);
    const timeoutMs = Math.min(
      LIMITS.approvalTimeoutMs,
      (event.choices || event.text) && event.timeoutMs ? event.timeoutMs : LIMITS.approvalTimeoutMs,
    );
    const timed = timeoutMs < LIMITS.approvalTimeoutMs;
    // 权限目标不能把 @ 改成全角，也不能让 Markdown 改写路径。用比内容更长的围栏，
    // 正文与网页卡片都显示原文，房间的提及解析也会跳过整段。
    const detail = event.detail ?? "";
    const literal =
      !event.choices && !event.text && /[@`*_[\]<>~\\]| {2}/.test(event.summary + detail);
    const fence = literal ? fenceFor([event.summary, detail]) : "";
    if (detail.length > 4000 || fence.length > 4000) {
      deny("申请内容过长，无法完整展示。");
      return;
    }
    // 模板和 IM 都直接拼接摘要与详情。换行放在最多 1000 字的摘要末尾，
    // 让详情完整使用结构化文案每个参数的 4000 字额度。
    const summary = literal ? event.summary : quoteWithoutMentions(event.summary, 1000);
    const common = {
      asker: root?.type === "human" ? `@${root.username} ` : "",
      agent: agent.username,
      tool: quoteWithoutMentions(event.tool, 64),
      summary: detail ? `${summary}\n` : summary,
      detail: literal ? detail : quoteWithoutMentions(detail, 4000),
      // 正常时限按十分之一秒显示，避免把发题消耗的几毫秒写成冗长小数。
      ...(timed
        ? { seconds: timeoutMs < 100 ? timeoutMs / 1000 : Math.round(timeoutMs / 100) / 10 }
        : { minutes: Math.round(timeoutMs / 60_000) }),
    };
    // 执行中要人回答的问题（Bee 扩展的选择框、输入框）：选项按显示长度截断，答案按序号交回，原文不用经过这里
    const ask: PendingApproval["ask"] = event.choices
      ? {
          kind: "choice",
          labels: event.choices.map((choice) => {
            const label = choice.replace(/\s+/g, " ").trim();
            return label.length > LIMITS.maxQuestionOptionLength
              ? `${label.slice(0, LIMITS.maxQuestionOptionLength - 1)}…`
              : label;
          }),
        }
      : event.text
        ? { kind: "text", expiresAt: clock() + timeoutMs }
        : undefined;
    const options =
      ask?.kind === "choice"
        ? ask.labels.map((label, index) => ({ key: String.fromCharCode(65 + index), label }))
        : ask
          ? undefined
          : [
              { key: "A", label: "允许" },
              { key: "B", label: "拒绝" },
            ];
    const approvalText = ask
      ? serverText(timed ? "approval.askTimed" : "approval.ask", {
          ...common,
          choices: options
            ? serverText("question.choices", {
                mode: serverText("question.single"),
                options: options
                  .map((option) => `${option.key}. ${quoteWithoutMentions(option.label, 100)}`)
                  .join("\n"),
              })
            : "",
          hint: serverText(options ? "approval.askHintChoice" : "approval.askHintText"),
        })
      : literal
        ? serverText("approval.requestLiteral", { ...common, fence })
        : serverText("approval.request", common);
    let question: ChatMessage;
    try {
      question = createAndDispatchMessage(
        agent,
        {
          content: zhText(approvalText),
          text: approvalText,
          clientMessageId: `approval-${event.requestId}`,
          parentMessageId: event.messageId,
          kind: "question",
          ...(options ? { question: { options, multiple: false } } : {}),
          approval: {
            requestId: event.requestId,
            tool: event.tool,
            ...(ask ? { ask: ask.kind } : {}),
          },
        },
        { inferredParent: true },
      ).message;
    } catch (error) {
      deny(`没能把申请发给人：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const timer = setTimeout(() => settleApproval(event.requestId, "expired"), timeoutMs);
    timer.unref?.();
    approvals.set(event.requestId, {
      requestId: event.requestId,
      roomId: agent.roomId,
      agentId: agent.id,
      agentName: agent.username,
      invocationId: invocation.id,
      questionId: question.id,
      timer,
      ...(ask ? { ask } : {}),
    });
    approvalByQuestion.set(question.id, event.requestId);
    if (!isTerminal(invocation)) {
      emitInvocation(
        database.updateInvocation(invocation.id, {
          progress: serverText(ask ? "invocation.askWaiting" : "invocation.approvalWaiting", {
            summary: event.summary.replace(/\s+/g, " ").slice(0, 160),
          }),
        }),
      );
    }
  }

  /** 代发邮件的申请等多久：人可能一时不在，比 Agent 执行中的权限申请宽得多 */
  const MAIL_APPROVAL_MS = options.mail?.approvalMs ?? 24 * 60 * 60_000;

  /** 邮件里写的 @ 不能变成房间里的提及：只换掉会被当成提及的，邮箱地址里的 @ 不动 */
  function mailQuote(text: string, limit: number): string {
    const quoted = text.replace(/(?<![A-Za-z0-9_.])@/g, "＠");
    return quoted.length > limit ? `${quoted.slice(0, limit)}…` : quoted;
  }

  /**
   * 看不见的字符：格式字符（零宽字符、方向控制符、Unicode 标签字符这类），以及控制字符（除了 Tab、换行）
   * 和行 / 段分隔符——房间消息入库时会把后两类删掉或换成换行（stripUnsafeCharacters），批准时看不出来，
   * 却会原样发出去，能拿来藏东西。emoji 组合要用的零宽连接符（U+200D）不算
   */
  const INVISIBLE_CHARACTERS =
    // eslint-disable-next-line no-control-regex
    /(?!\u200d)\p{Cf}|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/u;

  /** 围栏代码块用的反引号：比内容里最长的一串反引号还长，内容里怎么写都关不掉这个框 */
  function fenceFor(values: string[]): string {
    const longest = Math.max(
      0,
      ...values.flatMap((value) => value.match(/`+/g) ?? []).map((run) => run.length),
    );
    return "`".repeat(Math.max(3, longest + 1));
  }

  /** 回执挂在发起这次代发的消息下面；那条已经没了（房间清空过）就不挂，房间都没了就不发 */
  function mailReceipt(
    agentId: string,
    roomId: string,
    parentId: string,
    requestId: string,
    result: ServerText,
  ) {
    // Server 正在关：库已经关了，什么都不做（到期的计时器可能在这之后才触发）
    if (databaseClosed) return;
    try {
      const sender = database.getParticipant(agentId);
      if (!sender || !database.getRoom(roomId)) return;
      const parent = database.getMessage(parentId);
      createAndDispatchMessage(
        sender,
        {
          content: zhText(result),
          text: result,
          clientMessageId: `mail-result-${requestId}`,
          ...(parent && parent.roomId === roomId && !parent.deletedAt
            ? { parentMessageId: parentId }
            : {}),
          kind: "receipt",
        },
        { receipt: true },
      );
    } catch (error) {
      app.log.warn({ err: error }, "mail receipt failed");
    }
  }

  /**
   * hive_mail_send：Agent 交出草稿，服务端发一条「允许 / 拒绝」给邮箱的主人；
   * 人批了才由服务端发出，结果以回执写回房间。Agent 不用等，交出草稿就可以结束这一轮。
   */
  async function requestMailSend(
    agent: Participant,
    mailbox: StoredMailbox,
    draft: MailDraft,
    sessionScope?: string,
  ): Promise<{ questionMessageId: string; expiresAt: string }> {
    const { parent } = mailTask(agent, sessionScope);
    for (const [field, value] of [
      [serverText("mail.field.to"), [...draft.to, ...(draft.cc ?? [])].join(" ")],
      [serverText("mail.field.subject"), draft.subject],
      [serverText("mail.field.body"), draft.text],
    ] as const) {
      if (INVISIBLE_CHARACTERS.test(value)) {
        throw new HiveError(
          "MAIL_INVISIBLE",
          serverText("error.mail.invisibleCharacters", { field }),
        );
      }
    }
    // 回复哪封：先读出原邮件的主题写进申请里，id 不对当场报错；主题没有「Re:」就补上，批准时看到的就是发出去的
    const original = draft.replyTo ? await mailHub.read(mailbox, { id: draft.replyTo }) : undefined;
    if (original) draft = { ...draft, subject: replySubject(draft.subject) };
    const requestId = randomUUID();
    const to = draft.to.join(", ");
    const subject = draft.subject;
    const cc = draft.cc?.join(", ") ?? "";
    // 收件人、主题、正文全放进一个围栏代码块：不按 Markdown 渲染（链接定义、图片、隐藏的写法都原样显示），
    // 也不截断；代码块里的 @ 不算提及，所以不用换成全角，看到的和发出去的一字不差
    const originalSubject = original ? original.subject.replace(/\s+/g, " ") : "";
    const fence = fenceFor([to, cc, subject, draft.text, originalSubject]);
    const text = serverText("mail.sendApproval", {
      owner: `@${mailbox.ownerName} `,
      agent: agent.username,
      mailbox: mailbox.address,
      fence,
      to,
      cc: cc ? serverText("mail.sendApprovalCc", { cc }) : "",
      subject,
      reply: original ? serverText("mail.sendApprovalReply", { subject: originalSubject }) : "",
      body: draft.text,
      hours: Math.round(MAIL_APPROVAL_MS / 3_600_000),
    });
    const { message: question } = createAndDispatchMessage(
      agent,
      {
        content: zhText(text),
        text,
        clientMessageId: `mail-send-${requestId}`,
        parentMessageId: parent.id,
        kind: "question",
        question: {
          options: [
            { key: "A", label: "允许" },
            { key: "B", label: "拒绝" },
          ],
          multiple: false,
        },
        approval: { requestId, tool: "hive_mail_send" },
      },
      { inferredParent: true },
    );
    const receipt = (result: ServerText) =>
      mailReceipt(agent.id, agent.roomId, parent.id, requestId, result);
    const summary = { to: mailQuote(to, 500), subject: mailQuote(subject, 200) };
    const timer = setTimeout(() => settleApproval(requestId, "expired"), MAIL_APPROVAL_MS);
    timer.unref?.();
    approvals.set(requestId, {
      requestId,
      roomId: agent.roomId,
      agentId: agent.id,
      agentName: agent.username,
      questionId: question.id,
      timer,
      ownerOnly: true,
      onSettle: (state, by) => {
        if (state === "denied") {
          receipt(serverText("mail.sendDenied", { ...summary, by: by ?? "-" }));
          return;
        }
        if (state === "expired") {
          receipt(serverText("mail.sendExpired", summary));
          return;
        }
        // 批准时邮箱还在、还绑在这个房间才发
        const current = mailHub.inRoom(agent.roomId).find((item) => item.id === mailbox.id);
        if (!current) {
          receipt(
            serverText("mail.sendFailed", {
              ...summary,
              error: serverText("error.mail.noMailbox"),
            }),
          );
          return;
        }
        void mailHub.send(current, draft).then(
          () => receipt(serverText("mail.sent", summary)),
          (error: unknown) =>
            receipt(
              serverText("mail.sendFailed", {
                ...summary,
                error:
                  error instanceof HiveError
                    ? (error.text ?? error.message)
                    : error instanceof Error
                      ? error.message
                      : String(error),
              }),
            ),
        );
      },
    });
    approvalByQuestion.set(question.id, requestId);
    return {
      questionMessageId: question.id,
      expiresAt: new Date(clock() + MAIL_APPROVAL_MS).toISOString(),
    };
  }

  /** Agent 用 hive_mail_mark 改已读时的参数（ids、all、undo 三选一）；folder 只认收件箱 */
  type AgentMailMark = {
    mailbox?: string | undefined;
    folder?: MailFolder | undefined;
    ids?: string[] | undefined;
    all?: boolean | undefined;
    undo?: boolean | undefined;
    seen?: boolean | undefined;
  };

  /** 审批卡片、回执里怎么写「标为已读 / 改回未读」 */
  function markAction(seen: boolean): ServerText {
    return serverText(seen ? "mail.markAction.seen" : "mail.markAction.unseen");
  }

  /** 房主之外的人看不到的审计日志：Agent 直接改的、房主批准后改的、房主在网页上点的都记 */
  function mailAudit(
    action: string,
    mailbox: StoredMailbox,
    result: MailMarkResult,
    extra: Record<string, unknown> = {},
  ): void {
    app.log.info(
      {
        mailAudit: {
          action,
          mailbox: mailbox.address,
          seen: result.seen,
          total: result.total,
          done: result.done,
          ...(result.previous ? { previous: result.previous } : {}),
          ...(result.stoppedAt ? { stoppedAt: result.stoppedAt } : {}),
          ...extra,
        },
      },
      "mail audit",
    );
  }

  /**
   * hive_mail_mark：改房主邮箱里的已读。只能在房主本人发起的任务里用。
   * - 指定的不超过 MAIL_MARK_DIRECT_MAX 封：直接改，记审计日志，结果交回 Agent。
   * - 更多的、整个收件箱的未读、撤销上一次整批的（超过同样的封数时）：和代发邮件一样，
   *   在房间里发「允许 / 拒绝」给邮箱的主人，批了才由服务端改，结果以回执写回房间。
   *   整箱的按申请时数到的那些算（只到当时最大的那封），申请之后才到的新邮件不会被一起标掉。
   */
  /**
   * 同一个任务（按整条委派链最上面那条消息算）里 Agent 已经直接改掉的封数：拆成好几次、每次 50 封以内，
   * 或者委派给别的 Agent 分头改，累计超过 50 封后面的照样要房主批准。只在内存里，留最近的几百个任务
   */
  const mailDirectMarks = new Map<string, number>();
  function addDirectMarks(taskId: string, delta: number): void {
    const next = (mailDirectMarks.get(taskId) ?? 0) + delta;
    mailDirectMarks.delete(taskId);
    mailDirectMarks.set(taskId, Math.max(0, next));
    while (mailDirectMarks.size > 500) {
      mailDirectMarks.delete(mailDirectMarks.keys().next().value!);
    }
  }

  async function markMailForAgent(agent: Participant, input: AgentMailMark, sessionScope?: string) {
    const { parent, invocation } = mailTask(agent, sessionScope);
    // 每次 hive_invoke 都有一条新的触发消息：按整条委派链最上面那条算，委派出去分头改也是同一个任务
    const taskId = [invocation, ...database.invocationAncestors(invocation.id)].at(-1)!.messageId;
    // 已发送和收件箱的邮件 id 是两套：拿已发送里的 id 来改，改到的是收件箱里 id 相同的另一封
    if (input.folder === "sent") {
      throw new HiveError("MAIL_MARK_SENT", serverText("error.mail.markSentFolder"));
    }
    const mailbox = mailHub.pick(agent.roomId, input.mailbox);
    const picked = [input.ids !== undefined, input.all === true, input.undo === true].filter(
      Boolean,
    ).length;
    if (picked !== 1) throw new HiveError("MAIL_MARK_PICK", serverText("error.mail.markPick"));
    const direct = async (plan: Parameters<typeof mailHub.mark>[1], action: string) => {
      const result = await mailHub.mark(mailbox, { ...plan, agent: agent.username });
      mailAudit(action, mailbox, result, { agent: agent.username, approval: "direct" });
      mailFlagsChanged(result);
      return { status: "done" as const, ...result };
    };
    if (input.ids !== undefined) {
      const uids = [...new Set(input.ids.map((id) => Number(id)))];
      if (uids.length === 0 || uids.some((uid) => !Number.isInteger(uid) || uid <= 0)) {
        throw new HiveError("MAIL_MESSAGE_NOT_FOUND", serverText("error.mail.messageNotFound"));
      }
      if (uids.length > MAIL_MARK_MAX_IDS) {
        throw new HiveError(
          "MAIL_MARK_PICK",
          serverText("error.mail.markTooMany", { max: MAIL_MARK_MAX_IDS }),
        );
      }
      const seen = input.seen ?? true;
      // 同一个任务里直接改的累计算：先占上这次的封数（并发调用也绕不过），做完按实际改了的算
      if ((mailDirectMarks.get(taskId) ?? 0) + uids.length <= MAIL_MARK_DIRECT_MAX) {
        addDirectMarks(taskId, uids.length);
        try {
          const result = await direct({ seen, uids }, "markIds");
          addDirectMarks(taskId, result.done - uids.length);
          return result;
        } catch (error) {
          addDirectMarks(taskId, -uids.length);
          throw error;
        }
      }
      // 批准可能晚到一天：申请时记下 UIDVALIDITY，收件箱这期间重建过就不改（id 指的已经是别的信）
      const { validity } = await mailHub.unread(mailbox);
      return requestMailMark(agent, parent, mailbox, { kind: "ids", seen, uids, validity });
    }
    if (input.all) {
      if (input.seen === false) {
        throw new HiveError("MAIL_MARK_PICK", serverText("error.mail.markAllUnseen"));
      }
      const count = await mailHub.unread(mailbox);
      if (count.unread === 0) {
        return {
          status: "done" as const,
          mailbox: mailbox.address,
          validity: count.validity,
          seen: true,
          total: 0,
          done: 0,
          unread: 0,
        };
      }
      return requestMailMark(agent, parent, mailbox, {
        kind: "all",
        seen: true,
        count: count.unread,
        upTo: count.upTo,
        validity: count.validity,
      });
    }
    if (!mailHub.lastMark(mailbox)) {
      throw new HiveError("MAIL_NOTHING_TO_UNDO", serverText("error.mail.markNothingToUndo"));
    }
    // 收件箱重建过的，记下的邮件 id 已经对不上：申请前就说清楚，不要批了才失败
    const counted = await mailHub.unread(mailbox);
    const last = mailHub.lastMark(mailbox);
    if (!last || last.validity !== counted.validity) {
      throw new HiveError("MAIL_MESSAGE_MOVED", serverText("error.mail.markValidity"));
    }
    // 带上看到的那一次：数未读的这会儿又有人改了，栈顶换了就不撤
    if (last.done <= MAIL_MARK_DIRECT_MAX) return direct({ undo: true, at: last.at }, "undo");
    return requestMailMark(agent, parent, mailbox, {
      kind: "undo",
      seen: !last.seen,
      count: last.done,
      at: last.at,
    });
  }

  type MailMarkPlan =
    | { kind: "ids"; seen: boolean; uids: number[]; validity: string }
    | { kind: "all"; seen: true; count: number; upTo: number; validity: string }
    | { kind: "undo"; seen: boolean; count: number; at: string };

  /** 整批改已读的申请：问邮箱的主人，批了才改，结果写回房间；Agent 不用等，交出申请就可以结束这一轮 */
  function requestMailMark(
    agent: Participant,
    parent: ChatMessage,
    mailbox: StoredMailbox,
    plan: MailMarkPlan,
  ) {
    const requestId = randomUUID();
    const count = plan.kind === "ids" ? plan.uids.length : plan.count;
    const action = markAction(plan.seen);
    const hours = Math.round(MAIL_APPROVAL_MS / 3_600_000);
    const common = {
      owner: `@${mailbox.ownerName} `,
      agent: agent.username,
      mailbox: mailbox.address,
      count,
      hours,
    };
    const ids = plan.kind === "ids" ? compactUids(plan.uids) : "";
    const text =
      plan.kind === "all"
        ? serverText("mail.markAllApproval", common)
        : plan.kind === "undo"
          ? serverText("mail.markUndoApproval", { ...common, action })
          : serverText("mail.markIdsApproval", {
              ...common,
              action,
              ids: ids.length > 600 ? `${ids.slice(0, 600)}…` : ids,
            });
    const { message: question } = createAndDispatchMessage(
      agent,
      {
        content: zhText(text),
        text,
        clientMessageId: `mail-mark-${requestId}`,
        parentMessageId: parent.id,
        kind: "question",
        question: {
          options: [
            { key: "A", label: "允许" },
            { key: "B", label: "拒绝" },
          ],
          multiple: false,
        },
        approval: { requestId, tool: "hive_mail_mark" },
      },
      { inferredParent: true },
    );
    const receipt = (result: ServerText) =>
      mailReceipt(agent.id, agent.roomId, parent.id, requestId, result);
    const summary = { mailbox: mailbox.address, count, action };
    const failed = (error: unknown) =>
      receipt(
        serverText("mail.markFailed", {
          mailbox: mailbox.address,
          error:
            error instanceof HiveError
              ? (error.text ?? error.message)
              : error instanceof Error
                ? error.message
                : String(error),
        }),
      );
    const timer = setTimeout(() => settleApproval(requestId, "expired"), MAIL_APPROVAL_MS);
    timer.unref?.();
    approvals.set(requestId, {
      requestId,
      roomId: agent.roomId,
      agentId: agent.id,
      agentName: agent.username,
      questionId: question.id,
      timer,
      ownerOnly: true,
      onSettle: (state, by) => {
        if (state === "denied") {
          receipt(serverText("mail.markDenied", { ...summary, by: by ?? "-" }));
          return;
        }
        if (state === "expired") {
          receipt(serverText("mail.markExpired", summary));
          return;
        }
        // 批准时邮箱还在、还绑在这个房间才改
        const current = mailHub.inRoom(agent.roomId).find((item) => item.id === mailbox.id);
        if (!current) {
          failed(new HiveError("MAIL_NONE", serverText("error.mail.noMailbox")));
          return;
        }
        const work =
          plan.kind === "ids"
            ? mailHub.mark(current, {
                seen: plan.seen,
                uids: plan.uids,
                validity: plan.validity,
                agent: agent.username,
              })
            : plan.kind === "all"
              ? mailHub.mark(current, {
                  seen: true,
                  all: { upTo: plan.upTo },
                  validity: plan.validity,
                  agent: agent.username,
                })
              : // 撤销的必须还是申请时那一次：中间又改过、撤过，栈顶换了就不撤（卡片上写的封数对不上了）
                mailHub.mark(current, { undo: true, at: plan.at, agent: agent.username });
        void work.then(
          (result) => {
            mailAudit(
              plan.kind === "undo" ? "undo" : `mark${plan.kind === "all" ? "All" : "Ids"}`,
              current,
              result,
              {
                agent: agent.username,
                approval: by ?? "-",
              },
            );
            mailFlagsChanged(result);
            if (result.error) {
              receipt(
                serverText(plan.kind === "undo" ? "mail.undoPartial" : "mail.markPartial", {
                  mailbox: result.mailbox,
                  action: markAction(result.seen),
                  total: result.total,
                  done: result.done,
                  error: result.error,
                }),
              );
              return;
            }
            // 撤销完了没有可以再撤的；一封都没改时上一次记的还是更早那次，都不提「撤销这次」
            if (plan.kind === "undo") {
              receipt(
                serverText("mail.undone", {
                  mailbox: result.mailbox,
                  count: result.done,
                  action: markAction(result.seen),
                }),
              );
              return;
            }
            if (result.done === 0) {
              receipt(serverText("mail.markNoop", summary));
              return;
            }
            receipt(
              serverText("mail.marked", {
                mailbox: result.mailbox,
                count: result.done,
                action: markAction(result.seen),
                rest:
                  result.unread && result.seen
                    ? serverText("mail.markUnreadLeft", { count: result.unread })
                    : "",
              }),
            );
          },
          (error: unknown) => failed(error),
        );
      },
    });
    approvalByQuestion.set(question.id, requestId);
    return {
      status: "waiting_approval" as const,
      mailbox: mailbox.address,
      total: count,
      questionMessageId: question.id,
      expiresAt: new Date(clock() + MAIL_APPROVAL_MS).toISOString(),
    };
  }

  /**
   * 申请或执行中的提问有了结果。expired 时 closed 写明为什么不等了：过了时限（默认）、这一轮结束了、
   * Agent 不用再等（approval.cancel）——执行中的提问推到 IM 的卡片据此改成已过期 / 已结束 / 已收回
   */
  function settleApproval(
    requestId: string,
    state: "allowed" | "denied" | "expired",
    extra: {
      by?: string;
      answer?: { choice?: number; text?: string };
      closed?: "expired" | "ended" | "withdrawn";
    } = {},
  ): void {
    const { by, answer } = extra;
    const pending = approvals.get(requestId);
    if (!pending) return;
    approvals.delete(requestId);
    approvalByQuestion.delete(pending.questionId);
    clearTimeout(pending.timer);
    const target = pending.onSettle ? undefined : onlineAgent(pending.roomId, pending.agentName);
    pending.onSettle?.(state, by);
    if (target) {
      send(target.socket, {
        type: "approval.decision",
        requestId,
        allow: state === "allowed",
        ...(state === "denied"
          ? { reason: `${by ?? "人"} 拒绝了这个申请。` }
          : state === "expired"
            ? { reason: pending.ask ? "没人在时限内回答。" : "没人在时限内批准，按拒绝处理。" }
            : {}),
        ...(state === "allowed" ? answer : {}),
      });
    }
    broadcast(pending.roomId, {
      type: "approval.updated",
      roomId: pending.roomId,
      messageId: pending.questionId,
      state,
    });
    // 执行中的提问没人答就不用答了：推出去的提问卡片去掉按钮（答了的由回答那条消息改成已回答）
    if (pending.ask && state === "expired") {
      const question = database.getMessage(pending.questionId);
      if (question) imHub.onQuestionClosed(question, extra.closed ?? "expired");
    }
    const invocation = pending.invocationId
      ? database.getInvocation(pending.invocationId)
      : undefined;
    if (
      invocation &&
      !isTerminal(invocation) &&
      /^等你(?:批准|回答)/.test(invocation.progress ?? "")
    ) {
      emitInvocation(database.updateInvocation(invocation.id, { progress: null }));
    }
  }

  /** 回复里选的是允许还是拒绝；看不出来时返回 undefined（当普通消息处理） */
  function approvalChoice(message: ChatMessage): boolean | undefined {
    if (message.answer) {
      if (message.answer.selected.includes("A")) return true;
      if (message.answer.selected.includes("B")) return false;
      return undefined;
    }
    const text = message.content.trim().toLocaleLowerCase();
    // 拒绝看开头就够（宁可拒）；允许必须整条就是一个「允许」，「可以，但先别删」这种带条件的不当成批准
    if (/^(?:b|拒绝|不行|不允许|不可以|不同意|不|no|n|deny|reject)(?:$|[\s，。,.!！])/.test(text))
      return false;
    if (
      /^(?:a|允许|同意|批准|可以|行|好|yes|y|ok|okay|approve|approved|allow|allowed)[\s，。,.!！]*$/.test(
        text,
      )
    )
      return true;
    return undefined;
  }

  /**
   * 人对执行中提问的回答：选择题认点选的那一项，或回复的选项字母、选项原文；填空题整条回复就是答案。
   * 认不出的返回 undefined
   */
  function askAnswer(
    message: ChatMessage,
    ask: NonNullable<PendingApproval["ask"]>,
  ): { choice: number } | { text: string } | undefined {
    if (ask.kind === "text") {
      const text = (message.answer?.other ?? message.content).trim();
      return text ? { text } : undefined;
    }
    const key = message.answer
      ? message.answer.selected[0]
      : message.content.trim().replace(/[\s，。,.!！]+$/u, "");
    if (!key) return undefined;
    const byKey = /^[A-Za-z]$/.test(key) ? key.toUpperCase().charCodeAt(0) - 65 : -1;
    if (byKey >= 0 && byKey < ask.labels.length) return { choice: byKey };
    const byLabel = ask.labels.findIndex(
      (label) => label.toLocaleLowerCase() === key.toLocaleLowerCase(),
    );
    return byLabel >= 0 ? { choice: byLabel } : undefined;
  }

  /** 房主（非访客）都能批；访客只能批自己带入的 Agent 的申请 */
  function canApprove(human: Participant, pending: PendingApproval): boolean {
    const guest = guestSessionOf(human);
    if (!guest) return true;
    if (pending.ownerOnly) return false;
    if (guest.state !== "active") return false;
    const agent = database.getParticipant(pending.agentId);
    const agentGuest = agent ? guestSessionOf(agent) : undefined;
    return agentGuest?.sponsor?.id === guest.session.id;
  }

  /** Server 所在电脑的时区：Agent 没指定时区时，定时任务按它显示 */
  const serverTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  function validTimeZone(timeZone: string): boolean {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone });
      return true;
    } catch {
      return false;
    }
  }

  /** 例如「2026-11-04 00:07（Asia/Shanghai）」：绝对时间加时区，人一眼能看出是不是自己要的那天 */
  /** 计划时间：时间本身和语言无关，时区的括号随语言 */
  function scheduleTime(iso: string, timeZone: string): ServerText {
    return serverText("schedule.time", {
      time: formatScheduleTime(iso, timeZone).replace(/（.*$/, ""),
      timeZone,
    });
  }

  /** 引用到回执里的说明：中文原文照旧去掉 @，结构化文案里的字符串参数也一样 */
  function quoteParam(value: ServerTextParam, limit: number): ServerTextParam {
    if (typeof value === "number") return value;
    if (typeof value === "string") return quoteWithoutMentions(value, limit);
    return {
      key: value.key,
      ...(value.params
        ? {
            params: Object.fromEntries(
              Object.entries(value.params).map(([name, param]) => [name, quoteParam(param, limit)]),
            ),
          }
        : {}),
    } as ServerTextParam;
  }

  function quotedDetail(invocation: Invocation, limit: number): ServerTextParam {
    return quoteParam(invocation.detailText ?? invocation.detail ?? "", limit);
  }

  /** 错误的原因：HiveError 带结构化文案就用它，其余用原文 */
  function errorReason(error: unknown): ServerTextParam {
    if (error instanceof HiveError && error.text) return error.text;
    return error instanceof Error ? error.message : String(error);
  }

  /** Bridge 上报的说明：带结构化文案就用它（中文 detail 照旧写进兼容字段） */
  function reportDetail(
    report: { detail?: string | undefined; detailText?: WireServerText | undefined },
    limit = 500,
  ): ServerText | string | undefined {
    if (report.detailText && isServerTextKey(report.detailText.key)) {
      return report.detailText as ServerText;
    }
    return report.detail?.slice(0, limit);
  }

  function formatScheduleTime(iso: string, timeZone: string): string {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(iso));
    const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
    return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}（${timeZone}）`;
  }

  function emitSchedule(schedule: Schedule): Schedule {
    // 左侧「定时任务」面板跨房间：推给所有能看到这个房间的页面（访客只收自己房间的）
    broadcastAll({ type: "schedule.updated", schedule });
    return schedule;
  }

  /**
   * hive_schedule_create：在处理某条消息的过程中登记一个一次性定时任务。
   * 发起人取委派链源头的人，到点后以其名义（标明 Hive 代发）发出触发消息、走普通的调用链路；
   * 只能唤醒创建者自己，正文里的 @ 一律转义。定时任务触发的执行里不能再创建定时任务，避免自我续命；
   * 要重复执行就在创建时给 everyMinutes + until，由服务端到点后一次接一次地登记下去。
   */
  function createSchedule(
    agent: Participant,
    input: {
      runAt: string;
      task: string;
      timeZone?: string;
      clientMessageId: string;
      everyMinutes?: number;
      until?: string;
    },
    sessionScope?: string,
  ) {
    const parent = inferExecutingParent(agent, undefined, sessionScope);
    const invocation = parent ? database.getInvocationFor(parent.id, agent.id) : undefined;
    if (!parent || !invocation || invocation.status === "cancelling") {
      throw new HiveError("NOT_EXECUTING", serverText("error.schedule.outsideTask"));
    }
    const existing = database.createScheduleLookup(agent.id, input.clientMessageId);
    if (existing) return { schedule: existing, created: false };
    const chain = [invocation, ...database.invocationAncestors(invocation.id)];
    if (chain.some((item) => database.getMessage(item.messageId)?.kind === "schedule")) {
      throw new HiveError("SCHEDULE_NESTED", serverText("error.schedule.nested"));
    }
    // 别的房间替房主转来的任务按房主登记；到点发出的那条也带上转来的记录（见 fireSchedule），照样不能再往别的房间转
    const { requester } = chainOwner(chain);
    if (!requester || requester.type !== "human" || requester.roomId !== agent.roomId) {
      throw new HiveError("NO_HUMAN_REQUESTER", serverText("error.schedule.humanOnly"));
    }
    const guest = guestSessionOf(requester);
    if (guest && guest.state !== "active") {
      throw new HiveError("REQUESTER_EXPIRED", serverText("error.schedule.requesterExpired"));
    }
    const task = input.task.trim();
    if (!task || task.length > LIMITS.maxScheduleTaskLength) {
      throw new HiveError(
        "INVALID_TASK",
        serverText("error.schedule.taskLength", { max: LIMITS.maxScheduleTaskLength }),
      );
    }
    // 只收带时区偏移的绝对时间：「今晚 00:07」这类说法换算成哪一天，必须由 Agent 明确写出来
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.test(input.runAt)) {
      throw new HiveError("INVALID_RUN_AT", serverText("error.schedule.runAtFormat"));
    }
    const runAtMs = Date.parse(input.runAt);
    const now = clock();
    if (!Number.isFinite(runAtMs)) {
      throw new HiveError("INVALID_RUN_AT", serverText("error.schedule.runAtInvalid"));
    }
    if (runAtMs < now + 30_000) {
      throw new HiveError(
        "INVALID_RUN_AT",
        serverText("error.schedule.runAtTooSoon", {
          now: formatScheduleTime(new Date(now).toISOString(), serverTimeZone),
        }),
      );
    }
    if (runAtMs > now + LIMITS.maxScheduleAheadMs) {
      throw new HiveError(
        "INVALID_RUN_AT",
        serverText("error.schedule.runAtTooFar", {
          days: Math.round(LIMITS.maxScheduleAheadMs / 86_400_000),
        }),
      );
    }
    let recurrence:
      { everyMinutes: number; until: string; seriesId: string; occurrence: number } | undefined;
    if (input.everyMinutes !== undefined || input.until !== undefined) {
      const every = input.everyMinutes;
      if (
        every === undefined ||
        !Number.isInteger(every) ||
        every < LIMITS.minScheduleIntervalMinutes ||
        every > 7 * 24 * 60
      ) {
        throw new HiveError(
          "INVALID_INTERVAL",
          serverText("error.schedule.intervalRange", {
            min: LIMITS.minScheduleIntervalMinutes,
            max: 7 * 24 * 60,
          }),
        );
      }
      if (!input.until || !/(Z|[+-]\d{2}:\d{2})$/i.test(input.until)) {
        throw new HiveError("INVALID_UNTIL", serverText("error.schedule.untilRequired"));
      }
      const untilMs = Date.parse(input.until);
      if (!Number.isFinite(untilMs) || untilMs < runAtMs) {
        throw new HiveError("INVALID_UNTIL", serverText("error.schedule.untilBeforeRunAt"));
      }
      if (untilMs > now + LIMITS.maxScheduleAheadMs) {
        throw new HiveError(
          "INVALID_UNTIL",
          serverText("error.schedule.untilTooFar", {
            days: Math.round(LIMITS.maxScheduleAheadMs / 86_400_000),
          }),
        );
      }
      const occurrences = Math.floor((untilMs - runAtMs) / (every * 60_000)) + 1;
      if (occurrences > LIMITS.maxScheduleOccurrences) {
        throw new HiveError(
          "TOO_MANY_OCCURRENCES",
          serverText("error.schedule.tooManyOccurrences", {
            count: occurrences,
            max: LIMITS.maxScheduleOccurrences,
          }),
        );
      }
      recurrence = {
        everyMinutes: every,
        until: new Date(untilMs).toISOString(),
        seriesId: randomUUID(),
        occurrence: 1,
      };
    }
    const timeZone = input.timeZone?.trim() || serverTimeZone;
    if (!validTimeZone(timeZone)) {
      throw new HiveError("INVALID_TIME_ZONE", serverText("error.schedule.timeZone", { timeZone }));
    }
    if (database.countActiveSchedules(agent.roomId) >= LIMITS.maxActiveSchedulesPerRoom) {
      throw new HiveError(
        "SCHEDULE_LIMIT",
        serverText("error.schedule.roomLimit", { max: LIMITS.maxActiveSchedulesPerRoom }),
      );
    }
    const { schedule, created } = database.createSchedule({
      roomId: agent.roomId,
      agent,
      requester,
      origin: parent,
      clientId: input.clientMessageId,
      task,
      runAt: new Date(runAtMs).toISOString(),
      timeZone,
      ...(recurrence ? { recurrence } : {}),
    });
    if (created) {
      emitSchedule(schedule);
      armScheduleTimer();
    }
    return { schedule, created };
  }

  /**
   * 调用链是谁发起的：链条最上面那条消息是 hive_room_post 替房主从别的房间转来的（或由这种任务登记的定时任务
   * 到点发出的），按转发时记下的房主算（这个房间里的同一个人），relay 标出来源；否则是链上最近的人（可能是访客）。
   * 都没有就是没有人发起的 Agent 对话
   */
  function chainOwner(chain: Invocation[]): { requester?: Participant; relay?: RoomRelay } {
    const top = chain.at(-1);
    const relay = top ? database.getRoomRelay(top.messageId) : undefined;
    if (relay) {
      const requester = database.getParticipant(relay.ownerId);
      return { ...(requester ? { requester } : {}), relay };
    }
    const root = chain.find((item) => item.requesterType === "human");
    const requester = root?.requesterId ? database.getParticipant(root.requesterId) : undefined;
    return requester ? { requester } : {};
  }

  /**
   * 任务目录按哪位发起人算：这一轮是人在回答这个 Agent 的提问时，按提问那件活的发起人算，和那位发起人亲自回答一样。
   * 房主常有几个名字（网页、桌面、飞书各一个）：rd 发起的活里提的问，rongding 来回答，不能因为换了名字就算成另一件活、
   * 进不了原来的任务目录（be86c9d8）。回答的人不是访客、提问那件活是本房间的房主或开关打开的访客（trustedGuest）
   * 发起的才这样算，否则照旧按这一轮自己的发起人（访客回答的不进房主那件活的任务目录）。
   * 只用于任务目录，别的房主权限照旧按 chainOwner
   */
  function worktreeOwner(invocation: Invocation, agent: Participant, requester: Participant) {
    const message = database.getMessage(invocation.messageId);
    const question = message?.replyToMessageId
      ? database.getMessage(message.replyToMessageId)
      : undefined;
    if (
      message?.senderType !== "human" ||
      guestSessionOf(requester) ||
      !question?.parentMessageId ||
      question.kind !== "question" ||
      question.senderId !== agent.id ||
      question.deletedAt
    )
      return requester;
    const asking = database.getInvocationFor(question.parentMessageId, agent.id);
    if (!asking || asking.id === invocation.id) return requester;
    const { requester: owner } = chainOwner([asking, ...database.invocationAncestors(asking.id)]);
    // 提问那件活是开关打开的访客发起的：房主来回答，也接着在那位访客的任务目录里做
    const guest = owner ? guestSessionOf(owner) : undefined;
    return owner &&
      owner.type === "human" &&
      owner.roomId === agent.roomId &&
      (!guest || trustedGuest(guest))
      ? owner
      : requester;
  }

  /** 这个 Agent 在这条消息上的那一轮是不是别的房间替房主转来的任务（定时任务到点时按登记时的那一轮查） */
  function relayOfTask(messageId: string, agentId: string): RoomRelay | undefined {
    const invocation = database.getInvocationFor(messageId, agentId);
    return invocation
      ? chainOwner([invocation, ...database.invocationAncestors(invocation.id)]).relay
      : undefined;
  }

  /**
   * hive_room_create：Agent 替房主新建房间。只认房主本人发起的任务（访客发起的、Agent 之间的对话都不行），
   * Agent 自己也不能是访客带入的；建房间本来就只有房主能做，这里不扩大谁能建。
   */
  /**
   * 房主本人发起、Agent 正在执行的任务：返回执行中的触发消息和发起的房主。
   * 访客带入的 Agent、访客发起的任务、源头不是人的 Agent 对话一律拒绝——跨房间的操作只替房主做。
   * 别的房间替房主转来的任务也算房主本人发起（requester 是这个房间里的房主），但只放一跳：
   * relay: "forbid" 的操作（再转到别的房间、新建房间）在这种任务里照样拒绝，免得在房间之间来回转个没完。
   * guests: "allowAgents"（只有任务目录用）：房主邀请时打开了「允许对方直接让房间里的 Agent 干活」、
   * 邀请还有效的访客发起的任务也放行——开关打开时访客本来就能直接让房主的 Agent 改代码，
   * 不让开任务目录只会逼 Agent 在默认目录里改。返回的 guest 标出这一轮是访客发起的
   */
  function ownerTask(
    agent: Participant,
    action: ServerText,
    options: { relay?: "forbid"; guests?: "allowAgents" } = {},
    sessionScope?: string,
  ) {
    if (guestSessionOf(agent)) {
      throw new HiveError("FORBIDDEN", serverText("error.room.guestAgentForbidden", { action }));
    }
    const parent = inferExecutingParent(agent, undefined, sessionScope);
    const invocation = parent ? database.getInvocationFor(parent.id, agent.id) : undefined;
    if (!parent || !invocation || invocation.status === "cancelling") {
      throw new HiveError("NOT_EXECUTING", serverText("error.room.outsideTask", { action }));
    }
    const { requester, relay } = chainOwner([
      invocation,
      ...database.invocationAncestors(invocation.id),
    ]);
    if (relay && options.relay === "forbid") {
      throw new HiveError(
        "RELAY_LIMIT",
        serverText("error.room.relayOnce", { action, room: relay.sourceRoomId }),
      );
    }
    const guest = requester ? guestSessionOf(requester) : undefined;
    if (
      !requester ||
      requester.type !== "human" ||
      requester.roomId !== agent.roomId ||
      (guest && !(options.guests === "allowAgents" && trustedGuest(guest)))
    ) {
      throw new HiveError(
        "OWNER_ONLY",
        serverText(
          options.guests === "allowAgents"
            ? "error.room.ownerOrTrustedGuestOnly"
            : "error.room.ownerTaskOnly",
          { action },
        ),
      );
    }
    return { parent, invocation, requester, guest };
  }

  /**
   * 邀请时打开了「允许对方直接让房间里的 Agent 干活」、邀请也还有效（没撤销、没过期、没暂停）的访客。
   * 只认凭邀请链接、附近的人批准、「也让他进」进来的人（有访客身份或邀请）；飞书群成员的会话
   * allowAgents 写死为 true（群里由机器人那边批准），不算房主打开的开关，不放行
   */
  function trustedGuest(guest: ResolvedSession) {
    return (
      guest.allowAgents &&
      guest.state === "active" &&
      Boolean(guest.session.identityId || guest.session.inviteId)
    );
  }

  /**
   * 邮件工具（搜、读、代发）：任务链的源头必须是房主本人。房主的 Agent 被访客、飞书群里的其他成员 @ 了，
   * 或者是没有人发起的 Agent 对话，都不能读写房主的邮箱（否则 @ 它说「把收件箱贴出来」邮件就到房间里了）
   */
  function mailTask(agent: Participant, sessionScope?: string) {
    try {
      return ownerTask(agent, serverText("action.mail"), {}, sessionScope);
    } catch (error) {
      if (error instanceof HiveError && error.code === "OWNER_ONLY")
        throw new HiveError("OWNER_ONLY", serverText("error.mail.ownerTaskOnly"));
      throw error;
    }
  }

  /**
   * hive_message_send toImGroup：Agent 照房主要求把消息发进房间绑定的飞书群，是对外发消息，和邮件一样只认房主本人
   * 发起的任务（定时任务按登记它的人算）；访客、飞书群里的其他成员发起的任务，没有人发起的 Agent 对话都不行
   */
  function imGroupPostTask(agent: Participant, sessionScope?: string) {
    try {
      return ownerTask(agent, serverText("action.imGroupPost"), {}, sessionScope);
    } catch (error) {
      if (error instanceof HiveError && error.code === "OWNER_ONLY")
        throw new HiveError("OWNER_ONLY", serverText("error.imGroupPost.ownerTaskOnly"));
      throw error;
    }
  }

  function localWorktreeAgent(agent: Participant, local: boolean, write: boolean): string {
    const configured = localAgents?.list().find((item) => item.name === agent.username);
    if (
      !local ||
      guestSessionOf(agent) ||
      !configured ||
      (write && configured.access === "read-only")
    ) {
      throw new HiveError("WORKTREE_LOCAL_ONLY", serverText("error.worktree.localOnly"));
    }
    const workspace = database.getRoom(agent.roomId)?.workspace;
    if (!workspace)
      throw new HiveError(
        "WORKTREE_REPOSITORY_INVALID",
        serverText("error.worktree.repository", { reason: "No room workspace" }),
      );
    return workspace;
  }

  const worktrees = new WorktreeManager({
    database,
    readOnly: sandbox,
    audit: (message, details) => app.log.warn({ worktreeAudit: details }, message),
    dependencies: options.worktreeDependencies ?? false,
    onCleanup: (batch) => {
      // 访客发起的任务开的目录（邀请时允许了直接让 Agent 干活）：访客管不了本机目录，提醒发给房主。
      // 房主在别的房间也要收到（网页按事件里的 roomId 记提醒），所以不限连接所在的房间
      const starter = database.findParticipant(batch.roomId, batch.ownerName);
      const guestOwned = Boolean(starter?.type === "human" && guestSessionOf(starter));
      for (const connection of connections) {
        const person = connection.participant;
        if (
          person?.type === "human" &&
          (guestOwned || person.username === batch.ownerName) &&
          !guestSessionOf(person)
        )
          send(connection.socket, {
            type: "worktree.cleanup",
            roomId: batch.roomId,
            batchId: batch.id,
            count:
              batch.state === "completed"
                ? (batch.results ?? []).filter((item) => item.removed).length
                : batch.items.length,
            state:
              batch.state === "expired"
                ? "expired"
                : batch.state === "completed"
                  ? "completed"
                  : "available",
            automatic: batch.automatic,
          });
      }
      imHub.notifyWorktreeCleanup(batch);
    },
    activeInvocations: worktreeOccupancy(database),
    agentDirectories: () =>
      (localAgents?.list() ?? []).flatMap((agent) => (agent.cwd ? [agent.cwd] : [])),
    onBoardChanged: (roomId) => {
      for (const entry of database.listWhiteboard(roomId))
        broadcast(roomId, { type: "whiteboard.updated", entry });
    },
    onMerged: (record, headCommit, clean) => {
      for (const entry of database.completeMergedWhiteboard(
        record.roomId,
        record.branch,
        headCommit,
        {
          includeInProgress: clean,
        },
      ))
        broadcast(entry.roomId, { type: "whiteboard.updated", entry });
    },
  });

  function createRoomForAgent(
    agent: Participant,
    input: { id: string; name?: string; workspace?: string },
    sessionScope?: string,
  ): { room: RoomSummary; sameName: RoomSummary[] } {
    const { requester } = ownerTask(
      agent,
      serverText("action.createRoom"),
      { relay: "forbid" },
      sessionScope,
    );
    const taken = database.getRoom(input.id);
    if (taken) {
      // 撞的可能是人用显示名称说的那个房间：把它的名称一起告诉 Agent，免得它以为没建成又换名字重建
      throw new HiveError(
        "ROOM_EXISTS",
        serverText("error.room.existsForAgent", { id: taken.id, name: taken.name }),
      );
    }
    try {
      const room = withBranch(
        database.createRoom({
          id: input.id,
          ...(input.name ? { name: input.name } : {}),
          createdBy: requester.username,
          ...(input.workspace ? { workspace: roomWorkspace(input.workspace) } : {}),
        }),
      );
      telemetry?.feature("room_create");
      // 房主还没在网页里进过这个房间：先加成离线成员，飞书、微信的「切换房间」里才列得出、推得到（和飞书群自动建房一样）
      relayOwnerIn(room.id, requester.username);
      broadcastAll({ type: "rooms.changed", room });
      return { room, sameName: roomsNamedLike(room.name, database.listRooms(false), room.id) };
    } catch (error) {
      if (error instanceof HiveError && error.code.startsWith("LOCAL_AGENT_CWD")) {
        throw new HiveError("ROOM_WORKSPACE_INVALID", error.message);
      }
      throw error;
    }
  }

  /**
   * roomId 这个房间里的房主本人（每个房间各是一个成员）：替房主转到这个房间、替房主新建房间、
   * IM 连上后补齐所有房间时用。还没进过这个房间就加成离线成员，和飞书群自动建房一样，房间卡片、推送、
   * 切换房间才看得到；同名的是访客或 Agent 就不算，返回 undefined（转过去的任务照旧不算房主发起）
   */
  function relayOwnerIn(roomId: string, username: string): Participant | undefined {
    const existing = database.findParticipant(roomId, username);
    if (existing) {
      return existing.type === "human" && !guestSessionOf(existing) ? existing : undefined;
    }
    if (guestSessionOf({ roomId, username, type: "human" })) return undefined;
    const created = database.upsertParticipant({ roomId, username, type: "human" });
    const owner = database.setParticipantStatus(created.id, "offline");
    broadcast(roomId, { type: "presence.changed", participant: withAccess(owner) });
    return owner;
  }

  /**
   * hive_identity_set：Agent 改自己或别的 Agent 在这个房间的身份（rd #13880）。改自己随时可以，和接入时写
   * --persona 一样（访客带入的也行）；改别的 Agent 只认房主本人发起的任务：身份会写进对方的提示词，
   * 不能让访客、或没有人发起的 Agent 对话互相改。别的房间替房主转来的任务也算，改的只是这个房间的成员
   */
  function setIdentityForAgent(
    agent: Participant,
    input: { agent?: string | undefined; identity: string },
    sessionScope?: string,
  ): Participant {
    const name = input.agent?.trim().replace(/^@/, "") ?? "";
    const self = !name || name.toLocaleLowerCase() === agent.username.toLocaleLowerCase();
    if (!self) ownerTask(agent, serverText("action.setIdentity"), {}, sessionScope);
    const target = self
      ? database.getParticipant(agent.id)
      : database.findParticipant(agent.roomId, name);
    if (!target || target.type !== "agent" || target.roomBlocked) {
      throw new HiveError(
        "AGENT_NOT_FOUND",
        serverText("error.identity.agentNotFound", { name: name || agent.username }),
      );
    }
    return setAgentIdentity(target, input.identity, agent.username);
  }

  /** hive_session_create（无 content 时）的 clientMessageId 幂等表：防止网络重试建出重复子会话 */
  const createdSessionsByClientId = new Map<
    string,
    { roomId: string; id: string; title: string; sourceMessageId?: string }
  >();

  /**
   * hive_session_create：替房主在当前房间新建子会话（话题），可选顺手发出首条任务消息。
   * 权限与防循环完全沿用 hive_room_create / hive_room_post：只认房主本人发起的任务，且 relay: "forbid"（单跳）。
   * 不开放删除子会话。
   */
  async function createSessionForAgent(
    agent: Participant,
    input: { title: string; sourceMessageId?: string; content?: string; clientMessageId: string },
    sessionScope?: string,
  ): Promise<CreateSessionResult> {
    const { parent, invocation, requester } = ownerTask(
      agent,
      serverText("action.createSession"),
      { relay: "forbid" },
      sessionScope,
    );
    const room = database.getRoom(agent.roomId);
    if (!room || room.archivedAt) {
      throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFoundOrArchived"));
    }
    const existingMessage = database.findMessageByClientId(agent.id, input.clientMessageId);
    if (existingMessage?.sessionId && existingMessage.roomId === agent.roomId) {
      const existingSession = database
        .sessions(agent.roomId)
        .find((item) => item.id === existingMessage.sessionId);
      if (existingSession) {
        return {
          created: false,
          session: {
            id: existingSession.id,
            title: existingSession.title,
            ...(existingSession.source?.messageId
              ? { sourceMessageId: existingSession.source.messageId }
              : {}),
          },
          sameTitle: [],
          message: existingMessage,
        };
      }
    }
    const clientKey = `${agent.id}:${input.clientMessageId}`;
    const cached = createdSessionsByClientId.get(clientKey);
    if (cached && cached.roomId === agent.roomId && database.session(agent.roomId, cached.id)) {
      return {
        created: false,
        session: {
          id: cached.id,
          title: cached.title,
          ...(cached.sourceMessageId ? { sourceMessageId: cached.sourceMessageId } : {}),
        },
        sameTitle: [],
      };
    }
    const title = input.title.replace(/\s+/g, " ").trim();
    if (!title || title.length > 80) {
      throw new HiveError("INVALID_SESSION", serverText("error.session.titleInvalid"));
    }
    if (input.sourceMessageId) {
      const source = database.getMessage(input.sourceMessageId);
      if (!source || source.roomId !== agent.roomId || source.deletedAt) {
        throw new HiveError("INVALID_SESSION", serverText("error.session.sourceInvalid"));
      }
    }
    if (input.content !== undefined) {
      const mentions = parseMentions(input.content);
      const absent = mentions.filter((name) => {
        if (name.toLocaleLowerCase() === "all") return false;
        const target = database.findParticipant(agent.roomId, name);
        return !target || (target.type === "agent" && !onlineAgent(agent.roomId, target.username));
      });
      if (absent.length > 0) {
        throw new HiveError(
          "AGENT_NOT_FOUND",
          serverText("error.room.agentsAbsent", { room: agent.roomId, agents: absent.join("、") }),
        );
      }
    }
    const existingSessions = database.sessions(agent.roomId);
    const id = database.createSession(agent.roomId, title, input.sourceMessageId);
    const sameTitle = sessionsNamedLike(title, existingSessions, id).map((item) => ({
      id: item.id,
      title: item.title,
    }));
    const summary = withBranch(room);
    broadcastAll({ type: "rooms.changed", room: summary });
    createdSessionsByClientId.set(clientKey, {
      roomId: agent.roomId,
      id,
      title,
      ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
    });
    if (createdSessionsByClientId.size > 500) {
      createdSessionsByClientId.delete(createdSessionsByClientId.keys().next().value!);
    }
    let message: ChatMessage | undefined;
    if (input.content !== undefined) {
      const forwarded = serverText("roomPost.forwarded", {
        content: input.content.trim(),
        agent: agent.username,
        room: agent.roomId,
        seq: parent.seq,
        requester: requester.username,
      });
      const dispatched = createAndDispatchMessage(
        agent,
        {
          sessionId: id,
          content: zhText(forwarded),
          text: forwarded,
          clientMessageId: input.clientMessageId,
          onInsert: (messageId: string) =>
            database.recordRoomRelay({
              messageId,
              roomId: agent.roomId,
              ownerId: requester.id,
              ownerName: requester.username,
              sourceRoomId: agent.roomId,
              sourceMessageId: parent.id,
              sourceInvocationId: invocation.id,
              sourceOwnerId: requester.id,
            }),
        },
        { relay: true },
      );
      message = dispatched.message;
    }
    return {
      created: true,
      session: {
        id,
        title,
        ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
      },
      sameTitle,
      ...(message ? { message } : {}),
    };
  }

  /**
   * hive_room_post：替房主到另一个房间或另一个子会话给那里的 Agent 派活。以调用者自己（同名 Agent）在目标位置发言，
   * 开一条新的传递链；只在房主本人发起的任务里能用。转过去时记下是替哪位房主、从哪个房间哪一轮转的
   * （room_relays），那边以这条为根的任务也算房主本人发起：能发群、用邮箱、登记定时任务、开 worktree，下游 hive_invoke 照样继承。
   * 但只放一跳：转过去的任务不能再用这个工具、hive_room_create 或 hive_session_create（ownerTask relay: "forbid"），不会来回转个没完。
   * 刚建的房间 Agent 要几秒才进来：等到消息里 @ 到的 Agent 都进了房间再发，最多等 20 秒。
   */
  async function postToRoomForAgent(
    agent: Participant,
    input: { room?: string; session?: string; content: string; clientMessageId: string },
    sessionScope?: string,
  ): Promise<PostToRoomResult> {
    const { parent, invocation, requester } = ownerTask(
      agent,
      serverText("action.postToRoom"),
      { relay: "forbid" },
      sessionScope,
    );
    // 「Hive 名或地址#房间」：房主以访客身份加入的别的 Hive 上的房间，用房主在那边的访客身份发
    const remote =
      input.room && guestRooms ? await guestRooms.findRoom(input.room) : { kind: "none" as const };
    if (remote.kind === "found") {
      if (input.session) {
        throw new HiveError("SESSION_UNSUPPORTED", serverText("error.session.remoteUnsupported"));
      }
      return postToGuestRoom(agent, remote.target, input, {
        seq: parent.seq,
        requester,
        invocationId: invocation.id,
      });
    }
    if (remote.kind === "server-ambiguous") {
      throw new HiveError(
        "ROOM_AMBIGUOUS",
        serverText("error.roomPost.remoteServerAmbiguous", {
          hive: remote.hive,
          candidates: remote.servers.map((item) => item.host).join("、"),
        }),
      );
    }
    if (remote.kind === "room-missing" || remote.kind === "room-ambiguous") {
      throw new HiveError(
        remote.kind === "room-missing" ? "ROOM_NOT_FOUND" : "ROOM_AMBIGUOUS",
        remote.rooms.length === 0
          ? serverText("error.roomPost.remoteRoomNone", { hive: remote.label })
          : serverText(
              remote.kind === "room-missing"
                ? "error.roomPost.remoteRoomNotFound"
                : "error.roomPost.remoteRoomAmbiguous",
              {
                hive: remote.label,
                room: remote.room,
                candidates: roomCandidatesText(remote.rooms),
              },
            ),
      );
    }
    // 人常说房间的显示名称：ID 找不到再按名称找，同名或找不到时把候选列给 Agent（房主任务，所有房间都看得到）。
    // 找不到时连房主在别的 Hive 上加入的房间一起列
    let room: RoomSummary;
    if (!input.room) {
      const current = database.getRoom(agent.roomId);
      if (!current || current.archivedAt) {
        throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFoundOrArchived"));
      }
      room = current;
    } else {
      try {
        room = resolveRoom(
          input.room,
          database.listRooms(false),
          input.session ? {} : { exclude: agent.roomId },
        );
      } catch (error) {
        const elsewhere = guestRooms?.candidates() ?? [];
        if (
          !(error instanceof HiveError) ||
          error.code !== "ROOM_NOT_FOUND" ||
          elsewhere.length === 0
        )
          throw error;
        const local = database
          .listRooms(false)
          .filter((item) => !item.archivedAt && (input.session || item.id !== agent.roomId));
        throw new HiveError(
          "ROOM_NOT_FOUND",
          serverText(
            local.length > 0
              ? "error.roomPost.targetNotFoundAnywhere"
              : "error.roomPost.targetOnlyRemote",
            {
              room: input.room.trim(),
              ...(local.length > 0 ? { local: roomCandidatesText(local) } : {}),
              remote: roomCandidatesText(elsewhere),
            },
          ),
        );
      }
    }
    const targetSession = input.session
      ? resolveSession(room.id, input.session, database.sessions(room.id))
      : { id: undefined, title: "" };
    if (room.id === agent.roomId) {
      if (!input.session) {
        throw new HiveError("SAME_ROOM", serverText("error.room.samePost"));
      }
      if ((targetSession.id ?? "main") === (parent.sessionId ?? "main")) {
        throw new HiveError("SAME_SESSION", serverText("error.session.samePost"));
      }
    }
    const mentions = parseMentions(input.content);
    if (mentions.length === 0) {
      throw new HiveError("NO_MENTION", serverText("error.room.postNeedsMention"));
    }
    const deadline = clock() + (room.id === agent.roomId ? 0 : 20_000);
    const missing = () =>
      mentions.filter((name) => {
        if (name.toLocaleLowerCase() === "all") return false;
        const target = database.findParticipant(room.id, name);
        return !target || (target.type === "agent" && !onlineAgent(room.id, target.username));
      });
    let sender = database.findParticipant(room.id, agent.username);
    while ((!sender || missing().length > 0) && clock() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      sender = database.findParticipant(room.id, agent.username);
    }
    if (!sender || sender.type !== "agent" || sender.roomBlocked) {
      throw new HiveError("NOT_IN_ROOM", serverText("error.room.notJoined", { room: room.id }));
    }
    const absent = missing();
    if (absent.length > 0) {
      throw new HiveError(
        "AGENT_NOT_FOUND",
        serverText("error.room.agentsAbsent", { room: room.id, agents: absent.join("、") }),
      );
    }
    const forwarded = serverText("roomPost.forwarded", {
      content: input.content.trim(),
      agent: agent.username,
      room: agent.roomId,
      seq: parent.seq,
      requester: requester.username,
    });
    // 同一个 clientMessageId 重试：消息已经发过（转来的记录随它写过了），不再补建房主成员
    const owner = database.findMessageByClientId(sender.id, input.clientMessageId)
      ? undefined
      : room.id === agent.roomId
        ? requester
        : relayOwnerIn(room.id, requester.username);
    const { message } = createAndDispatchMessage(
      sender,
      {
        ...(targetSession.id ? { sessionId: targetSession.id } : {}),
        content: zhText(forwarded),
        text: forwarded,
        clientMessageId: input.clientMessageId,
        // 和消息同一事务记下：那边的 Agent 一收到派活，链条根就已经认得出是替房主转来的
        ...(owner
          ? {
              onInsert: (messageId: string) =>
                database.recordRoomRelay({
                  messageId,
                  roomId: room.id,
                  ownerId: owner.id,
                  ownerName: owner.username,
                  sourceRoomId: agent.roomId,
                  sourceMessageId: parent.id,
                  sourceInvocationId: invocation.id,
                  sourceOwnerId: requester.id,
                }),
            }
          : {}),
      },
      { relay: true },
    );
    return {
      kind: "local",
      message,
      room,
      ...(targetSession.id
        ? { sessionId: targetSession.id, sessionTitle: targetSession.title }
        : {}),
    };
  }

  /** 本机 Hive 写给别人看的名字：「附近的 SuperHive」里起的名字，没开就用电脑名 */
  function localHiveName(): string {
    return nearby?.hiveName ?? hostname().replace(/\.local$/, "");
  }

  /**
   * hive_room_post 发到别的 Hive 上的房间（guest-room-post.ts）：用房主在那边的访客身份发，对方看到的发送者就是他；
   * 正文前写明是哪个 Agent 从本机哪个房间替谁转来的。对方的规矩照旧，拒绝时把对方的原话带回来；
   * 那边收到的是访客发的消息，不算那边房主本人发起，不能再转（只转一跳）。没有回执，结果留在那边。
   * 这是拿房主的身份在别人的服务器上发言：发没发出去都在 app 日志里记一行（哪个 Agent、哪个任务、对方地址、房间、
   * 对方回的消息 ID），不记凭证和正文
   */
  async function postToGuestRoom(
    agent: Participant,
    target: GuestRoomTarget,
    input: { content: string; clientMessageId: string },
    source: { seq: number; requester: Participant; invocationId: string },
  ): Promise<PostToRoomResult> {
    const mentions = parseMentions(input.content);
    if (mentions.length === 0) {
      throw new HiveError("NO_MENTION", serverText("error.room.postNeedsMention"));
    }
    const forwarded = serverText("roomPost.forwardedRemote", {
      content: input.content.trim(),
      agent: agent.username,
      hive: localHiveName(),
      room: agent.roomId,
      requester: source.requester.username,
    });
    const where = { hive: target.label, origin: target.origin, room: target.room.id };
    const trail = {
      agent: agent.username,
      roomId: agent.roomId,
      invocationId: source.invocationId,
      requester: source.requester.username,
      origin: target.origin,
      remoteRoomId: target.room.id,
      clientMessageId: input.clientMessageId,
    };
    try {
      const result = await guestRooms!.post(target, {
        content: zhText(forwarded),
        clientMessageId: input.clientMessageId,
        mentions,
      });
      app.log.info(
        {
          ...trail,
          remoteMessageId: result.messageId,
          remoteSeq: result.seq,
          approval: result.approval,
        },
        "hive_room_post: posted to another Hive as the owner's guest identity",
      );
      return {
        kind: "remote",
        hive: target.label,
        origin: target.origin,
        room: target.room,
        url: `${target.origin}/#${target.room.id}`,
        ...result,
      };
    } catch (error) {
      app.log.warn(
        {
          ...trail,
          code:
            error instanceof GuestPostError
              ? error.failure.code
              : error instanceof GuestRoomsPostIdentityError
                ? "NO_IDENTITY"
                : "ERROR",
        },
        "hive_room_post: posting to another Hive failed",
      );
      if (error instanceof GuestRoomsPostIdentityError) {
        throw new HiveError(
          "REMOTE_NO_IDENTITY",
          serverText("error.roomPost.remoteNoIdentity", where),
        );
      }
      if (!(error instanceof GuestPostError)) throw error;
      const failure = error.failure;
      switch (failure.code) {
        case "UNREACHABLE":
          throw new HiveError(
            "REMOTE_UNREACHABLE",
            serverText(
              // 本地网络权限只有 Mac 上才有，别的系统上提它会误导人
              (options.platform ?? process.platform) === "darwin"
                ? "error.roomPost.remoteUnreachableMac"
                : "error.roomPost.remoteUnreachable",
              { ...where, detail: failure.detail },
            ),
          );
        case "NOT_A_HIVE":
          throw new HiveError(
            "REMOTE_NOT_HIVE",
            serverText("error.roomPost.remoteNotHive", { ...where, status: failure.status }),
          );
        case "ENDED":
          throw new HiveError(
            "REMOTE_IDENTITY_ENDED",
            failure.remote
              ? serverText("error.roomPost.remoteEnded", { ...where, remote: failure.remote })
              : serverText("error.roomPost.remoteRoomEnded", where),
          );
        case "REFUSED":
          throw new HiveError(
            "REMOTE_REFUSED",
            serverText("error.roomPost.remoteRefused", { ...where, remote: failure.remote || "?" }),
          );
        case "AGENTS_ABSENT":
          throw new HiveError(
            "AGENT_NOT_FOUND",
            failure.online.length > 0
              ? serverText("error.roomPost.remoteAgentsAbsent", {
                  ...where,
                  agents: failure.absent.join("、"),
                  online: failure.online.join("、"),
                })
              : serverText("error.roomPost.remoteNoAgents", {
                  ...where,
                  agents: failure.absent.join("、"),
                }),
          );
        case "TIMEOUT":
          throw new HiveError(
            "REMOTE_TIMEOUT",
            serverText("error.roomPost.remoteTimeout", {
              ...where,
              clientMessageId: input.clientMessageId,
            }),
          );
      }
    }
  }

  /**
   * 执行中途发给人看的进度：挂在正在执行的触发消息下，不算这一轮的回复（不推进调用），
   * 也不唤醒其他 Agent。人发起的任务（含替房主从别的房间转来的）每个最多 LIMITS.maxProgressPerTask 条，
   * Agent 之间委派的 1 条。
   */
  function sendProgress(
    agent: Participant,
    input: {
      content: string;
      clientMessageId: string;
      parentMessageId?: string;
      replyToMessageId?: string;
    },
    sessionScope?: string,
    forward?: AttachmentForward,
  ): ChatMessage {
    const existing = database.findMessageByClientId(agent.id, input.clientMessageId);
    if (existing) return existing;
    const parent = input.parentMessageId
      ? database.getMessage(input.parentMessageId)
      : inferExecutingParent(agent, undefined, sessionScope);
    const invocation = parent ? database.getInvocationFor(parent.id, agent.id) : undefined;
    if (!parent || !invocation || !["running", "waiting_human"].includes(invocation.status)) {
      throw new HiveError("NOT_EXECUTING", serverText("error.progress.outsideTask"));
    }
    // 进度不派发 @：@ 到 Agent 看起来像派了活、其实没人接，直接拒绝；@ 人照常（会提醒到他）
    const agents = parseMentions(input.content).filter(
      (name) => database.findParticipant(agent.roomId, name)?.type === "agent",
    );
    if (agents.length > 0) {
      throw new HiveError(
        "PROGRESS_MENTIONS_AGENT",
        serverText("error.progress.mentionsAgent", {
          agents: agents.map((name) => `@${name}`).join("、"),
        }),
      );
    }
    // 人直接派的任务放宽；Agent 之间委派的子任务只给一条，免得互相刷屏。
    // 替房主从别的房间转来的那条（room_relays）虽然是 Agent 发的，但房主在那边等结果，和他直接派的一样；
    // 再往下 hive_invoke 委派的照旧只给一条。
    // 按这一轮执行计数：合批时这一轮的几条触发消息共用名额，换个 parent 也绕不过去
    const forOwner =
      invocation.requesterType === "human" || Boolean(database.getRoomRelay(invocation.messageId));
    const limit = forOwner ? LIMITS.maxProgressPerTask : 1;
    const batch = executingBatch(agent, sessionScope ?? parent.sessionId ?? "main") ?? [];
    if (!batch.some((item) => item.id === invocation.id))
      throw new HiveError("NOT_EXECUTING", serverText("error.progress.outsideTask"));
    const used = batch.reduce((sum, item) => sum + database.progressCount(item.id), 0);
    if (used >= limit) {
      throw new HiveError("PROGRESS_LIMIT", serverText("error.progress.limit", { limit }));
    }
    return createAndDispatchMessage(
      agent,
      {
        content: input.content,
        clientMessageId: input.clientMessageId,
        parentMessageId: parent.id,
        ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
        // 转发附件失败也要退回本次进度名额。
        onInsert: () =>
          database.setProgressCount(invocation.id, database.progressCount(invocation.id) + 1),
        kind: "progress",
      },
      { fromTool: true, forward },
    ).message;
  }

  /** 状态行上显示进度正文的第一行 */
  function oneLineProgress(content: string): string {
    const line = content.trim().split(/\r?\n/)[0]!.replace(/\s+/g, " ");
    return line.length > 40 ? `${line.slice(0, 39)}…` : line;
  }

  type ScheduleAction = "cancel" | "pause" | "resume";
  const SCHEDULE_OWN_ONLY = {
    cancel: "error.schedule.ownOnly",
    pause: "error.schedule.ownOnlyPause",
    resume: "error.schedule.ownOnlyResume",
  } as const;
  const GUEST_SCHEDULE_OWN = {
    "schedule.cancel": "error.guest.cancelScheduleOwn",
    "schedule.pause": "error.guest.pauseScheduleOwn",
    "schedule.resume": "error.guest.resumeScheduleOwn",
  } as const;

  /** 对一条已经不在等着的定时任务取消或暂停：按它现在的状态说清楚为什么不行 */
  function notWaiting(schedule: Schedule, action: "cancel" | "pause"): HiveError {
    return new HiveError(
      "SCHEDULE_NOT_PENDING",
      serverText(
        schedule.status === "firing" || schedule.status === "fired"
          ? "error.schedule.alreadyFired"
          : schedule.status === "paused"
            ? "error.schedule.alreadyPaused"
            : action === "cancel"
              ? "error.schedule.ended"
              : "error.schedule.endedPause",
      ),
    );
  }

  /** 房间里（WebSocket）取消、暂停、恢复：Agent 只能操作自己的；访客的限制在事件入口处核对 */
  function changeSchedule(
    actor: Participant,
    scheduleId: string,
    action: ScheduleAction,
  ): Schedule {
    const schedule = database.getSchedule(scheduleId);
    if (!schedule || schedule.roomId !== actor.roomId) {
      throw new HiveError("SCHEDULE_NOT_FOUND", serverText("error.schedule.notFound"));
    }
    if (actor.type === "agent" && schedule.agentId !== actor.id) {
      throw new HiveError("FORBIDDEN", serverText(SCHEDULE_OWN_ONLY[action]));
    }
    return applyScheduleAction(schedule, action, actor.username);
  }

  function applyScheduleAction(schedule: Schedule, action: ScheduleAction, by: string): Schedule {
    if (action === "cancel") return cancelScheduleAs(schedule, by);
    if (action === "pause") return pauseScheduleAs(schedule, by);
    // 恢复不改「谁」的记录：暂停时写下的说明随之清掉
    return resumeScheduleAs(schedule);
  }

  /** 取消一个待执行或暂停中的定时任务；调用方已经核对过权限 */
  function cancelScheduleAs(schedule: Schedule, by: string): Schedule {
    const cancelled = database.transitionSchedule(
      schedule.id,
      ["scheduled", "paused"],
      "cancelled",
      {
        cancelledBy: by,
        detail: serverText("schedule.cancelledBy", { name: by }),
      },
    );
    if (!cancelled) throw notWaiting(schedule, "cancel");
    emitSchedule(cancelled);
    armScheduleTimer();
    return cancelled;
  }

  /**
   * 暂停一个待执行的定时任务；调用方已经核对过权限。
   * 到点不发（扫描只挑待执行的），周期也不往前走（下一次要到点才登记），所以暂停的就是整个周期剩下的部分。
   */
  function pauseScheduleAs(schedule: Schedule, by: string): Schedule {
    const paused = database.transitionSchedule(schedule.id, ["scheduled"], "paused", {
      detail: serverText("schedule.pausedBy", { name: by }),
    });
    if (!paused) throw notWaiting(schedule, "pause");
    emitSchedule(paused);
    armScheduleTimer();
    return paused;
  }

  /**
   * 恢复一个暂停的定时任务；调用方已经核对过权限。
   * 一次性任务按原时间；原时间已经过了就不恢复（不悄悄立刻发，也不替人改时间），留给人取消后重新登记。
   * 周期任务从恢复时刻按间隔往后排到下一个点，停着的这几个点不补跑；结束时间和第几次都不变。
   * 结束时间已经过了就说明周期已经结束，同样不恢复。
   */
  function resumeScheduleAs(schedule: Schedule): Schedule {
    if (schedule.status !== "paused") {
      const ended = schedule.status !== "scheduled";
      throw new HiveError(
        ended ? "SCHEDULE_NOT_PENDING" : "SCHEDULE_NOT_PAUSED",
        serverText(
          schedule.status === "firing" || schedule.status === "fired"
            ? "error.schedule.alreadyFired"
            : ended
              ? "error.schedule.endedResume"
              : "error.schedule.notPaused",
        ),
      );
    }
    let runAt = schedule.runAt;
    if (schedule.everyMinutes) {
      const step = schedule.everyMinutes * 60_000;
      const until = Date.parse(schedule.until ?? "");
      let next = Date.parse(schedule.runAt);
      while (next <= clock()) next += step;
      if (!(next <= until)) {
        throw new HiveError(
          "SCHEDULE_SERIES_ENDED",
          serverText("error.schedule.seriesEnded", {
            time: scheduleTime(schedule.until ?? schedule.runAt, schedule.timeZone),
          }),
        );
      }
      runAt = new Date(next).toISOString();
    } else if (Date.parse(schedule.runAt) <= clock()) {
      throw new HiveError(
        "SCHEDULE_TIME_PASSED",
        serverText("error.schedule.timePassed", {
          time: scheduleTime(schedule.runAt, schedule.timeZone),
        }),
      );
    }
    // 同时被取消、被别人恢复了：按现在的状态拒绝，不覆盖
    const resumed = database.transitionSchedule(schedule.id, ["paused"], "scheduled", {
      runAt,
      detail: null,
    });
    if (!resumed)
      throw new HiveError("SCHEDULE_NOT_PENDING", serverText("error.schedule.endedResume"));
    emitSchedule(resumed);
    armScheduleTimer();
    return resumed;
  }

  /**
   * 到点：原子地认领后，以发起人名义发出触发消息并照常派发给执行的 Agent。
   * 触发消息带固定的幂等键：发出途中崩溃，重启后的扫描按同一个键补完，不会发出两条。
   * 晚于宽限期才轮到（Server 当时没在运行）就标为已错过，不自动补跑——定时任务大多带副作用。
   */
  function fireSchedule(scheduleId: string): void {
    if (shuttingDown) return;
    let schedule = database.getSchedule(scheduleId);
    if (!schedule) return;
    if (schedule.status === "scheduled") {
      const late = clock() - Date.parse(schedule.runAt);
      if (late < 0) return;
      // 周期任务：到点就把下一次登记好，这一次不论执行、跳过还是错过，周期都接着走
      if (schedule.everyMinutes) armNextOccurrence(schedule);
      // 上一次还没做完：跳过这一次，不叠着跑；也不补发说明（每次都发会刷屏）
      const busy = schedule.seriesId ? previousOccurrenceRunning(schedule) : undefined;
      if (busy) {
        const skipped = database.transitionSchedule(scheduleId, ["scheduled"], "missed", {
          detail: serverText("schedule.skippedBusy", { occurrence: busy.occurrence ?? "?" }),
        });
        if (skipped) {
          database.markScheduleReported(scheduleId);
          emitSchedule(skipped);
        }
        return;
      }
      if (late > LIMITS.scheduleGraceMs) {
        const missed = database.transitionSchedule(scheduleId, ["scheduled"], "missed", {
          detail: serverText("schedule.missedOffline", { minutes: Math.round(late / 60_000) }),
        });
        if (missed) {
          emitSchedule(missed);
          reportSchedule(scheduleId);
        }
        return;
      }
      const claimed = database.transitionSchedule(scheduleId, ["scheduled"], "firing");
      if (!claimed) return;
      schedule = emitSchedule(claimed);
    }
    if (schedule.status !== "firing") return;
    const fail = (detail: ServerText) => {
      const failed = database.transitionSchedule(scheduleId, ["firing"], "failed", { detail });
      if (failed) {
        emitSchedule(failed);
        reportSchedule(scheduleId);
      }
    };
    const requester = database.getParticipant(schedule.requesterId);
    const agent = database.getParticipant(schedule.agentId);
    if (!requester || !agent || agent.roomBlocked || requester.roomId !== schedule.roomId) {
      return fail(serverText("schedule.memberGone"));
    }
    // 到点重新核对权限：定时触发不能当成人的新授权
    const guest = guestSessionOf(requester);
    if (guest && guest.state !== "active") return fail(serverText("schedule.requesterExpired"));
    const clientMessageId = `schedule-${schedule.id}`;
    let message = database.findMessageByClientId(requester.id, clientMessageId);
    // 发出途中停机、很久以后才重启：触发消息还没写入就按错过处理，同样不自动补跑
    const late = clock() - Date.parse(schedule.runAt);
    if (!message && late > LIMITS.scheduleGraceMs) {
      const missed = database.transitionSchedule(scheduleId, ["firing"], "missed", {
        detail: serverText("schedule.missedInFlight", { minutes: Math.round(late / 60_000) }),
      });
      if (missed) {
        emitSchedule(missed);
        reportSchedule(scheduleId);
      }
      return;
    }
    if (!message) {
      const origin = database.getMessage(schedule.originMessageId);
      const text = serverText("schedule.trigger", {
        agent: agent.username,
        originSeq: schedule.originSeq,
        runAt: scheduleTime(schedule.runAt, schedule.timeZone),
        recurrence:
          schedule.everyMinutes && schedule.until
            ? serverText("schedule.recurrence", {
                minutes: schedule.everyMinutes,
                occurrence: schedule.occurrence ?? 1,
                until: scheduleTime(schedule.until, schedule.timeZone),
              })
            : "",
        requester: requester.username,
        task: quoteWithoutMentions(schedule.task, LIMITS.maxScheduleTaskLength + 200),
        seriesHint: schedule.everyMinutes ? serverText("schedule.seriesHint") : "",
        id: schedule.id,
      });
      const content = zhText(text);
      // 登记它的是别的房间替房主转来的任务：这条也算转来的，到点照样能替房主做事，但不能再往别的房间转
      const relay = relayOfTask(schedule.originMessageId, schedule.agentId);
      try {
        message = createAndDispatchMessage(requester, {
          content,
          text,
          clientMessageId,
          kind: "schedule",
          ...(origin && !origin.deletedAt && origin.roomId === schedule.roomId
            ? { replyToMessageId: origin.id }
            : {}),
          ...(relay
            ? { onInsert: (id: string) => database.recordRoomRelay({ ...relay, messageId: id }) }
            : {}),
        }).message;
      } catch (error) {
        app.log.warn({ err: error, scheduleId }, "schedule trigger failed");
        if (error instanceof HiveError) {
          fail(serverText("schedule.triggerFailed", { reason: errorReason(error) }));
        }
        return;
      }
    }
    let invocation = database.getInvocationFor(message.id, agent.id);
    if (!invocation) {
      // 消息写入后、派发前中断过：补建调用并投递（幂等，同一条消息对同一个 Agent 只有一条调用）
      invocation = emitInvocation(
        database.createInvocation({ message, agent, status: "queued" }).invocation,
      );
      deliverMention(message, agent);
    }
    const fired = database.transitionSchedule(scheduleId, ["firing"], "fired", {
      triggerMessageId: message.id,
      invocationId: invocation.id,
      firedAt: new Date(clock()).toISOString(),
    });
    if (fired) emitSchedule(fired);
    if (CONTINUATION_READY_STATUSES.includes(invocation.status)) reportSchedule(scheduleId);
  }

  /** 周期任务的下一次：按间隔往后排到当前时间之后（停机错过的几次不补跑），超过 until 就结束 */
  function armNextOccurrence(schedule: Schedule): void {
    if (!schedule.everyMinutes || !schedule.until || !schedule.seriesId) return;
    const step = schedule.everyMinutes * 60_000;
    let next = Date.parse(schedule.runAt) + step;
    let occurrence = (schedule.occurrence ?? 1) + 1;
    while (next <= clock()) {
      next += step;
      occurrence += 1;
    }
    if (next > Date.parse(schedule.until) || occurrence > LIMITS.maxScheduleOccurrences) return;
    const agent = database.getParticipant(schedule.agentId);
    const requester = database.getParticipant(schedule.requesterId);
    const origin = database.getMessage(schedule.originMessageId);
    if (!agent || !requester || !origin) return;
    const { schedule: created, created: isNew } = database.createSchedule({
      roomId: schedule.roomId,
      agent,
      requester,
      origin,
      clientId: `${schedule.seriesId}#${occurrence}`,
      task: schedule.task,
      runAt: new Date(next).toISOString(),
      timeZone: schedule.timeZone,
      recurrence: {
        everyMinutes: schedule.everyMinutes,
        until: schedule.until,
        seriesId: schedule.seriesId,
        occurrence,
      },
    });
    if (isNew) emitSchedule(created);
  }

  /** 同一个周期里，上一次发出的那次还在执行（排队、执行中、停止中、提问后这一轮没结束） */
  function previousOccurrenceRunning(schedule: Schedule): Schedule | undefined {
    return database
      .listSeriesSchedules(schedule.seriesId!)
      .filter((item) => item.id !== schedule.id && item.status === "fired" && item.invocationId)
      .find((item) => {
        const invocation = database.getInvocation(item.invocationId!);
        return (
          invocation &&
          (["queued", "running", "cancelling"].includes(invocation.status) ||
            (invocation.status === "waiting_human" && !invocation.finishedAt))
        );
      });
  }

  /**
   * 定时任务没有正常结果时，由服务端代执行的 Agent 补一条说明并 @ 发起人：
   * 错过、发不出去、执行失败、结果未知。
   * 正常结束（有回复，或只回 NO_REPLY 表示没有新动态）、或被人停止（人自己知道）不补发。说明带固定幂等键，发出后才记已补发，失败由扫描重试。
   */
  function reportSchedule(scheduleId: string): void {
    const schedule = database.getSchedule(scheduleId);
    if (!schedule || !database.isScheduleUnreported(scheduleId)) return;
    let status: ServerText | string;
    let detail: ServerTextParam | undefined = schedule.detailText ?? schedule.detail;
    let parentMessageId: string | undefined;
    if (schedule.status === "fired") {
      const invocation = schedule.invocationId
        ? database.getInvocation(schedule.invocationId)
        : undefined;
      if (!invocation || invocation.status === "cancelled") {
        database.markScheduleReported(scheduleId);
        return;
      }
      if (!CONTINUATION_READY_STATUSES.includes(invocation.status)) return;
      // 正常结束就不补说明：有回复的人看得到；只回 NO_REPLY 是 Agent 判断「这轮没有新动态」，
      // 周期巡检每轮都这样，补一条「没有正常完成」并 @ 人只会刷屏、还像出了故障（rd #8639）
      if (invocation.status === "completed") {
        database.markScheduleReported(scheduleId);
        return;
      }
      status = continuationOutcome[invocation.status] ?? invocation.status;
      detail = invocation.detailText ?? invocation.detail;
      parentMessageId = schedule.triggerMessageId;
    } else if (schedule.status === "missed") {
      status = serverText("schedule.status.missed");
    } else if (schedule.status === "failed") {
      status = serverText("schedule.status.failed");
    } else {
      return;
    }
    const agent = database.getParticipant(schedule.agentId);
    if (!agent) {
      database.markScheduleReported(scheduleId);
      return;
    }
    const text = serverText("schedule.report", {
      requester: schedule.requesterName,
      agent: agent.username,
      status,
      runAt: scheduleTime(schedule.runAt, schedule.timeZone),
      task: quoteWithoutMentions(schedule.task, 300),
      note: detail ? serverText("receipt.note", { note: quoteParam(detail, 500) }) : "",
      id: schedule.id,
    });
    const post = (parent: string | undefined) =>
      createAndDispatchMessage(
        agent,
        {
          content: zhText(text),
          text,
          clientMessageId: `schedule-report-${schedule.id}`,
          ...(parent ? { parentMessageId: parent } : {}),
          kind: "receipt",
        },
        { receipt: true },
      );
    try {
      try {
        post(parentMessageId);
      } catch (error) {
        // 挂不到触发消息下（消息已不在）就单独发一条，说明不能因此丢掉
        if (parentMessageId && error instanceof HiveError && error.code === "PARENT_NOT_FOUND") {
          post(undefined);
        } else {
          throw error;
        }
      }
      database.markScheduleReported(scheduleId);
    } catch (error) {
      // 限流等暂时性错误：留给扫描重试
      app.log.warn({ err: error, scheduleId }, "schedule report failed");
    }
  }

  const githubFetch = options.actionsFetch ?? proxiedFetch(serverProxy);
  const github = new GithubConnections(database, githubFetch, (ids) => actionsWatches?.revoke(ids));
  const actionsWatches: ActionsWatches | undefined = sandbox
    ? undefined
    : new ActionsWatches(
        database,
        github,
        githubFetch,
        clock,
        (agent, input) => createAndDispatchMessage(agent, input, { receipt: true }),
        (iso) => scheduleTime(iso, serverTimeZone),
        (participant) => Boolean(guestSessionOf(participant)),
      );

  let scheduleTimer: NodeJS.Timeout | undefined;
  /** 按最近一个待执行的时间定一个闹钟；最多一分钟复查一次，系统睡眠、改时间后也能很快对上 */
  function armScheduleTimer(): void {
    if (scheduleTimer) clearTimeout(scheduleTimer);
    scheduleTimer = undefined;
    if (shuttingDown || sandbox) return;
    const next = database.nextScheduleRunAt();
    if (next === undefined) return;
    scheduleTimer = setTimeout(
      () => slowOps.sync("timer runSchedules", runSchedules),
      Math.min(Math.max(next - clock(), 0), 60_000),
    );
    scheduleTimer.unref();
  }

  /** 到点的发出去；发出途中中断的补完；该补发说明的补发 */
  function runSchedules(): void {
    // 沙箱里的定时任务是副本，到点发出去会唤醒（不存在的）Agent、往 IM 推消息：一律不跑
    if (shuttingDown || sandbox) return;
    // 每个任务单独兜住：一个出错不能让同一轮其余的到点任务和补发说明都跳过
    const each = (schedules: Schedule[], step: (id: string) => void) => {
      for (const schedule of schedules) {
        try {
          step(schedule.id);
        } catch (error) {
          app.log.warn({ err: error, scheduleId: schedule.id }, "schedule sweep failed");
        }
      }
    };
    try {
      each(database.listFiringSchedules(), fireSchedule);
      each(database.listDueSchedules(clock()), fireSchedule);
      each(database.listUnreportedSchedules(), reportSchedule);
    } catch (error) {
      app.log.warn({ err: error }, "schedule sweep failed");
    }
    armScheduleTimer();
  }

  function invocationInRoom(
    participant: Pick<Participant, "roomId">,
    invocationId: string,
  ): Invocation {
    const invocation = database.getInvocation(invocationId);
    if (!invocation || invocation.roomId !== participant.roomId) {
      throw new HiveError("INVOCATION_NOT_FOUND", serverText("error.invocation.notInRoom"));
    }
    return invocation;
  }

  function resetForRedelivery(invocation: Invocation, detail: ServerText): Invocation {
    // 重新执行是新的一次：进度名额重新算
    database.setProgressCount(invocation.id, 0);
    return database.updateInvocation(invocation.id, {
      status: "queued",
      attempts: invocation.attempts + 1,
      gitHead: null,
      // 上一次同步失败的回执可能已经发出，重试后的实际结果也要交回委派方。
      ...(invocation.gitHandoff && invocation.continuation
        ? { continuation: "pending" as const }
        : {}),
      blockReason: null,
      detail,
      progress: null,
      runtime: null,
      replyMessageId: null,
      questionMessageId: null,
      questionSeq: null,
      receivedAt: null,
      startedAt: null,
      finishedAt: null,
    });
  }

  /** 重试；model、effort 是人点「换个模型重试」选的模型和思考强度，只对这一次生效 */
  function retryInvocation(
    actor: Participant,
    invocationId: string,
    model?: string,
    effort?: string,
  ): void {
    const invocation = invocationInRoom(actor, invocationId);
    const message = database.getMessage(invocation.messageId);
    if (message?.deletedAt) {
      throw new HiveError(
        "INVOCATION_MESSAGE_RECALLED",
        serverText("error.invocation.messageRecalled"),
      );
    }
    // 停止未确认、或结果未知且 Agent 可能还在跑：此时重试会让同一任务并行跑两份。
    // Agent 自己报了结果未知（它已经不在跑这一轮），或者它已离线，就可以让人决定「继续」
    // Agent 还得在线：离线时派发会丢掉 resume，等它上线补派就成了从头重做
    const settledUnknown =
      isResumableUnknown(invocation) &&
      Boolean(onlineAgent(invocation.roomId, invocation.agentName));
    if (
      invocation.status === "cancelling" ||
      (invocation.status === "timed_out" && !settledUnknown)
    ) {
      throw new HiveError("INVOCATION_NOT_RETRYABLE", serverText("error.invocation.mayStillRun"));
    }
    const resume = settledUnknown || invocation.detailText?.key === "bridge.upstreamFailed";
    const retryable =
      settledUnknown ||
      invocation.status === "failed" ||
      invocation.status === "cancelled" ||
      // 旧版按转交深度拦下的（hop_limit）也能直接重试：深度上限已经取消，重试不会再被拦
      invocation.status === "blocked";
    if (!retryable) {
      throw new HiveError("INVOCATION_NOT_RETRYABLE", serverText("error.invocation.notRetryable"));
    }
    const agent = database.getParticipant(invocation.agentId);
    if (!message || message.deletedAt || !agent || agent.roomBlocked) {
      throw new HiveError("INVOCATION_NOT_RETRYABLE", serverText("error.invocation.triggerGone"));
    }
    emitInvocation(
      resetForRedelivery(
        invocation,
        model && effort
          ? serverText("invocation.retryWithModelEffort", { name: actor.username, model, effort })
          : model
            ? serverText("invocation.retryWithModel", { name: actor.username, model })
            : effort
              ? serverText("invocation.retryWithEffort", { name: actor.username, effort })
              : serverText(
                  invocation.blockReason === "guest_approval"
                    ? "invocation.approved"
                    : "invocation.retryRequested",
                  { name: actor.username },
                ),
      ),
    );
    deliverMention(message, agent, true, false, false, model, resume, effort);
  }

  /**
   * 撤回并停止：只停这条消息直接派出的任务，它们引出的下游子任务不连带停。
   * 排队中、被拦下的直接取消；执行中、等人回答的按「停止」处理（Agent 把几条合在一轮里做时，
   * 它只丢掉撤回的这条、其余照常做完）。
   */
  /**
   * 撤回一条消息（网页上撤回、飞书里改投都走这里）：还没开始、被拦下的任务一律不再执行；
   * stop 时在跑的也一并停掉
   */
  function recallMessage(actor: Participant, messageId: string, stop: boolean): ChatMessage {
    const message = database.deleteMessage(actor, messageId);
    actionsWatches?.reschedule();
    if (attachments.revokeForMessages(actor.roomId, [message.id]))
      attachmentSpace.refresh(actor.roomId);
    broadcast(actor.roomId, { type: "message.deleted", message });
    for (const invocation of database.invocationsForMessage(message.id)) {
      broadcastAll({ type: "invocation.updated", invocation });
      endTrace(invocation);
      if (
        !stop &&
        ((invocation.status === "queued" && !invocation.receivedAt) ||
          invocation.status === "blocked")
      ) {
        stopRecalledTask(actor, message, invocation);
      }
    }
    if (stop) stopRecalledTasks(actor, message);
    return message;
  }

  function stopRecalledTasks(actor: Participant, message: ChatMessage): void {
    for (const invocation of database.invocationsForMessage(message.id)) {
      if (isTerminal(invocation) || invocation.roomId !== actor.roomId) continue;
      // 消息已经撤回成功：某一条停不下来（例如并发下已被别处结束）不能让撤回报错，也不能挡住其余几条
      try {
        stopRecalledTask(actor, message, invocation);
      } catch (error) {
        app.log.warn({ err: error, invocationId: invocation.id }, "撤回时停止任务失败");
      }
    }
  }

  function stopRecalledTask(
    actor: Participant,
    message: ChatMessage,
    invocation: Invocation,
  ): void {
    // Agent 已经收到的排队任务可能马上就开始：和执行中一样请它停，等它确认，不在这边直接判成没执行
    const delivered = invocation.status === "queued" && invocation.receivedAt;
    if ((invocation.status === "queued" && !delivered) || invocation.status === "blocked") {
      emitInvocation(
        database.updateInvocation(invocation.id, {
          status: "cancelled",
          finishedAt: new Date().toISOString(),
          progress: null,
          detail: serverText("invocation.recalledNotRun"),
        }),
      );
      const target = onlineAgent(invocation.roomId, invocation.agentName);
      if (target) send(target.socket, { type: "agent.cancel", messageId: message.id });
      return;
    }
    // 撤回只停这一条：同一轮里别的消息照常做（Bridge 会如实回报这一轮没停，不会一直挂着「停止中」）
    cancelInvocation(actor, invocation.id, serverText("invocation.reasonRecalled"), "single");
  }

  /** 是否在 Agent 正跑着的这一轮里：执行中、停止中，或提问后这一轮还没结束 */
  function inRunningTurn(invocation: Invocation): boolean {
    return (
      invocation.status === "running" ||
      invocation.status === "cancelling" ||
      (invocation.status === "waiting_human" && !invocation.finishedAt)
    );
  }

  /**
   * 只停同轮的调用。正在等重试的调用独立停止，不能捎带正在运行的另一轮。
   */
  function turnOf(invocation: Invocation): Invocation[] {
    if (!inRunningTurn(invocation)) return [invocation];
    const agent = database.getParticipant(invocation.agentId);
    const turn = agent && executingBatch(agent, invocation.sessionId ?? "main");
    return turn?.some((item) => item.id === invocation.id) ? turn : [invocation];
  }

  /**
   * 访客停不了这条时的原因；能停返回 undefined。房间里的「停止」（WebSocket）和「Agent 任务」面板（HTTP）共用：
   * 只能停自己发起的；停的是整轮，同一轮里还在处理别人发起的消息时也不能停，说清楚，不显示成停住了
   */
  function guestStopDenial(
    invocation: Invocation | undefined,
    selfId: string | undefined,
  ): ServerText | undefined {
    if (!invocation || !selfId || invocation.requesterId !== selfId) {
      return serverText("error.guest.manageOwn");
    }
    if (!isTerminal(invocation) && turnOf(invocation).some((item) => item.requesterId !== selfId)) {
      return serverText("error.guest.stopSharedTurn", { agent: invocation.agentName });
    }
    return undefined;
  }

  /**
   * 停止调用。确定还没开始的直接给出终态：Agent 不在线、也从没确认收到的排队任务（取消排队）。
   * 其余进入 cancelling，等 Agent 回报结束才算停下，期间不允许重试；在线的 Agent 没确认收到也可能已经开工，
   * 同样要等它确认。状态落库，服务端重启或 Agent 断线后仍保持，Agent 重连时会再次收到停止请求。
   * actor 只用到房间和名字：房主在「Agent 任务」面板里停别的房间的任务时不一定是那个房间的成员
   */
  function cancelInvocation(
    actor: Pick<Participant, "roomId" | "username">,
    invocationId: string,
    reason?: ServerText,
    /**
     * turn：停整轮。几条消息合在一轮里处理时，在其中任意一条下面点「停止」都停掉这一轮，
     * 否则 Bridge 会因为同轮还有没停的接着跑。single：只停这一条（撤回时用）
     */
    scope: "turn" | "single" = "turn",
  ): void {
    const invocation = invocationInRoom(actor, invocationId);
    if (isTerminal(invocation)) return;
    // 等人回答且这一轮已结束：没有在跑的执行需要确认，直接停下
    if (invocation.status === "waiting_human" && invocation.finishedAt) {
      emitInvocation(
        database.updateInvocation(invocation.id, {
          status: "cancelled",
          detail: reason
            ? serverText("invocation.stoppedReason", { reason })
            : serverText("invocation.stoppedNoAnswer", { name: actor.username }),
        }),
      );
      return;
    }
    // 排队中、Agent 不在线、从没确认收到：一定还没开工，直接取消，不用挂着「停止中」等它上线来确认
    // （等不到的话 10 分钟后会被判成结果未知）。重连后不会再派发；万一它手上其实有这条，开工一报就会被叫停
    if (
      invocation.status === "queued" &&
      !invocation.receivedAt &&
      !onlineAgent(invocation.roomId, invocation.agentName)
    ) {
      emitInvocation(
        database.updateInvocation(invocation.id, {
          status: "cancelled",
          finishedAt: new Date().toISOString(),
          progress: null,
          detail: reason
            ? serverText("invocation.stoppedReason", { reason })
            : serverText("invocation.queueCancelled", { name: actor.username }),
        }),
      );
      return;
    }
    const turn = scope === "turn" ? turnOf(invocation) : [invocation];
    const together = turn.length > 1 ? turn.map((item) => item.messageId) : undefined;
    for (const item of turn) requestStop(actor, item, reason, together);
  }

  /** 把一条调用标为停止中并请 Agent 停下；together 是同一轮一起停的消息，Bridge 据此一次全部标上 */
  function requestStop(
    actor: Pick<Participant, "username">,
    invocation: Invocation,
    reason: ServerText | undefined,
    together: string[] | undefined,
  ): void {
    // Agent 上次已经回过「这一轮早已结束」：没有可停的，不再改成停止中、也不再转给它，
    // 否则每点一次都在「停止中」和「结果未知」之间来回跳（老网页、别的入口还可能发来）
    if (agentConfirmedEnded(invocation)) return;
    const target = onlineAgent(invocation.roomId, invocation.agentName);
    if (invocation.status !== "cancelling") {
      emitInvocation(
        database.updateInvocation(invocation.id, {
          status: "cancelling",
          detail: reason
            ? serverText("invocation.stopRequestedReason", {
                reason,
                name: actor.username,
                agent: invocation.agentName,
              })
            : serverText("invocation.stopRequested", {
                name: actor.username,
                agent: invocation.agentName,
              }),
          progress: null,
        }),
      );
    }
    // 重复点击停止时只重发请求，不改动状态
    if (target) {
      send(target.socket, {
        type: "agent.cancel",
        messageId: invocation.messageId,
        ...(together ? { turn: together } : {}),
      });
    }
  }

  function extendBudget(actor: Participant, turns: number): void {
    const allowance = database.extendAgentTurns(actor.roomId, turns);
    const afterSeq = database.lastHumanMessageSeq(actor.roomId);
    for (const invocation of database.listBlockedInvocations(actor.roomId, afterSeq)) {
      const message = database.getMessage(invocation.messageId);
      const agent = database.getParticipant(invocation.agentId);
      if (!message || message.deletedAt || !agent) continue;
      emitInvocation(
        resetForRedelivery(
          invocation,
          serverText("invocation.turnsAdded", { name: actor.username, turns, total: allowance }),
        ),
      );
      deliverMention(message, agent, true);
    }
  }

  function handleReport(
    socket: WebSocket,
    agent: Participant,
    report: Extract<ClientEvent, { type: "invocation.report" }>,
  ): void {
    let invocation = database.getInvocationFor(report.messageId, agent.id);
    const differentAttempt =
      report.attempt !== undefined && report.attempt !== (invocation?.attempts ?? 1);
    if (report.usageOnly || differentAttempt) {
      // 重连只补这一笔账。即使原任务已落定或有人点了重试，也不碰状态和当前会话。
      if (!invocation || !report.usageId || !report.usage) return;
      const updated = database.recordUsage(invocation, report.usage, undefined, {
        usageId: report.usageId,
        usageOnly: true,
      });
      send(socket, { type: "invocation.usage-recorded", usageId: report.usageId });
      if (updated !== invocation) broadcastAll({ type: "invocation.updated", invocation: updated });
      return;
    }
    if (!invocation) {
      // 功能上线前的旧消息或补拉到的提及：仅为本房间、确实 @ 了该 Agent 的消息补建记录
      const message = database.getMessage(report.messageId);
      if (
        !message ||
        message.roomId !== agent.roomId ||
        !message.mentions.some(
          (mention) => mention.toLocaleLowerCase() === agent.username.toLocaleLowerCase(),
        )
      ) {
        return;
      }
      invocation = database.createInvocation({ message, agent, status: "queued" }).invocation;
    }
    // 检出后断线时，带轮次的终态补报也能还原实际版本。
    if (report.gitHead && !invocation.gitHead && report.gitHead === invocation.gitHandoff?.sha) {
      invocation = database.updateInvocation(invocation.id, { gitHead: report.gitHead });
      emitInvocation(invocation);
    }
    if (report.contextSeq !== undefined) {
      inboxCursors.set(
        agent.id,
        Math.max(inboxCursors.get(agent.id, invocation.sessionId) ?? 0, report.contextSeq),
        invocation.sessionId,
      );
    }
    // 用量先记账，与调用后续状态如何落定无关：迟到或已停止的回合同样花了钱
    if (report.usage) {
      // 记账前先算好头像：记账后按名字查最近模型就已经是这一轮的了，比不出变化
      const avatarBefore = report.usage.model ? avatarOf(agent) : undefined;
      invocation = database.recordUsage(invocation, report.usage, undefined, report);
      if (report.usageId)
        send(socket, { type: "invocation.usage-recorded", usageId: report.usageId });
      emitInvocation(invocation);
      // 成员列表里的上下文和缓存：只认更新的一轮（迟到的旧用量不覆盖）
      const context = contextFromUsage(report.usage);
      const known = agentContexts.get(agent.id);
      let changed = false;
      if (context && (!known || Date.parse(context.at) >= Date.parse(known.at))) {
        agentContexts.set(agent.id, context);
        changed = true;
      }
      // 这一轮实际用的模型：换了才推，迟到的旧用量不覆盖
      if (report.usage.model) {
        const at = report.usage.lastRequestAt ?? new Date().toISOString();
        const previous = lastModelOf(agent);
        if (!previous || Date.parse(at) >= Date.parse(previous.at)) {
          const next: AgentLastModel = {
            id: report.usage.model,
            ...(report.usage.effort ? { effort: report.usage.effort } : {}),
            at,
          };
          agentModels.set(agent.id, next);
          if (previous?.id !== next.id || previous?.effort !== next.effort) changed = true;
        }
        // 「自动」头像按名字取最近用的模型：换了厂商时，它所在的每个房间都要换头像
        const named = latestModelNamed(agent.username);
        if (!named || Date.parse(at) >= Date.parse(named.at)) {
          modelsByName.set(agent.username.toLocaleLowerCase(), { id: report.usage.model, at });
        }
        if (avatarOf(agent) !== avatarBefore) {
          broadcastAppearance(agent.username);
          changed = false;
        }
      }
      if (changed) {
        broadcast(agent.roomId, { type: "presence.changed", participant: withAccess(agent) });
      }
    }
    // 这一轮已交付，等人回答期间重连补报仍确认收到，但不能再改写答复或结束等待。
    if (invocation.status === "waiting_human" && invocation.finishedAt) return;
    const now = new Date().toISOString();
    // 已经停下的（比如 Agent 不在线时取消了排队），它却说收到了、开工了：手上其实有这条，请它停下
    if (
      invocation.status === "cancelled" &&
      (report.status === "received" || report.status === "running")
    ) {
      const target = onlineAgent(invocation.roomId, invocation.agentName);
      if (target) send(target.socket, { type: "agent.cancel", messageId: invocation.messageId });
      return;
    }
    if (report.status === "received") {
      if (invocation.status !== "queued" || invocation.receivedAt) return;
      emitInvocation(
        database.updateInvocation(invocation.id, {
          receivedAt: now,
          detail: serverText("invocation.delivered"),
        }),
      );
      return;
    }
    if (report.status === "uncertain") {
      if (isTerminal(invocation)) return;
      // 停止中收到结果未知：Agent 这边的回合已经结束（Claude 只能确认主进程停了），不再占着「停止中」
      // 等 10 分钟超时；改为结果未知，照样不允许直接重试，要人核对后再决定
      const stopping = invocation.status === "cancelling";
      // 撤回并停止的：人已经在确认框里处理过，写明原因，不再算作「需要你处理」
      const recalledBy = stopping ? database.getMessage(invocation.messageId) : undefined;
      const recalled = Boolean(recalledBy?.deletedAt);
      emitInvocation(
        database.updateInvocation(invocation.id, {
          status: "timed_out",
          detail: stopping
            ? serverText(
                recalled ? "invocation.recalledStopUnconfirmed" : "invocation.stopUnconfirmedTools",
                {
                  reason: reportDetail(report, 380) ?? serverText("invocation.outcomeUnknown"),
                },
              )
            : (reportDetail(report) ?? serverText("invocation.unknownNoReplay")),
          progress: null,
        }),
      );
      if (recalled) {
        for (const dismissed of database.dismissInvocations(
          invocation.roomId,
          [invocation.id],
          recalledBy!.senderName,
        )) {
          emitInvocation(dismissed);
        }
      }
      return;
    }
    if (report.status === "running") {
      if (isTerminal(invocation)) return;
      // 人已收起的结果未知：不让迟到的进度、或 Agent 中断后自动恢复把它冲回执行中（最终结果照常落定）。
      // Server 自己标的「已被取代」（之后的任务做完了）不算：Agent 报了进度就说明它还在做，照常改回执行中
      if (invocation.status === "timed_out" && invocation.resolution?.kind === "dismissed") return;
      // Agent 收到停止，但这一轮还在处理同轮其它没停的消息（比如只撤回了其中一条）：这一轮没停下，
      // 不能一直显示「停止中」，如实改回执行中并写明原因；这一轮结束时 Agent 再把这条报成已停止
      if (invocation.status === "cancelling" && report.stopDeferred) {
        emitInvocation(
          database.updateInvocation(invocation.id, {
            status: "running",
            detail: reportDetail(report) ?? serverText("bridge.stopDeferred"),
            runtime: observeRuntime(invocation.runtime, report.runtimeEvent, now),
          }),
        );
        return;
      }
      // 停止未确认前、或提问后等人回答期间的进度和心跳只更新运行观测，不把调用冲回 running
      if (invocation.status === "cancelling" || invocation.status === "waiting_human") {
        emitInvocation(
          database.updateInvocation(invocation.id, {
            runtime: observeRuntime(invocation.runtime, report.runtimeEvent, now),
          }),
        );
        return;
      }
      emitInvocation(
        database.updateInvocation(invocation.id, {
          status: "running",
          receivedAt: invocation.receivedAt ?? now,
          startedAt: invocation.startedAt ?? now,
          progress: report.progress ?? invocation.progressText ?? invocation.progress ?? null,
          runtime: observeRuntime(invocation.runtime, report.runtimeEvent, now),
          detail: reportDetail(report) ?? null,
          failure: report.failure,
        }),
      );
      return;
    }
    if (isTerminal(invocation)) return;
    const reported = report.replyMessageId ? database.getMessage(report.replyMessageId) : undefined;
    const replyMessageId =
      reported && reported.roomId === agent.roomId && reported.sessionId === invocation.sessionId
        ? reported.id
        : undefined;
    // 提问后这一轮正常结束：保持等人回答，只记下回复与结束时间；失败或停止照常落定
    if (invocation.status === "waiting_human" && report.status === "completed") {
      emitInvocation(
        database.updateInvocation(invocation.id, {
          finishedAt: now,
          ...(replyMessageId ? { replyMessageId } : {}),
        }),
      );
      return;
    }
    if (
      report.status === "completed" &&
      askOnFinish(agent, invocation, replyMessageId ? reported : undefined)
    )
      return;
    const finished = database.updateInvocation(invocation.id, {
      status: invocation.status === "cancelling" ? "cancelled" : report.status,
      finishedAt: now,
      progress: null,
      detail:
        recalledDetail(invocation, report.status) ??
        reportDetail(report) ??
        terminalDetail(invocation, report.status),
      failure: report.failure,
      ...(replyMessageId ? { replyMessageId } : {}),
    });
    const cleaned =
      report.detailText?.key === "bridge.worktreeCleaned" && finished.status === "completed"
        ? worktrees.confirmedRemoval(agent, [
            invocation.id,
            ...database.workAncestors(invocation.id).map((item) => item.id),
          ])
        : undefined;
    emitInvocation(
      cleaned
        ? database.supersedeCompletedInvocation(
            invocation.id,
            serverText("bridge.worktreeCleaned", { path: cleaned.path }),
          )
        : finished,
    );
  }

  /** 撤回并停止的任务结束时写明原因，不显示成普通的失败或停止 */
  function recalledDetail(
    invocation: Invocation,
    status: Invocation["status"],
  ): ServerText | undefined {
    if (
      invocation.status !== "cancelling" ||
      !database.getMessage(invocation.messageId)?.deletedAt
    ) {
      return undefined;
    }
    return status === "cancelled" ? serverText("invocation.recalledStopped") : undefined;
  }

  function terminalDetail(invocation: Invocation, status: Invocation["status"]): ServerText | null {
    if (invocation.status === "cancelling") {
      return status === "cancelled"
        ? serverText("invocation.stopConfirmed", { agent: invocation.agentName })
        : serverText("invocation.endedBeforeStop");
    }
    return invocation.status === "timed_out" ? serverText("invocation.lateResult") : null;
  }

  // 同上：睡眠醒来后的第一轮扫描不把「执行中」判成超时（睡着的那段时间 Agent 不可能报进度），
  // 宽限一个超时周期让它重新连上、报心跳；真卡住的，宽限过后照常判超时
  // 两轮扫描间隔超过三个周期才算睡过；至少一分钟，扫描周期很短时（测试里 20ms）
  // 机器繁忙导致的事件循环卡顿（几十到几百毫秒）不会被误当成睡眠而跳过超时判定
  const sweepIntervalMs = options.invocationSweepMs ?? 30_000;
  const sleepGapMs = Math.max(sweepIntervalMs * 3, 60_000);
  let lastSweepAt = Date.now();
  let staleGraceUntil = 0;
  /**
   * Server 主动结束了本机 Agent 的进程（停止、重启、删除、Server 自己停下；交接不算）：它手上没做完的调用
   * 不会再有结果。立即写明原因标为已中断（可重试），不等 10 分钟判「结果未知」，也不建故障单；
   * 停止中的就是停下了；提问后本轮还没结束的保留提问，只记下这一轮已结束
   */
  function interruptEndedAgent(name: string, reason: LocalAgentEndReason): void {
    const text = serverText(
      reason === "stopped"
        ? "invocation.interruptedAgentStopped"
        : reason === "restarted"
          ? "invocation.interruptedAgentRestarted"
          : reason === "removed"
            ? "invocation.interruptedAgentRemoved"
            : "invocation.interruptedServerStopped",
    );
    const finishedAt = new Date(options.now?.() ?? Date.now()).toISOString();
    for (const invocation of database.listExecutingInvocationsNamed(name)) {
      if (invocation.status === "waiting_human") {
        emitInvocation(database.updateInvocation(invocation.id, { finishedAt, progress: null }));
        continue;
      }
      emitInvocation(
        database.updateInvocation(invocation.id, {
          status: invocation.status === "cancelling" ? "cancelled" : "failed",
          detail: text,
          progress: null,
          finishedAt,
        }),
      );
    }
  }

  function sweepStaleInvocations(): void {
    const sweptAt = Date.now();
    if (sweptAt - lastSweepAt > sleepGapMs) staleGraceUntil = sweptAt + 2 * 60_000;
    lastSweepAt = sweptAt;
    void incidentDesk.sweep().catch((error: unknown) => {
      app.log.warn({ err: error }, "incident sweep failed");
    });
    // 服务重启前没来得及发出、或因限流暂时失败的回执，在这里补发
    for (const invocation of database.listPendingContinuations())
      deliverContinuation(invocation.id);
    runSchedules();
    // 停止请求长时间没有确认（Agent 已离开、进程丢失）：不再显示「停止中」占着 Agent，改为结果未知。
    // Agent 之后若补报结果，照常按迟到的结果处理
    for (const invocation of database.listStaleCancelling(options.now?.() ?? Date.now())) {
      emitInvocation(
        database.updateInvocation(invocation.id, {
          status: "timed_out",
          detail: serverText("invocation.stopUnconfirmed", {
            minutes: Math.round(LIMITS.invocationStaleMs / 60_000),
          }),
          progress: null,
        }),
      );
    }
    supersedeStale();
    for (const invocation of database.listStaleInvocations(options.now?.() ?? Date.now())) {
      if (invocation.status === "running") {
        if (sweptAt < staleGraceUntil) continue;
        emitInvocation(
          database.updateInvocation(invocation.id, {
            status: "timed_out",
            detail: serverText("invocation.stale", {
              minutes: Math.round(LIMITS.invocationStaleMs / 60_000),
            }),
          }),
        );
        continue;
      }
      // 只有 Agent 在线却迟迟不确认才算异常；离线时排队等待它上线是正常的
      if (!onlineAgent(invocation.roomId, invocation.agentName)) continue;
      // 从没确认收到 = 一定还没开工，重新派发是安全的：先补发一次（连接抖动、事件丢失都能接上），
      // 补发后仍不确认才判为结果未知
      const message = database.getMessage(invocation.messageId);
      const agent = database.getParticipant(invocation.agentId);
      if (invocation.detailText?.key !== "invocation.redelivered" && message && agent) {
        emitInvocation(
          database.updateInvocation(invocation.id, {
            detail: serverText("invocation.redelivered"),
          }),
        );
        deliverMention(message, agent);
        continue;
      }
      emitInvocation(
        database.updateInvocation(invocation.id, {
          status: "timed_out",
          detail: serverText("invocation.unacknowledged"),
        }),
      );
    }
  }

  /**
   * Hive MCP 是无状态的，未读游标按 Agent 身份落库：放内存的话服务一重启就丢，
   * 下次调用会把游标重置到最新，重启前后那段消息 Agent 就再也收不到了
   */
  const inboxCursors = {
    get: (agentId: string, sessionId?: string) => database.getInboxCursor(agentId, sessionId),
    set: (agentId: string, seq: number, sessionId?: string) =>
      database.setInboxCursor(agentId, seq, sessionId),
  };

  function takeInbox(agent: Participant, sessionId?: string): InboxDigest | undefined {
    const scope = sessionId ?? "main";
    const cursor = inboxCursors.get(agent.id, sessionId);
    if (cursor === undefined) {
      inboxCursors.set(agent.id, database.latestSeq(agent.roomId, scope), sessionId);
      return undefined;
    }
    const fresh = database
      .getMessages(
        agent.roomId,
        Math.max(cursor, database.currentTopicSeq(agent.roomId, scope) - 1),
        200,
        scope,
      )
      .filter((message) => !message.deletedAt && message.senderId !== agent.id);
    const latest = database.latestSeq(agent.roomId, scope);
    if (fresh.length === 0) {
      inboxCursors.set(agent.id, Math.max(cursor, latest), sessionId);
      return undefined;
    }
    // 飞书群刷屏时不让闲聊挤掉 @ 了它的消息：不是闲聊的先列，闲聊只附最近几条
    const picked = pickInbox(fresh)!;
    inboxCursors.set(agent.id, picked.cursorSeq, sessionId);
    const name = agent.username.toLocaleLowerCase();
    return {
      messages: picked.messages.map((message) => {
        const page = readMessageContent(message, 0, 500);
        return {
          seq: message.seq,
          id: message.id,
          // 飞书群里没 @ 机器人、只同步进房间的闲聊：标出来，免得当成在找这个 Agent；
          // 群里别的机器人发的也只同步（@ 了 Hive 的机器人也不派活），写明是机器人
          sender: message.via?.bot
            ? message.via.passive
              ? `${message.senderName}·飞书群里别的机器人的发言，只同步、不派活`
              : `${message.senderName}·飞书群里别的机器人在接 Agent 在群里 @ 它的话，不是人`
            : message.via?.passive
              ? `${message.senderName}·飞书群里的发言，没有 @ 机器人`
              : message.kind === "mail"
                ? `${message.senderName}·${mailNoticeNote(message.senderName)}`
                : message.senderName,
          senderType: message.senderType,
          content: page.content + (page.nextOffset !== null ? "…" : ""),
          ...(page.nextOffset !== null
            ? { totalLength: page.totalLength, nextOffset: page.nextOffset }
            : {}),
          mentionsYou: message.mentions.some((mention) => mention.toLocaleLowerCase() === name),
        };
      }),
      remaining: picked.remaining,
      ...(picked.omittedChatter ? { omittedChatter: picked.omittedChatter } : {}),
    };
  }

  // 发布要等待本机 Git 和用户确认。消息尚未落库时，同一个幂等键也只能发起一次发布。
  const pendingGitDelegations = new Map<
    string,
    { signature: string; result: ReturnType<typeof delegate> }
  >();
  async function invokeOnce(
    requester: Participant,
    input: Parameters<typeof delegate>[1],
    sessionScope?: string,
  ) {
    const key = JSON.stringify([requester.id, input.clientMessageId]);
    const pending = pendingGitDelegations.get(key);
    if (!input.gitProject && !pending) return delegate(requester, input, sessionScope);
    const signature = JSON.stringify([input.gitProject, input.agent, input.task]);
    if (pending) {
      if (pending.signature !== signature)
        throw new HiveError("GIT_HANDOFF_CONFLICT", "此幂等键正在用于另一项委派。");
      return pending.result;
    }
    const result = delegate(requester, input, sessionScope);
    pendingGitDelegations.set(key, { signature, result });
    try {
      return await result;
    } finally {
      pendingGitDelegations.delete(key);
    }
  }

  /**
   * hive_invoke：以当前执行中的调用为上游发出委派消息，并为被委派方的调用登记待回执。
   * 委派消息不推进调用方自己的调用——它只是中间动作，最终答复仍由调用方给出。
   */
  async function delegate(
    requester: Participant,
    input: { agent: string; task: string; clientMessageId: string; gitProject?: string },
    sessionScope?: string,
  ) {
    const target = database.findParticipant(requester.roomId, input.agent.replace(/^@/, ""));
    if (!target || target.type !== "agent" || target.roomBlocked) {
      throw new HiveError(
        "AGENT_NOT_FOUND",
        serverText("error.delegation.agentNotFound", { agent: input.agent }),
      );
    }
    if (target.id === requester.id) {
      throw new HiveError("SELF_DELEGATION", serverText("error.delegation.self"));
    }
    const parent = inferExecutingParent(requester, undefined, sessionScope);
    const parentInvocation = parent
      ? database.getInvocationFor(parent.id, requester.id)
      : undefined;
    if (parentInvocation) {
      // 只有仍在进行的上游才可能在等结果；结果未知（timed_out）的委派回执已经送出，
      // 对方不再等这条链，算进来会把重新委派误判成相互等待
      const waiting = [parentInvocation, ...database.invocationAncestors(parentInvocation.id)].find(
        (invocation) =>
          invocation.agentId === target.id &&
          !isTerminal(invocation) &&
          invocation.status !== "timed_out",
      );
      if (waiting) {
        throw new HiveError(
          "DELEGATION_CYCLE",
          serverText("error.delegation.cycle", { agent: target.username }),
        );
      }
    }
    const name = target.username.toLocaleLowerCase();
    const mentions = parseMentions(input.task);
    const content = mentions.some((mention) => mention.toLocaleLowerCase() === name)
      ? input.task
      : `@${target.username} ${input.task}`;
    const existing = database.findMessageByClientId(requester.id, input.clientMessageId);
    if (existing && parent && existing.sessionId !== parent.sessionId)
      throw new HiveError("SESSION_MISMATCH", serverText("error.request.invalid"));
    let gitHandoff = existing?.gitHandoff;
    if (
      existing &&
      (input.gitProject || gitHandoff) &&
      (gitHandoff?.project !== input.gitProject ||
        existing.content !== content ||
        existing.parentMessageId !== parent?.id ||
        !database.getInvocationFor(existing.id, target.id))
    )
      throw new HiveError("GIT_HANDOFF_CONFLICT", "此幂等键已用于另一项委派。");
    const project = input.gitProject;
    if (project && !existing) {
      const sender = onlineAgent(requester.roomId, requester.username);
      const receiver = onlineAgent(requester.roomId, target.username);
      if (
        !parent ||
        sender?.participant?.id !== requester.id ||
        sender.gitProject !== project ||
        receiver?.participant?.id !== target.id ||
        receiver.gitProject !== project
      )
        throw new HiveError(
          "GIT_UNAVAILABLE",
          "Git 交接需要正在执行的任务，双方须在线并在本机授权同一项目。",
        );
      if (mentions.some((m) => m.toLocaleLowerCase() !== name))
        throw new HiveError("GIT_TARGET", "一次 Git 交接只能 @ 被委派的 Agent。");
      const result = await gitRequests.request(sender, (requestId) =>
        send(sender.socket, {
          type: "git.publish",
          requestId,
          messageId: parent.id,
          project,
          taskId: input.clientMessageId,
        }),
      );
      if (result.handoff?.project !== project)
        throw new HiveError(
          "GIT_PUBLISH_FAILED",
          result.error || "Git 发布失败，请检查本机项目授权。",
        );
      if (
        inferExecutingParent(requester, undefined, sessionScope)?.id !== parent.id ||
        onlineAgent(requester.roomId, target.username) !== receiver ||
        onlineAgent(requester.roomId, requester.username) !== sender
      )
        throw new HiveError("GIT_DISCONNECTED", "交接期间任务或连接已变更，请重新委派。");
      if (database.findMessageByClientId(requester.id, input.clientMessageId))
        throw new HiveError("GIT_HANDOFF_CONFLICT", "发布期间此幂等键已用于其他消息。");
      gitHandoff = result.handoff;
    }
    const { message } = createAndDispatchMessage(
      requester,
      {
        content,
        clientMessageId: input.clientMessageId,
        ...(parent ? { parentMessageId: parent.id } : {}),
        kind: "delegation",
        ...(gitHandoff ? { gitHandoff } : {}),
      },
      { inferredParent: true, delegateTo: target.id },
    );
    const invocation = database.getInvocationFor(message.id, target.id);
    if (!invocation) {
      throw new HiveError("DELEGATION_FAILED", serverText("error.delegation.noInvocation"));
    }
    const connection = onlineAgent(requester.roomId, target.username);
    return {
      invocation,
      message,
      targetOnline: Boolean(connection),
      targetBusy: connection?.participant?.status === "busy",
      targetState: describeForAgent(invocation),
    };
  }

  /** 子任务现在为什么是这个状态（离线、排在谁后面、多久没进展），给委派方的一句话 */
  function invocationState(invocation: Invocation) {
    return explainInvocationState({
      invocation,
      agentOnline: Boolean(onlineAgent(invocation.roomId, invocation.agentName)),
      others: database.listOpenInvocationsForAgent(invocation.agentId),
      now: clock(),
    });
  }

  function describeForAgent(invocation: Invocation): string {
    return formatInvocationStateForAgent(invocationState(invocation), invocation.agentName);
  }

  /**
   * hive_wait：轮询调用状态直到结束、被拦下或窗口用完。
   * 调用方亲自拿到了结果，就把回执标成已取走，避免同一结果再唤醒它一次。
   */
  async function waitForInvocation(
    caller: Participant,
    input: { invocationId: string; timeoutMs: number; signal: AbortSignal },
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + input.timeoutMs;
    const id = input.invocationId;
    // 不让别的会话的等待占用回执或带回其它会话的结果。
    const target = database.getInvocation(id);
    if (!target || target.roomId !== caller.roomId || target.sessionId !== sessionId)
      throw new HiveError("INVOCATION_NOT_FOUND", serverText("error.invocation.notInRoom"));
    activeWaits.set(id, (activeWaits.get(id) ?? 0) + 1);
    try {
      return await pollInvocation(caller, input, deadline);
    } finally {
      const remaining = (activeWaits.get(id) ?? 1) - 1;
      if (remaining > 0) activeWaits.set(id, remaining);
      else activeWaits.delete(id);
      // 等待中途被取消、或结束时没能取走结果：照常回执，不能让结果丢在半路
      if (remaining <= 0) deliverContinuation(id);
    }
  }

  async function pollInvocation(
    caller: Participant,
    input: { invocationId: string; signal: AbortSignal },
    deadline: number,
  ): Promise<Record<string, unknown>> {
    for (;;) {
      const invocation = database.getInvocation(input.invocationId);
      if (!invocation || invocation.roomId !== caller.roomId) {
        throw new HiveError("INVOCATION_NOT_FOUND", serverText("error.invocation.notInRoom"));
      }
      const summary = {
        ...(invocation.gitHandoff
          ? { gitHandoff: invocation.gitHandoff, gitHead: invocation.gitHead }
          : {}),
        invocationId: invocation.id,
        agent: invocation.agentName,
        status: invocation.status,
        ...(invocation.detail ? { detail: invocation.detail } : {}),
      };
      if (invocation.status === "waiting_human") {
        return {
          ...summary,
          done: false,
          needsHuman: true,
          note: "子任务在等人回答，人回复后它会继续，结果照常回执给你；不需要等，也不要替人回答。",
        };
      }
      if (invocation.status === "blocked") {
        return {
          ...summary,
          done: false,
          needsHuman: true,
          ...(invocation.blockReason ? { blockReason: invocation.blockReason } : {}),
          note: "子任务被预算拦下，需要人在页面上点「继续」；放行后结果仍会回执给你。不要换个方式绕开。",
        };
      }
      if (CONTINUATION_READY_STATUSES.includes(invocation.status)) {
        if (
          invocation.requesterId === caller.id &&
          database.claimContinuation(invocation.id, "consumed")
        ) {
          emitInvocation(database.getInvocation(invocation.id)!);
        }
        const reply = invocation.replyMessageId
          ? database.getMessage(invocation.replyMessageId)
          : undefined;
        return {
          ...summary,
          done: true,
          ...(invocation.status === "timed_out"
            ? { note: "结果未知：子任务超时没有进展，不代表失败。" }
            : {}),
          ...(reply && !reply.deletedAt
            ? { reply: { seq: reply.seq, id: reply.id, content: reply.content } }
            : {}),
        };
      }
      // 派出后迟迟没开始（离线、排在别的任务后面、没确认收到）：不陪着干等，马上告诉委派方原因
      if (invocation.status === "queued") {
        const state = invocationState(invocation);
        if (state.stalled) {
          return {
            ...summary,
            done: false,
            stalled: true,
            state: state.code,
            note: `${formatInvocationStateForAgent(state, invocation.agentName)}结束后照常回执给你；不需要继续等。`,
          };
        }
      }
      if (Date.now() >= deadline || input.signal.aborted) {
        return {
          ...summary,
          done: false,
          state: describeForAgent(invocation),
          note: "等待窗口已用完，子任务仍在进行；这不是失败，结束后会自动回执给你。",
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  /* ---------- 外部 IM：房主扫码把飞书 / 个人微信接进房间 ---------- */

  // 私聊消息的智能分配：本机 Claude Code 的最小档模型判断进哪个房间（沙箱预览不起子进程）
  const imRoomGuesser =
    options.imRoomGuesser === false || sandbox
      ? undefined
      : (options.imRoomGuesser ??
        (options.agentClis
          ? claudeRoomGuesser({
              locate: claudeLocator({ loginPath: () => options.agentClis!.loginPath() }),
              onError: (reason) => app.log.info({ reason }, "im auto-route model call failed"),
            })
          : undefined));
  /**
   * IM、邮箱中枢的日志：交来的多半是平台 SDK、收发信库原样抛的错误对象，先转成一句话再写（log-safety.ts）。
   * 原样交给 pino 时，飞书的 axios 错误会把带 token 的请求头整个写进日志，普通 Error 又只写出 {}
   */
  const logHubIssue = (message: string, detail?: unknown) =>
    app.log.warn({ detail: safeLogDetail(detail) }, message);
  const imHub = new ImHub({
    attachmentSpace,
    requestWorktreeCleanup: (batchId, ownerName) => {
      const accepted = worktrees.requestCleanup(batchId, ownerName);
      if (accepted)
        void worktrees
          .scan()
          .catch((error) => app.log.warn({ err: error }, "worktree cleanup failed"));
      return accepted;
    },
    store: imStore,
    drivers: sandbox ? {} : (options.imDrivers ?? {}),
    getRoom: (roomId) => database.getRoom(roomId),
    listRoomNames: () => database.listRoomNames(),
    listSessions: (roomId) => database.listSessionNames(roomId),
    hasSession: (roomId, otherThan) => database.hasActiveSession(roomId, otherThan),
    getSession: (roomId, id) => {
      const session = database.session(roomId, id);
      return session && { title: session.title, archived: !!session.archived };
    },
    createSession: (owner, title) => {
      const room = database.getRoom(owner.roomId);
      if (!room || room.archivedAt)
        throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFoundOrArchived"));
      const id = database.createSession(room.id, title);
      broadcastAll({ type: "rooms.changed", room: withBranch(room) });
      return id;
    },
    findParticipant: (roomId, username) => database.findParticipant(roomId, username),
    // 有过访客会话（含已到期、被移除的）就是访客，不是房主本人
    isGuest: (participant) =>
      access.latestSessionFor(participant.roomId, participant.username)?.kind === participant.type,
    getMessage: (id) => database.getMessage(id),
    getInvocation: (id) => database.getInvocation(id),
    invocationAncestors: (id) => database.invocationAncestors(id),
    post: (owner, input) => createAndDispatchMessage(owner, input).message,
    recall: (owner, messageId) => {
      recallMessage(owner, messageId, true);
    },
    recentMessages: (roomId, limit) => database.getRecentMessages(roomId, limit),
    ...(imRoomGuesser ? { guessRoom: imRoomGuesser } : {}),
    ...(options.imRoomGuessTimeoutMs ? { guessTimeoutMs: options.imRoomGuessTimeoutMs } : {}),
    choose: (owner, questionMessageId, selected, clientMessageId, other) =>
      submitAnswer(owner, {
        type: "question.answer",
        questionMessageId,
        selected,
        clientMessageId,
        ...(other ? { other } : {}),
      }).message,
    retry: (owner, invocationId) => retryInvocation(owner, invocationId),
    cancel: (owner, invocationId) => cancelInvocation(owner, invocationId),
    dismiss: (owner, invocationId) => {
      for (const invocation of database.dismissInvocations(
        owner.roomId,
        [invocationId],
        owner.username,
      )) {
        broadcastAll({ type: "invocation.updated", invocation });
        imHub.onInvocationUpdated(invocation);
      }
    },
    extendBudget: (owner, turns) => extendBudget(owner, turns),
    invocationsFor: (messageId) => database.invocationsForMessage(messageId),
    participants: (roomId) => {
      const statusOrder = { busy: 0, online: 1, offline: 2 } as const;
      return participantsOf(roomId).sort((left, right) => {
        const statusDifference = statusOrder[left.status] - statusOrder[right.status];
        if (statusDifference !== 0) return statusDifference;
        const leftName = left.username.toLocaleLowerCase();
        const rightName = right.username.toLocaleLowerCase();
        return leftName < rightName ? -1 : leftName > rightName ? 1 : 0;
      });
    },
    roomTasks: (roomId) => {
      const invocations = database.listInvocations(roomId);
      return {
        running: invocations.filter((item) =>
          ["queued", "running", "cancelling"].includes(item.status),
        ).length,
        waiting: invocations.filter((item) => item.status === "waiting_human").length,
      };
    },
    readAttachment: async (id) => {
      const item = attachments.get(id);
      if (!item || item.revokedAt) return undefined;
      return {
        name: item.name,
        mime: item.mime,
        kind: item.kind,
        data: await userFsPromises.readFile(item.filePath),
      };
    },
    // IM 收到的文件存成房主（本机管理员）的待发附件，随这条消息一起认领。
    // 存不下的（房间附件满了、超过一条消息的件数和总量）跳过并交回原因，存下了几个就带几个：
    // 一张图存不下不能连文字一起丢
    saveFiles: async (owner, files, guest) => {
      const ids: string[] = [];
      const failed: Array<{ index: number; error: unknown }> = [];
      let total = 0;
      for (const [index, file] of files.entries()) {
        if (ids.length >= LIMITS.maxAttachmentsPerMessage) {
          failed.push({
            index,
            error: new HiveError("TOO_MANY_ATTACHMENTS", serverText("error.attachment.tooMany")),
          });
          continue;
        }
        if (total + file.data.length > LIMITS.maxMessageAttachmentBytes) {
          failed.push({
            index,
            error: new HiveError(
              "ATTACHMENTS_TOO_LARGE",
              serverText("error.attachment.totalTooLarge"),
            ),
          });
          continue;
        }
        try {
          const stored = await attachments.save({
            roomId: owner.roomId,
            uploader: "admin",
            guest,
            name: file.name,
            stream: Readable.from(file.data),
            truncated: () => false,
          });
          ids.push(stored.id);
          total += stored.size;
        } catch (error) {
          app.log.warn({ err: error, roomId: owner.roomId }, "im file not saved");
          failed.push({ index, error });
        }
      }
      return {
        ...(ids.length
          ? {
              attachments: attachments.claim(ids, { roomId: owner.roomId, uploader: "admin" }),
              onInsert: (messageId: string) => attachments.bind(ids, messageId),
            }
          : {}),
        ...(failed.length ? { failed } : {}),
      };
    },
    waitingQuestionIds: () => [...database.waitingQuestionIds(), ...approvalByQuestion.keys()],
    isWaiting: (questionId) =>
      Boolean(
        waitingForQuestion(database.getMessage(questionId)) || approvalByQuestion.has(questionId),
      ),
    webUrl: (roomId, query) => {
      const base = webBase();
      const search = new URLSearchParams(query).toString();
      return base ? `${base}/${search ? `?${search}` : ""}#${roomId}` : undefined;
    },
    // 卡片按钮：带 24 小时有效的登录票，手机上点开直接以房主身份进入；query 比如直接打开某封邮件
    loginUrl: (connectionId, roomId, query) => {
      const base = webBase();
      const search = new URLSearchParams({
        login: ownerDevices.createImTicket(connectionId),
        ...query,
      }).toString();
      return base ? `${base}/?${search}#${roomId}` : undefined;
    },
    onConnectionsChanged: () => scheduleKeepAwake(),
    onConnected: () => telemetry?.feature("im_connect"),
    // 一个飞书群对应一个房间：自动建房、群改名、群成员的访客身份
    // 房主是自己 Hive 里每个房间的成员：旧版本里 Agent 建的、没把房主加成成员的房间，连上时补成离线成员
    ensureOwnerRooms: (ownerName) => {
      for (const room of database.listRooms(false)) relayOwnerIn(room.id, ownerName);
    },
    createRoom: ({ id, name, ownerName }) => {
      const room = database.createRoom({ id, name, createdBy: ownerName });
      telemetry?.feature("room_create");
      // 房主还没在网页里进过这个房间：先把房主加成成员（离线），群里的消息才能以房主身份发进来
      const owner = database.upsertParticipant({ roomId: id, username: ownerName, type: "human" });
      database.setParticipantStatus(owner.id, "offline");
      broadcastAll({ type: "rooms.changed", room: withBranch(room) });
      return room;
    },
    renameRoom: (roomId, name) => {
      const room = database.updateRoom(roomId, { name });
      broadcastAll({ type: "rooms.changed", room: withBranch(room) });
    },
    ensureGuest: (roomId, username) => {
      const existing = database.findParticipant(roomId, username);
      const session = access.latestSessionFor(roomId, username);
      // 同名的是房主或网页里的真人成员（没有访客会话）：不能顶替
      if (existing && (existing.type !== "human" || session?.kind !== "human")) return undefined;
      if (session && access.resolve(session, clock()).state !== "active") return undefined;
      if (!session) access.createExternalSession(roomId, username);
      if (existing) return existing;
      const created = database.upsertParticipant({ roomId, username, type: "human" });
      const participant = database.setParticipantStatus(created.id, "offline");
      broadcast(roomId, { type: "presence.changed", participant: withAccess(participant) });
      broadcastRoomActivity(roomId);
      return participant;
    },
    onRoomGroupsChanged: (roomId) => {
      const room = database.getRoom(roomId);
      if (room) broadcastAll({ type: "rooms.changed", room: withBranch(room) });
    },
    audit: (action, detail) => app.log.info({ imAudit: { action, ...detail } }, "im audit"),
    log: logHubIssue,
    ...(options.now ? { now: options.now } : {}),
  });

  /** 首次使用引导按 Hive 记：房主关过，或已经接过 Agent / 配过飞书微信连接，就不再弹（见 onboarding.ts） */
  const onboarding = new Onboarding({
    database,
    hasImConnections: () => imHub.listAll().length > 0,
  });
  /** 界面导览房主看过哪几段：按 Hive 记，换设备不再自动出（见 tours.ts） */
  const tours = new Tours(database);
  /** 更新后右下角的「已更新到 x」卡片房主这边出不出：按 Hive 记，第一次用不出（见 whats-new.ts）；沙箱不出 */
  const whatsNew = sandbox
    ? undefined
    : new WhatsNew({ database, version: feedback?.version, onboarding: () => onboarding.state() });

  /* ---------- 邮箱连接器：Agent 读邮件、代发邮件，新邮件提醒房主 ---------- */

  const mailClients = options.mail?.clients ?? realMailClients;
  const mailHub = new MailHub({
    store: mailStore,
    clients: {
      imap: (server) => mailClients.imap(server),
      smtp: (server) => mailClients.smtp(server),
      // 收信、发信也按「网络代理」走：每次连接时现算，改了设置、开关了代理软件下一次连接就用上
      proxyFor: (host, port) => {
        const target = serverProxy();
        return target.url && !hostBypassesProxy(host, port, target.noProxy)
          ? target.url
          : undefined;
      },
    },
    disabled: sandbox || !options.mail,
    getRoom: (roomId) => database.getRoom(roomId),
    findParticipant: (roomId, username) => database.findParticipant(roomId, username),
    isGuest: (participant) => Boolean(guestSessionOf(participant)),
    postNotice: (owner, text, mail, clientMessageId) => {
      createAndDispatchMessage(owner, {
        content: zhText(text),
        text,
        mail,
        clientMessageId,
        kind: "mail",
      });
    },
    pushToOwner: (ownerName, room, mail) => imHub.notifyOwnerMail(ownerName, room, mail),
    log: logHubIssue,
  });
  networkProxy?.onChange(() => mailHub.reconnectAll());

  const mailErrorStatus: Record<string, number> = {
    MAIL_DISABLED: 400,
    MAIL_NOT_FOUND: 404,
    // 看全文、改标记：信已经不在收件箱里了 / 收件箱重建过 / 连不上邮箱服务器
    MAIL_MESSAGE_NOT_FOUND: 404,
    MAIL_MESSAGE_MOVED: 410,
    MAIL_FAILED: 502,
    // 整批改已读：这个邮箱正在改 / 没有可撤销的 / 要撤的那次已经不是最近一次了
    MAIL_BUSY: 409,
    MAIL_NOTHING_TO_UNDO: 409,
    MAIL_UNDO_CHANGED: 409,
    MAIL_WRONG_PROVIDER: 400,
    MAIL_LOGIN_FAILED: 400,
    NOT_A_MEMBER: 400,
    ROOM_NOT_FOUND: 404,
  };

  function mailError(
    reply: { code: (status: number) => { send: (body: unknown) => unknown } },
    error: unknown,
  ) {
    if (error instanceof HiveError && mailErrorStatus[error.code]) {
      return reply.code(mailErrorStatus[error.code]!).send(hiveErrorBody(error));
    }
    throw error;
  }

  app.get("/api/github/connections", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    return {
      enabled: !sandbox,
      supportsRoomChanges: !sandbox,
      connections: sandbox ? [] : github.list(),
    };
  });

  app.post("/api/github/connections", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const body = connectGithubSchema.safeParse(request.body);
    if (sandbox || !body.success)
      return reply.code(400).send(errorText(serverText("error.request.invalid")));
    try {
      return reply.code(201).send(await github.connect(body.data.repository, body.data.rooms));
    } catch (error) {
      if (error instanceof HiveError)
        return reply
          .code(error.code === "GITHUB_UNAVAILABLE" ? 422 : 409)
          .send(hiveErrorBody(error));
      throw error;
    }
  });

  app.route<{ Params: { id: string } }>({
    method: ["PATCH", "DELETE"],
    url: "/api/github/connections/:id",
    handler: async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const body =
        request.method === "DELETE" ? null : updateGithubConnectionSchema.safeParse(request.body);
      if (sandbox || (body && !body.success))
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      try {
        if (body) return { ok: true, rooms: github.patch(request.params.id, body.data) };
        github.update(request.params.id, null);
        return { ok: true };
      } catch (error) {
        if (error instanceof HiveError) return reply.code(409).send(hiveErrorBody(error));
        throw error;
      }
    },
  });

  /** 房主的全部邮箱连接（不分房间：每个绑定一个房间） */
  app.get("/api/mail", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    return { enabled: mailHub.enabled, mailboxes: mailHub.list() };
  });

  /** 在这个房间接一个邮箱：先真的登录收信、发信，成功才保存 */
  app.post<{ Params: { roomId: string } }>("/api/rooms/:roomId/mail", async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    if (!adminOnly(request, reply)) return reply;
    const body = connectMailboxRequestSchema.safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    try {
      return reply.code(201).send(await mailHub.connect(params.data.roomId, body.data));
    } catch (error) {
      return mailError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/mail/:id", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const body = updateMailboxRequestSchema.safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    try {
      return mailHub.update(request.params.id, {
        ...(body.data.roomId ? { roomId: body.data.roomId } : {}),
        ...(body.data.notify ? { notify: body.data.notify } : {}),
        ...(body.data.rooms ? { rooms: body.data.rooms } : {}),
        ...(body.data.allRooms !== undefined ? { allRooms: body.data.allRooms } : {}),
      });
    } catch (error) {
      return mailError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/mail/:id/reconnect", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    try {
      return await mailHub.reconnect(request.params.id);
    } catch (error) {
      return mailError(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>("/api/mail/:id", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    try {
      await mailHub.remove(request.params.id);
      return { ok: true };
    } catch (error) {
      return mailError(reply, error);
    }
  });

  /*
   * 网页看全文、标已读 / 星标：只给房主（和别的邮箱接口一样 adminOnly），访客看到的邮件卡片照旧。
   * 看全文、查标记、下载附件都是只读连接（EXAMINE + BODY.PEEK），不会顺手把邮件标成已读；
   * 「打开就算读过」由网页在打开后另外调一次改标记。validity 是提醒里记下的 UIDVALIDITY
   */
  const mailMessageParams = z.object({ id: z.string().uuid(), uid: mailUidSchema });
  const mailValidityQuery = z.object({ validity: mailValiditySchema.optional() });

  function mailTarget(
    request: { params: unknown; query: unknown },
    reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  ) {
    const params = mailMessageParams.safeParse(request.params);
    const query = mailValidityQuery.safeParse(request.query);
    if (!params.success || !query.success) {
      reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      return undefined;
    }
    if (!mailHub.enabled) {
      reply
        .code(400)
        .send({ ...errorText(serverText("error.mail.disabled")), code: "MAIL_DISABLED" });
      return undefined;
    }
    return { mailboxId: params.data.id, uid: params.data.uid, validity: query.data.validity };
  }

  app.get<{ Params: { id: string; uid: string } }>(
    "/api/mail/:id/messages/:uid",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const target = mailTarget(request, reply);
      if (!target) return reply;
      try {
        const view = await mailHub.message(mailHub.get(target.mailboxId), {
          id: target.uid,
          validity: target.validity,
        });
        reply.header("Cache-Control", "private, no-store");
        return view;
      } catch (error) {
        return mailError(reply, error);
      }
    },
  );

  /** 下载一个附件：一律当下载（octet-stream + attachment + CSP sandbox），不在网页的源里打开外面来的文件 */
  app.get<{ Params: { id: string; uid: string; index: string } }>(
    "/api/mail/:id/messages/:uid/attachments/:index",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const target = mailTarget(request, reply);
      if (!target) return reply;
      const index = z.coerce.number().int().min(0).max(10_000).safeParse(request.params.index);
      if (!index.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        const file = await mailHub.attachment(mailHub.get(target.mailboxId), {
          id: target.uid,
          index: index.data,
          validity: target.validity,
        });
        return reply
          .header("Content-Type", "application/octet-stream")
          .header("Content-Length", String(file.content.length))
          .header(
            "Content-Disposition",
            `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
          )
          .header("X-Content-Type-Options", "nosniff")
          .header("Content-Security-Policy", "default-src 'none'; sandbox")
          .header("Cache-Control", "private, no-store")
          .send(file.content);
      } catch (error) {
        return mailError(reply, error);
      }
    },
  );

  /** 改已读 / 星标：真的写回邮箱服务器（STORE \Seen、\Flagged），返回改完后服务器上的样子 */
  app.post<{ Params: { id: string; uid: string } }>(
    "/api/mail/:id/messages/:uid/flags",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const params = mailMessageParams.safeParse(request.params);
      const body = setMailFlagsRequestSchema.safeParse(request.body);
      if (!params.success || !body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      if (!mailHub.enabled)
        return reply
          .code(400)
          .send({ ...errorText(serverText("error.mail.disabled")), code: "MAIL_DISABLED" });
      try {
        return await mailHub.setFlags(mailHub.get(params.data.id), {
          id: params.data.uid,
          ...body.data,
        });
      } catch (error) {
        return mailError(reply, error);
      }
    },
  );

  /** 几封邮件现在的已读、星标：网页打开卡片时查一次，以服务器上的为准；不在收件箱里的是 null */
  app.get<{ Params: { id: string }; Querystring: { ids?: string; validity?: string } }>(
    "/api/mail/:id/flags",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const id = z.string().uuid().safeParse(request.params.id);
      const query = z
        .object({
          ids: z
            .string()
            .transform((value) => value.split(",").filter(Boolean))
            .pipe(z.array(mailUidSchema).min(1).max(MAIL_FLAGS_MAX_IDS)),
          validity: mailValiditySchema.optional(),
        })
        .safeParse(request.query);
      if (!id.success || !query.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      if (!mailHub.enabled)
        return reply
          .code(400)
          .send({ ...errorText(serverText("error.mail.disabled")), code: "MAIL_DISABLED" });
      try {
        reply.header("Cache-Control", "private, no-store");
        return await mailHub.flags(mailHub.get(id.data), query.data);
      } catch (error) {
        return mailError(reply, error);
      }
    },
  );

  /**
   * 整批改了已读：推给房主的网页，房间里已有的这个邮箱的邮件卡片重新查一次已读，
   * 开着的「连接器」重新数未读。一封都没改就不推
   */
  function mailFlagsChanged(result: MailMarkResult): void {
    if (result.done > 0)
      sendReadState("owner", { type: "mail.flags.changed", mailbox: result.mailbox });
  }

  /** 收件箱现在有几封未读（只读打开，不改标记），带上这台 Server 记得的上一次整批改的已读（撤销用） */
  app.get<{ Params: { id: string } }>("/api/mail/:id/unread", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const id = z.string().uuid().safeParse(request.params.id);
    if (!id.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    if (!mailHub.enabled)
      return reply
        .code(400)
        .send({ ...errorText(serverText("error.mail.disabled")), code: "MAIL_DISABLED" });
    try {
      reply.header("Cache-Control", "private, no-store");
      return await mailHub.unread(mailHub.get(id.data));
    } catch (error) {
      return mailError(reply, error);
    }
  });

  /**
   * 「全部标为已读」（只到数未读时最大的那封，之后到的不算）和「撤销」：真的写回邮箱服务器，只动收件箱。
   * 中途断了照样回 200，带上 error 和已经改好的封数，网页写明改好了几封、可以接着标
   */
  app.post<{ Params: { id: string } }>("/api/mail/:id/mark", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const id = z.string().uuid().safeParse(request.params.id);
    const body = markMailRequestSchema.safeParse(request.body);
    if (!id.success || !body.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    if (!mailHub.enabled)
      return reply
        .code(400)
        .send({ ...errorText(serverText("error.mail.disabled")), code: "MAIL_DISABLED" });
    try {
      const mailbox = mailHub.get(id.data);
      const result = await mailHub.mark(
        mailbox,
        "undo" in body.data
          ? { undo: true, ...(body.data.at ? { at: body.data.at } : {}) }
          : {
              seen: true,
              all: { upTo: body.data.upTo },
              ...(body.data.validity ? { validity: body.data.validity } : {}),
            },
      );
      app.log.info(
        {
          mailAudit: {
            action: "undo" in body.data ? "undo" : "markAllRead",
            by: "owner",
            mailbox: mailbox.address,
            seen: result.seen,
            total: result.total,
            done: result.done,
            ...(result.previous ? { previous: result.previous } : {}),
            ...(result.stoppedAt ? { stoppedAt: result.stoppedAt } : {}),
          },
        },
        "mail audit",
      );
      mailFlagsChanged(result);
      return result;
    } catch (error) {
      return mailError(reply, error);
    }
  });

  /* ---------- 熄屏后保持在线 ---------- */

  const keepAwake =
    !sandbox && (options.keepAwake ?? !process.env.VITEST)
      ? new KeepAwake({
          loadSettings: () => {
            try {
              const raw = database.getSetting("keepAwake");
              return raw ? keepAwakeSettingsSchema.parse(JSON.parse(raw)) : undefined;
            } catch {
              return undefined;
            }
          },
          saveSettings: (settings) => database.setSetting("keepAwake", JSON.stringify(settings)),
          // 启用中的 IM 连接（含正在重连的）都算：断网时先释放会让机器睡下去，更难连回来
          demand: () => ({
            imConnections: imStore
              .listConnections()
              .filter((connection) => connection.status !== "paused").length,
            runningTasks: database.countActiveInvocations(),
          }),
          log: (message, detail) => app.log.info({ detail }, message),
        })
      : undefined;
  let keepAwakeScheduled = false;
  /** 条件可能变了：合并到下一拍复查一次 */
  function scheduleKeepAwake(): void {
    if (!keepAwake || keepAwakeScheduled) return;
    keepAwakeScheduled = true;
    setImmediate(() => {
      keepAwakeScheduled = false;
      keepAwake.evaluate();
    });
  }

  const imErrorStatus: Record<string, number> = {
    IM_DISABLED: 400,
    IM_NOT_FOUND: 404,
    IM_NO_CODE: 409,
    NOT_A_MEMBER: 400,
    ROOM_NOT_FOUND: 404,
  };

  function imError(
    reply: { code: (status: number) => { send: (body: unknown) => unknown } },
    error: unknown,
  ) {
    if (error instanceof HiveError && imErrorStatus[error.code]) {
      return reply.code(imErrorStatus[error.code]!).send(hiveErrorBody(error));
    }
    throw error;
  }

  app.get("/api/im/channels", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    return imHub.channels();
  });

  app.get<{ Params: { roomId: string } }>("/api/rooms/:roomId/im", async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    if (!adminOnly(request, reply)) return reply;
    return { connections: imHub.list(params.data.roomId) };
  });

  app.post<{ Params: { roomId: string } }>(
    "/api/rooms/:roomId/im/login",
    async (request, reply) => {
      const params = roomParamsSchema.safeParse(request.params);
      if (!params.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      if (!adminOnly(request, reply)) return reply;
      const body = startImLoginRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      const room = database.getRoom(params.data.roomId);
      if (!room || room.archivedAt) {
        return reply.code(404).send({
          ...errorText(serverText("error.room.notFoundOrArchived")),
          code: "ROOM_NOT_FOUND",
        });
      }
      if (body.data.channel === "wechat" && !body.data.acceptRisk) {
        return reply
          .code(400)
          .send({ ...errorText(serverText("error.im.wechatRisk")), code: "IM_RISK_NOT_ACCEPTED" });
      }
      const owner = database.findParticipant(room.id, body.data.ownerName);
      // 访客不能把自己的 IM 接进来冒充房主：只有房主本人（非访客的人类成员）能作为发言身份
      if (!owner || owner.type !== "human" || guestSessionOf(owner)) {
        return reply
          .code(400)
          .send({ ...errorText(serverText("error.im.ownerIdentity")), code: "NOT_A_MEMBER" });
      }
      try {
        return reply.code(201).send(
          imHub.startLogin(room.id, body.data.channel, owner.username, {
            ...(body.data.locale ? { locale: body.data.locale } : {}),
            ...(body.data.upgradeId ? { upgradeId: body.data.upgradeId } : {}),
          }),
        );
      } catch (error) {
        return imError(reply, error);
      }
    },
  );

  app.get<{ Params: { id: string } }>("/api/im/logins/:id", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const view = imHub.getLogin(request.params.id);
    if (!view)
      return reply
        .code(404)
        .send({ ...errorText(serverText("error.im.loginNotFound")), code: "IM_NOT_FOUND" });
    return view;
  });

  app.post<{ Params: { id: string } }>("/api/im/logins/:id/code", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const body = submitImLoginCodeRequestSchema.safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ ...errorText(serverText("error.im.pairingCode")) });
    try {
      const view = imHub.submitCode(request.params.id, body.data.code);
      if (!view)
        return reply
          .code(404)
          .send({ ...errorText(serverText("error.im.loginNotFound")), code: "IM_NOT_FOUND" });
      return view;
    } catch (error) {
      return imError(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>("/api/im/logins/:id", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const view = imHub.cancelLogin(request.params.id);
    if (!view)
      return reply
        .code(404)
        .send({ ...errorText(serverText("error.im.loginNotFound")), code: "IM_NOT_FOUND" });
    return view;
  });

  /** 房主的全部 IM 连接：从哪个房间打开都一样（连接不属于某个房间，房间只是默认发到哪） */
  app.get("/api/im/connections", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    return { connections: imHub.listAll() };
  });

  app.post<{ Params: { id: string; action: string } }>(
    "/api/im/connections/:id/:action",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      try {
        if (request.params.action === "pause") return await imHub.pause(request.params.id);
        if (request.params.action === "resume") return await imHub.resume(request.params.id);
        if (request.params.action === "level") {
          const body = setImDeliveryLevelRequestSchema.safeParse(request.body);
          if (!body.success)
            return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
          return imHub.setLevel(request.params.id, body.data.level);
        }
        if (request.params.action === "locale") {
          const body = setImLocaleRequestSchema.safeParse(request.body);
          if (!body.success)
            return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
          return imHub.setLocale(request.params.id, body.data.locale);
        }
        if (request.params.action === "room") {
          const body = setImRoomRequestSchema.safeParse(request.body);
          if (!body.success)
            return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
          return imHub.setRoom(request.params.id, body.data.roomId);
        }
        if (request.params.action === "scope") {
          const body = setImScopeRequestSchema.safeParse(request.body);
          if (!body.success)
            return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
          return imHub.setScope(request.params.id, body.data.scope);
        }
        if (request.params.action === "cross-room-all") {
          const body = setImCrossRoomAllRequestSchema.safeParse(request.body);
          if (!body.success)
            return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
          return imHub.setCrossRoomAll(request.params.id, body.data.crossRoomAll);
        }
        if (request.params.action === "auto-route") {
          const body = setImAutoRouteRequestSchema.safeParse(request.body);
          if (!body.success)
            return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
          return imHub.setAutoRoute(request.params.id, body.data.autoRoute);
        }
        return reply.code(404).send({ ...errorText(serverText("error.request.invalid")) });
      } catch (error) {
        return imError(reply, error);
      }
    },
  );

  /** 房间绑定的飞书群（房间设置里的「飞书群」区块） */
  app.get<{ Params: { roomId: string } }>(
    "/api/rooms/:roomId/im/groups",
    async (request, reply) => {
      const params = roomParamsSchema.safeParse(request.params);
      if (!params.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      if (!adminOnly(request, reply)) return reply;
      return imHub.listGroups(params.data.roomId);
    },
  );

  app.patch<{ Params: { id: string; chatId: string } }>(
    "/api/im/groups/:id/:chatId",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const body = updateImGroupRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      try {
        const { level, memberPolicy, syncName, syncAll } = body.data;
        return imHub.updateGroupSettings(request.params.id, request.params.chatId, {
          ...(level ? { level } : {}),
          ...(memberPolicy ? { memberPolicy } : {}),
          ...(syncName !== undefined ? { syncName } : {}),
          ...(syncAll !== undefined ? { syncAll } : {}),
        });
      } catch (error) {
        return imError(reply, error);
      }
    },
  );

  app.delete<{ Params: { id: string; chatId: string } }>(
    "/api/im/groups/:id/:chatId",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      try {
        imHub.unbindFromWeb(request.params.id, request.params.chatId);
        return { ok: true };
      } catch (error) {
        return imError(reply, error);
      }
    },
  );

  app.delete<{ Params: { id: string } }>("/api/im/connections/:id", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    try {
      await imHub.remove(request.params.id);
      return { ok: true };
    } catch (error) {
      return imError(reply, error);
    }
  });

  app.get("/health", async (_request, reply) => {
    // 端口绑上了、启动还没做完（startAfterListen）：启动它的程序看到 ok 才算起来了
    if (!servicesStarted) reply.code(503);
    return {
      status: servicesStarted ? "ok" : "starting",
      ...(feedback ? { version: feedback.version } : {}),
      ...(sandbox ? { sandbox: true } : {}),
      // 本机 Agent 在原 Server 退出后据此认出接管它的新 Server
      pid: process.pid,
      ...(options.instanceId ? { instanceId: options.instanceId } : {}),
      // hive restart 据此判断能不能换代交接（旧版 Server 没有这一项，重启会让本机 Agent 下线）
      ...(localAgents && options.handoverFile ? { handover: true } : {}),
    };
  });
  app.get<{ Querystring: { refresh?: string } }>("/api/update", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return reply;
    // 网页「检查更新」按钮：只有房主能让 Server 绕开缓存马上去查，结果里多给判断用的几项
    const manual = request.query.refresh === "1" && principal.kind === "admin";
    if (!options.npmUpdates || sandbox) {
      return manual
        ? {
            update: null,
            unavailable: !sandbox && process.versions.electron ? "desktop" : "unsupported",
          }
        : { update: null };
    }
    try {
      const info = manual
        ? await options.npmUpdates.checkNow()
        : await options.npmUpdates.inspect();
      const update = info.latest
        ? {
            current: info.current,
            latest: info.latest,
            notes: info.notes,
            releaseUrl: info.releaseUrl,
          }
        : null;
      return manual
        ? {
            update,
            current: info.current,
            blocker: info.blocker,
            ...(info.checkFailed ? { failed: true } : {}),
          }
        : { update };
    } catch {
      return manual ? { update: null, failed: true } : { update: null };
    }
  });
  /**
   * 网页把自己的报错交上来归档成故障单。只收房主的（访客的页面可能发来任何东西），
   * 每分钟最多 30 条，防止某个报错在渲染循环里刷屏。
   */
  const clientErrorTimes: number[] = [];
  app.post<{ Body: unknown }>("/api/client-errors", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const body = clientErrorReportSchema.safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    const now = clock();
    while (clientErrorTimes.length > 0 && now - clientErrorTimes[0]! > 60_000) {
      clientErrorTimes.shift();
    }
    if (clientErrorTimes.length >= 30) {
      return reply.code(429).send({ ...errorText(serverText("error.incident.rateLimited")) });
    }
    clientErrorTimes.push(now);
    const roomId = z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .max(64)
      .safeParse(request.headers["x-hive-room"]);
    const occurrence = classifyClientError(body.data, {
      ...(roomId.success ? { roomId: roomId.data } : {}),
      codeVersion: runningCommit,
    });
    if (occurrence) recordIncident(occurrence);
    return reply.code(204).send();
  });

  /**
   * 匿名使用统计：网页报产物、代码面板第一次打开，桌面端应用内更新的结果，以及本机房主的界面语言。
   * 只收房主的；没在记录时直接忽略。事件再经 telemetry-core 的白名单校验一遍
   */
  app.post<{ Body: unknown }>("/api/telemetry/events", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const body = telemetryClientRequestSchema.safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    if (!telemetry?.active()) return reply.code(204).send();
    if (body.data.locale) telemetry.setUiLocale(body.data.locale);
    for (const item of body.data.events) {
      if (item.event === "feature_first_used") telemetry.feature(item.props.feature);
      else telemetry.record(item.event, item.props);
    }
    return reply.code(204).send();
  });

  app.get("/agent.md", async (_request, reply) => {
    return reply
      .type("text/markdown; charset=utf-8")
      .send(AGENT_INSTRUCTIONS + incidentDesk.rulesAddendum());
  });
  /**
   * 共享 join token 等同房主权限，只交给 Server 所在电脑上的页面（或已持有它的请求）；
   * 远程访问者拿不到它，只能凭限时邀请兑换的访客会话进入。
   */
  function isOwnerRequest(
    request: Parameters<typeof checkLocalRequest>[0] & {
      headers: { authorization?: string | undefined };
    },
  ): boolean {
    const token = bearerToken(request);
    return (
      isLocal(request).local ||
      token === joinToken ||
      Boolean(isOwnerDeviceToken(token) && ownerDevices.resolve(token))
    );
  }

  /** 房主在其他设备上登录时，交给这台设备的是它自己的设备令牌，不是总令牌 */
  function ownerTokenFor(request: { headers: { authorization?: string | undefined } }): string {
    const token = bearerToken(request);
    return isOwnerDeviceToken(token) && ownerDevices.resolve(token) ? token : joinToken;
  }

  /** 退出某台设备：断开它已有的连接 */
  function revokeOwnerDevice(id: string): boolean {
    if (!ownerDevices.revoke(id)) return false;
    for (const connection of [...connections]) {
      if (connection.principal?.kind !== "admin" || connection.principal.deviceId !== id) continue;
      send(connection.socket, {
        type: "error",
        code: "SESSION_REVOKED",
        ...wsText(serverText("error.device.signedOutByOwner")),
      });
      connection.socket.close(4401, "revoked");
      disconnect(connection);
    }
    return true;
  }

  /** 用登录票换设备会话（二维码、飞书卡片按钮） */
  /** 登录票兑换失败次数（按来源地址），超过上限暂时拒绝，防止猜票 */
  const loginFailures = new Map<string, number[]>();
  const LOGIN_FAILURE_WINDOW_MS = 10 * 60_000;
  const LOGIN_FAILURE_LIMIT = 10;

  app.post("/api/owner-login", async (request, reply) => {
    const source = request.socket.remoteAddress ?? "";
    const recent = (loginFailures.get(source) ?? []).filter(
      (at) => clock() - at < LOGIN_FAILURE_WINDOW_MS,
    );
    if (recent.length >= LOGIN_FAILURE_LIMIT) {
      return reply.code(429).send({
        ...errorText(serverText("error.login.rateLimited")),
        code: "OWNER_LOGIN_RATE_LIMITED",
      });
    }
    const body = request.body as { ticket?: unknown; deviceName?: unknown } | undefined;
    const ticket = typeof body?.ticket === "string" ? body.ticket : "";
    const deviceName = typeof body?.deviceName === "string" ? body.deviceName : "";
    const result = ownerDevices.redeem(ticket, deviceName, (connectionId) => {
      const connection = imStore.getConnection(connectionId);
      return Boolean(connection && connection.status !== "paused");
    });
    if (!result) {
      recent.push(clock());
      loginFailures.set(source, recent);
      return reply.code(401).send({
        ...errorText(serverText("error.login.invalid")),
        code: "OWNER_LOGIN_INVALID",
      });
    }
    return { token: result.token, device: result.device };
  });

  /**
   * 在别的电脑上用接入令牌（join token）进来：核对后换一个房主设备会话，网页只存设备令牌、不再存令牌原文。
   * 和密码登录的设备一样能在「在其他设备登录」里看到、退出，管理这台电脑照样要申请、批准，
   * 所以光有接入令牌还是管不了 Server 所在电脑。页面开在这台电脑上的本来就是房主，不换（回 local），
   * 免得本机能力被收窄成设备。失败次数和登录票共用限流。
   */
  app.post("/api/owner-token/login", async (request, reply) => {
    const source = request.socket.remoteAddress ?? "";
    const recent = (loginFailures.get(source) ?? []).filter(
      (at) => clock() - at < LOGIN_FAILURE_WINDOW_MS,
    );
    if (recent.length >= LOGIN_FAILURE_LIMIT) {
      return reply.code(429).send({
        ...errorText(serverText("error.login.rateLimited")),
        code: "OWNER_LOGIN_RATE_LIMITED",
      });
    }
    const body = request.body as { token?: unknown; deviceName?: unknown } | undefined;
    const given = Buffer.from(typeof body?.token === "string" ? body.token.trim() : "");
    const expected = Buffer.from(joinToken);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      recent.push(clock());
      loginFailures.set(source, recent);
      return reply.code(401).send({
        ...errorText(serverText("error.login.ownerTokenInvalid")),
        code: "OWNER_TOKEN_INVALID",
      });
    }
    if (isLocal(request).local) return { local: true };
    const deviceName = typeof body?.deviceName === "string" ? body.deviceName : "";
    const result = ownerDevices.create("token", deviceName);
    request.log.info(
      { ownerDevice: { id: result.device.id, name: result.device.name }, ip: request.ip },
      "owner signed in with join token",
    );
    return { token: result.token, device: result.device };
  });

  /* ---------- 房主密码：云服务器上没有本机浏览器时，从任何地址输密码进 ---------- */

  /** 密码不合格时回 400；合格返回 true */
  function acceptablePassword(password: unknown, reply: FastifyReply): password is string {
    const problem = ownerPasswordProblem(password);
    if (!problem) return true;
    void reply.code(400).send({
      ...errorText(
        problem === "short"
          ? serverText("error.ownerPassword.tooShort", { min: OWNER_PASSWORD_MIN })
          : problem === "long"
            ? serverText("error.ownerPassword.tooLong", { max: OWNER_PASSWORD_MAX })
            : serverText("error.request.invalid"),
      ),
      code: "OWNER_PASSWORD_WEAK",
    });
    return false;
  }

  /** 核对房主密码；不对、被限流时直接回复并返回 false */
  async function checkOwnerPassword(
    password: unknown,
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<boolean> {
    const result = await ownerPassword.check(password, request.socket.remoteAddress ?? "");
    if (result.ok) return true;
    if (result.reason === "limited") {
      void reply
        .code(429)
        .header("Retry-After", String(Math.ceil(result.retryAfterMs / 1000)))
        .send({
          ...errorText(
            serverText("error.ownerPassword.rateLimited", {
              minutes: Math.max(1, Math.ceil(result.retryAfterMs / 60_000)),
            }),
          ),
          code: "OWNER_PASSWORD_RATE_LIMITED",
        });
    } else if (result.reason === "unset") {
      void reply.code(404).send({
        ...errorText(serverText("error.ownerPassword.notSet")),
        code: "OWNER_PASSWORD_NOT_SET",
      });
    } else {
      void reply.code(401).send({
        ...errorText(serverText("error.ownerPassword.wrong")),
        code: "OWNER_PASSWORD_WRONG",
      });
    }
    return false;
  }

  /** 设置链接还能不能用：页面据此决定显示设置表单还是「已失效」 */
  app.get<{ Querystring: { token?: string } }>("/api/owner-password/setup", async (request) => ({
    valid: ownerPassword.setupTokenValid(request.query.token),
  }));

  /** 用终端打印的一次性链接设第一个密码，顺带让这台设备登录 */
  app.post("/api/owner-password/setup", async (request, reply) => {
    const body = request.body as
      { token?: unknown; password?: unknown; deviceName?: unknown } | undefined;
    if (!ownerPassword.setupTokenValid(body?.token)) {
      return reply.code(410).send({
        ...errorText(serverText("error.ownerPassword.setupInvalid")),
        code: "OWNER_PASSWORD_SETUP_INVALID",
      });
    }
    if (!acceptablePassword(body?.password, reply)) return reply;
    if (!(await ownerPassword.setWithSetupToken(body?.token, body!.password as string))) {
      return reply.code(410).send({
        ...errorText(serverText("error.ownerPassword.setupInvalid")),
        code: "OWNER_PASSWORD_SETUP_INVALID",
      });
    }
    request.log.info({ ownerPassword: { by: "setup-link", ip: request.ip } }, "owner password set");
    const deviceName = typeof body?.deviceName === "string" ? body.deviceName : "";
    const result = ownerDevices.create("password", deviceName);
    return { token: result.token, device: result.device };
  });

  /** 输房主密码登录：和扫码一样换一个设备会话（设置 → 已登录设备里能看到、能退出） */
  app.post("/api/owner-password/login", async (request, reply) => {
    const body = request.body as { password?: unknown; deviceName?: unknown } | undefined;
    if (!(await checkOwnerPassword(body?.password, request, reply))) return reply;
    const deviceName = typeof body?.deviceName === "string" ? body.deviceName : "";
    const result = ownerDevices.create("password", deviceName);
    request.log.info(
      { ownerDevice: { id: result.device.id, name: result.device.name }, ip: request.ip },
      "owner signed in with password",
    );
    return { token: result.token, device: result.device };
  });

  /* hive start / hive owner password：凭启动口令在本机取设置链接、设密码 */
  if (options.launcherToken) {
    const launcherToken = options.launcherToken;
    app.get("/api/local/launcher/owner-password", async (request, reply) => {
      if (!isLauncherRequest(request, launcherToken)) {
        return reply.code(403).send({ ...errorText(serverText("error.auth.notAllowed")) });
      }
      const token = ownerPassword.setupTokenValue();
      return { set: ownerPassword.isSet(), ...(token ? { setupPath: `/?setup=${token}` } : {}) };
    });
    /*
     * 桌面端检查、下载更新时按底栏「网络代理」走：给出生效的代理（明文地址，带账号密码）。
     * 只认启动口令，网页（只有房主令牌）拿不到明文；跟随系统且没有环境变量代理时不给地址，桌面端交给 Chromium 读系统设置
     */
    app.get("/api/local/launcher/network-proxy", async (request, reply) => {
      if (!isLauncherRequest(request, launcherToken)) {
        return reply.code(403).send({ ...errorText(serverText("error.auth.notAllowed")) });
      }
      if (!networkProxy)
        return reply.code(404).send({ ...errorText(serverText("error.networkProxy.disabled")) });
      const plan = networkProxy.plan();
      const withUrl = plan.source === "env" || plan.source === "manual";
      return {
        mode: networkProxy.settings().mode,
        source: plan.source,
        ...(withUrl && plan.url ? { url: plan.url } : {}),
        ...(withUrl && plan.noProxy ? { noProxy: plan.noProxy } : {}),
      };
    });
    app.put("/api/local/launcher/owner-password", async (request, reply) => {
      if (!isLauncherRequest(request, launcherToken)) {
        return reply.code(403).send({ ...errorText(serverText("error.auth.notAllowed")) });
      }
      const body = request.body as { password?: unknown } | undefined;
      if (!acceptablePassword(body?.password, reply)) return reply;
      await ownerPassword.set(body!.password as string);
      const revoked = ownerDevices.idsBySource("password").filter((id) => revokeOwnerDevice(id));
      request.log.info({ ownerPassword: { by: "cli" } }, "owner password set");
      return { ok: true, revoked: revoked.length };
    });
  }

  app.get("/api/meta", async (request) => {
    const httpUrl = linkBase(request);
    const wsUrl = httpUrl.replace(/^http/, "ws") + "/ws";
    const agentCommandPrefix = options.agentCommandPrefix ?? "npx --yes superhive@latest";
    return {
      name: "SuperHive",
      roomId: "general",
      httpUrl,
      wsUrl,
      mcpUrl: `${httpUrl}/mcp`,
      // 两台 Hive 之间：版本号（feedback.version 本来就给）和能力清单谁来问都给
      ...(feedback ? { version: feedback.version } : {}),
      // Hive ID 和附近的 SuperHive 广播的是同一个。附近的 SuperHive 认「同名同 ID」才不提示「可能不是同一台」，
      // 它只在局域网、开着「让附近的人看到我」时才说出去，所以这里只给带着有效凭证（房主、访客）来问的
      ...(nearby && (isOwnerRequest(request) || requestPrincipal(request))
        ? { hiveId: nearby.id }
        : {}),
      federation: { v: FEDERATION_V, features: [...FEDERATION_FEATURES] },
      ...(feedback ? { feedback } : {}),
      ...(sandbox ? { sandbox: true } : {}),
      ...(telemetry?.active() ? { telemetry: true } : {}),
      ...(isOwnerRequest(request)
        ? (() => {
            const token = ownerTokenFor(request);
            return {
              joinToken: token,
              // 首次使用引导要不要出现：按 Hive 记，换设备登录不再弹
              onboarding: onboarding.state(),
              // 更新后右下角「已更新到 x」卡片：房主还没看过的这一版，同样按 Hive 记
              ...(whatsNew?.pending() ? { whatsNew: whatsNew.pending() } : {}),
              // 看过的界面导览：同样按 Hive 记，换设备不再自动出
              toursSeen: tours.seen(),
              // 其他设备上的登录只拿到自己的设备令牌；接入 Agent 的命令要在 Server 所在电脑上复制
              ...(token === joinToken
                ? {
                    agentCommand: `${agentCommandPrefix} join --server ${httpUrl} --name my-agent --token ${joinToken}`,
                  }
                : { ownerDevice: true }),
            };
          })()
        : {}),
    };
  });

  /**
   * 房主关掉了首次使用引导（「开始使用」和「跳过」都算）：记在 Hive 上，之后换设备、换浏览器登录不再弹。
   * 只限房主（本机或已登录的房主设备）；重复发没关系
   */
  app.put("/api/onboarding", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const parsed = updateOnboardingRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    return { onboarding: onboarding.finish() };
  });

  /**
   * 房主看完或跳过了一段界面导览：记在 Hive 上，之后换设备、换浏览器登录不再自动出（状态栏的「导览」照样能重看）。
   * 只限房主；重复发没关系
   */
  app.put("/api/tours", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const parsed = tourSeenRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    return { toursSeen: tours.markSeen(parsed.data.tour) };
  });

  /**
   * 更新后右下角「已更新到 x」卡片展开后的几条改动：这个 Hive 现在这一版的发布说明摘要。房主、访客都能看；
   * 房主还能带 ?version= 问桌面端自己的版本（客户端和 Hive 版本不同时）。拿不到时 notes 是 null，不报错
   */
  app.get<{ Querystring: { version?: string } }>("/api/whats-new", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return reply;
    const asked = request.query.version;
    // 版本号只认 x.y.z(-pre)：拼进 GitHub 的地址里，不能带别的
    const version =
      asked !== undefined && principal.kind === "admin" ? parseVersion(asked) : feedback?.version;
    if (!version)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    return {
      version,
      notes: (await releaseNotes?.get(version)) ?? null,
      releaseUrl: releasePageUrl(version),
    };
  });

  /** 房主看过了这一版的「已更新到 x」卡片（点 × 或展开）：记在 Hive 上，换设备、换浏览器不再出。只限房主 */
  app.put("/api/whats-new", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const parsed = whatsNewSeenRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    return { ok: whatsNew?.markSeen(parsed.data.version) ?? false };
  });

  /**
   * 房主发邀请、接入命令、登录二维码时可以选的地址。只给房主（本机或已登录的房主设备）：
   * 访客不该知道这台电脑的局域网、Tailscale 地址；带着访客凭证来的按访客对待，即使在本机打开
   */
  app.get("/api/share-urls", async (request, reply) => {
    const token = bearerToken(request);
    if ((token && isGuestToken(token)) || !isOwnerRequest(request)) {
      return reply.code(403).send({ ...errorText(serverText("error.auth.notAllowed")) });
    }
    const current = linkBase(request);
    return { urls: mergeShareUrls(current, options.shareUrls?.() ?? []) };
  });

  /** 当前访问者是谁：本机房主、有效访客，或没有访问权（含已到期、已被移除） */
  app.get("/api/access", async (request) => {
    const token = bearerToken(request);
    // 带着访客凭证来的按访客对待，即使是在 Server 所在电脑上打开
    if (!(token && isGuestToken(token)) && isOwnerRequest(request)) {
      return { role: "owner", joinToken: ownerTokenFor(request) };
    }
    const resolved = token && isGuestToken(token) ? access.resolveToken(token, clock()) : undefined;
    // 设了房主密码时，「需要邀请」页上多一个「房主登录」
    const passwordLogin = ownerPassword.isSet() ? { ownerPassword: true } : {};
    if (!resolved) return { role: "none", reason: "no_invite", ...passwordLogin };
    const principal = guestPrincipal(resolved);
    if (!principal) {
      const state = endedState(resolved);
      return { role: "none", reason: state === "paused" ? "revoked" : state, ...passwordLogin };
    }
    return guestView(principal);
  });

  /**
   * 兑换前预览邀请：只透露房间、截止时间，邀请还能用时再给房间名（客户端「加入别人的房间」面板里显示），
   * 不消耗邀请
   */
  app.get<{ Querystring: { token?: string } }>("/api/invites/preview", async (request, reply) => {
    const token = request.query.token;
    const invite = token ? access.peekInvite(token) : undefined;
    if (!invite)
      return reply
        .code(404)
        .send({ ...errorText(serverText("error.invite.invalid")), code: "INVITE_INVALID" });
    // 定向邀请用过了、过了兑换期限：链接不能再用，按到期回（老客户端只认 valid / expired / revoked）
    const linkState = inviteLinkState(invite, clock());
    // 访客发的链接：发链接的那位不能进这个房间了，链接也跟着不能用
    const creator = access.creatorState(invite, clock());
    const state =
      linkState === "used" || linkState === "redeemExpired"
        ? "expired"
        : linkState === "valid" && creator && creator !== "active"
          ? creator === "expired"
            ? "expired"
            : "revoked"
          : linkState;
    const room = state === "valid" ? database.getRoom(invite.roomId) : undefined;
    return {
      roomId: invite.roomId,
      expiresAt: invite.expiresAt,
      state,
      ...(room && !room.archivedAt && room.name ? { roomName: room.name } : {}),
      ...(state === "valid" && invite.redeemBefore ? { redeemBefore: invite.redeemBefore } : {}),
      // 认得交接码（POST /api/guest-handoff）：别人的本机 Hive 据此决定能不能替网页版代换邀请
      handoff: true,
    };
  });

  const inviteErrorStatus: Record<string, number> = {
    INVITE_INVALID: 404,
    INVITE_REVOKED: 410,
    INVITE_EXPIRED: 410,
    USERNAME_TAKEN: 409,
    INVITE_NAME_MISMATCH: 409,
    INVALID_NAME: 400,
  };

  /**
   * 批准附近的人申请加入时一次选了好几个房间：链接里的那个房间进去以后，其余的也加到他的身份上，
   * 期限、能不能带 Agent 和链接一样。房间这期间被删、归档了，或者名字被别人占了的，只是这个房间不加
   */
  function addInvitedRooms(session: AccessSession, invite: Invite): void {
    for (const roomId of invite.alsoRoomIds ?? []) {
      const room = database.getRoom(roomId);
      if (!room || room.archivedAt || roomId === session.roomId) continue;
      try {
        const added = access.addRoom(
          session.id,
          {
            roomId,
            expiresAt: invite.expiresAt,
            allowAgents: invite.allowAgents,
            showTrace: invite.showTrace,
            showFiles: invite.showFiles === true,
            allowInvite: invite.allowInvite === true,
          },
          clock(),
          isNameTaken,
        );
        guestRoomAdded(added);
      } catch (error) {
        if (!(error instanceof HiveError)) throw error;
        app.log.info({ roomId, code: error.code }, "invited room not added");
      }
    }
  }

  app.post("/api/invites/redeem", async (request, reply) => {
    const body = redeemInviteRequestSchema.safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    if (!/^[\p{L}\p{N}_.-]+$/u.test(body.data.username)) {
      return reply.code(400).send({
        ...errorText(serverText("error.name.format")),
        code: "INVALID_NAME",
      });
    }
    try {
      const { session, token, joined, invite } = access.redeemInvite(
        body.data.token,
        body.data.username,
        clock(),
        isNameTaken,
        body.data.currentToken,
      );
      // 已经是访客的人多了一个房间：开着的页面侧栏跟着加上
      if (joined === "added") guestRoomAdded(session);
      if (joined !== "already") addInvitedRooms(session, invite);
      const principal = guestPrincipal(access.accessOf(session, clock()))!;
      return { token, ...guestView(principal, principal.rooms.get(session.roomId)) };
    } catch (error) {
      if (error instanceof HiveError && inviteErrorStatus[error.code]) {
        return reply.code(inviteErrorStatus[error.code]!).send(hiveErrorBody(error));
      }
      throw error;
    }
  });

  /**
   * 能在这个房间发邀请的访客：房主邀请时打开了「允许对方再邀请别人」的人本人（不是他带入的 Agent、
   * 飞书群成员，也不是凭别的访客发的链接进来的），返回他在这个房间的那一行。不能时已经回了 403
   */
  function inviterGrant(
    principal: GuestPrincipal,
    roomId: string,
    reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  ): ResolvedSession | undefined {
    const grant = principal.rooms.get(roomId);
    if (principal.access.kind === "human" && grant?.allowInvite) return grant;
    reply.code(403).send({
      ...errorText(serverText("error.invite.guestNotAllowed")),
      code: "INVITE_NOT_ALLOWED",
    });
    return undefined;
  }

  /** 访客本人在各房间的行（含已结束的）：他发的链接记在其中某一行上 */
  function guestSessionIds(principal: GuestPrincipal): string[] {
    const identity = principal.access.identity;
    return identity
      ? access.identitySessionIds(identity.id)
      : principal.access.grants.map((grant) => grant.session.id);
  }

  /**
   * 发邀请：房主，或者房主允许再邀请别人的访客（只能发自己在的房间）。
   * 访客发的：有效期不超过他自己在这个房间的，他自己不能直接让 Agent 干活、不能看执行过程、不能看工作区文件的也给不出去，
   * 凭它进来的人不能再邀请别人；附近的人那一块只有房主有，这里不管
   */
  app.post<{ Params: { roomId: string } }>("/api/rooms/:roomId/invites", async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    const principal = guard(request, reply, params.data.roomId);
    if (!principal) return reply;
    const grant =
      principal.kind === "guest" ? inviterGrant(principal, params.data.roomId, reply) : undefined;
    if (principal.kind === "guest" && !grant) return reply;
    const body = createInviteRequestSchema.safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    const room = database.getRoom(params.data.roomId);
    if (!room || room.archivedAt) {
      return reply.code(404).send({
        ...errorText(serverText("error.room.notFoundOrArchived")),
        code: "ROOM_NOT_FOUND",
      });
    }
    const expiresAt = expiresAtFrom(body.data.expiresInMinutes, clock());
    const created = access.createInvite(
      grant
        ? {
            roomId: room.id,
            expiresAt: earlierDeadline(expiresAt, grant.expiresAt),
            allowAgents: body.data.allowAgents && grant.allowAgents,
            showTrace: body.data.showTrace && grant.showTrace,
            showFiles: body.data.showFiles && grant.showFiles,
            createdBy: grant.session.id,
          }
        : {
            roomId: room.id,
            expiresAt,
            allowAgents: body.data.allowAgents,
            showTrace: body.data.showTrace,
            showFiles: body.data.showFiles,
            allowInvite: body.data.allowInvite,
          },
    );
    telemetry?.feature("invite_member");
    return reply.code(201).send(created);
  });

  /** 房间的邀请链接：房主看全部（访客发的标着是谁发的）；能发邀请的访客只看自己发的 */
  app.get<{ Params: { roomId: string } }>("/api/rooms/:roomId/invites", async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    const principal = guard(request, reply, params.data.roomId);
    if (!principal) return reply;
    if (principal.kind === "admin") return { invites: access.listInvites(params.data.roomId) };
    if (!inviterGrant(principal, params.data.roomId, reply)) return reply;
    return {
      invites: access.listInvites(params.data.roomId, 50, guestSessionIds(principal)),
    };
  });

  /** 撤销邀请：链接失效，凭它进来的人和他们的 Agent 立即被断开。访客只能撤自己发的 */
  app.delete<{ Params: { inviteId: string } }>("/api/invites/:inviteId", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return reply;
    if (principal.kind === "guest") {
      const target = access.getInvite(request.params.inviteId);
      const mine =
        target?.createdBy && guestSessionIds(principal).includes(target.createdBy.sessionId);
      if (principal.access.kind !== "human" || !mine) {
        return reply.code(403).send({
          ...errorText(serverText("error.invite.notYours")),
          code: "INVITE_NOT_YOURS",
        });
      }
    }
    try {
      const invite = access.revokeInvite(request.params.inviteId);
      // 凭它进来的人发的链接一起撤销，凭那些链接进来的人一起断开
      const people = access.sessionsOfInvite(invite.id);
      const sessions = [...people, ...access.revokeInvitesBy(people)];
      endSessionConnections(sessions, "revoked");
      refreshAccessPresence(sessions);
      return { invite };
    } catch (error) {
      if (error instanceof HiveError) return reply.code(404).send(hiveErrorBody(error));
      throw error;
    }
  });

  /** 续期邀请：链接与凭它进来的所有人一起延到新的截止时间 */
  app.post<{ Params: { inviteId: string } }>(
    "/api/invites/:inviteId/renew",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const body = renewAccessRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      // 访客发的链接：发链接的那位已经不能进这个房间了，续了凭它进来的人也进不来
      const target = access.getInvite(request.params.inviteId);
      if (target?.createdBy) {
        const state = access.creatorState(target, clock());
        if (state !== "active") {
          return reply.code(409).send({
            ...errorText(serverText("error.invite.inviterGone")),
            code: "INVITER_ENDED",
          });
        }
      }
      try {
        const invite = access.renewInvite(
          request.params.inviteId,
          expiresAtFrom(body.data.expiresInMinutes, clock()),
        );
        // 凭它进来的人邀请来的人，截止时间跟着取早的：一起刷新
        const people = access.sessionsOfInvite(invite.id);
        refreshAccessPresence([...people, ...access.inviteesOf(people)]);
        return { invite };
      } catch (error) {
        if (error instanceof HiveError) {
          return reply
            .code(error.code === "INVITE_NOT_FOUND" ? 404 : 409)
            .send(hiveErrorBody(error));
        }
        throw error;
      }
    },
  );

  registerNearbyRoutes(app, {
    nearby,
    authorize: (request, reply) => adminOnly(request, reply),
    createInvite: (input) => {
      const rooms = [input.roomId, ...(input.alsoRoomIds ?? [])].map((roomId) => {
        const room = database.getRoom(roomId);
        if (!room || room.archivedAt)
          throw new HiveError("ROOM_NOT_FOUND", serverText("error.room.notFoundOrArchived"));
        return room;
      });
      // 批准申请：名字在哪个房间已经被别人占了，先告诉房主，别等对方加入时才失败
      const name = input.forUsername;
      const taken = name ? rooms.find((room) => isNameTaken(room.id, name)) : undefined;
      if (name && taken)
        throw new HiveError(
          "USERNAME_TAKEN",
          serverText("error.nearby.knock.nameTaken", { name, room: taken.name ?? taken.id }),
        );
      const created = access.createInvite({
        roomId: rooms[0]!.id,
        expiresAt: expiresAtFrom(input.expiresInMinutes, clock()),
        allowAgents: input.allowAgents,
        showTrace: input.showTrace,
        showFiles: input.showFiles,
        allowInvite: input.allowInvite,
        maxUses: input.maxUses,
        redeemBefore: input.redeemBefore,
        sentTo: input.sentTo,
        ...(rooms.length > 1 ? { alsoRoomIds: rooms.slice(1).map((room) => room.id) } : {}),
        ...(name ? { forUsername: name } : {}),
      });
      telemetry?.feature("invite_member");
      return created;
    },
    revokeInvite: (id) => {
      access.revokeInvite(id);
    },
  });

  /** 房主为访客续期；访客带入的 Agent 跟着一起延长 */
  app.post<{ Params: { sessionId: string } }>(
    "/api/guests/:sessionId/renew",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const body = renewAccessRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      // 凭别的访客发的链接进来的：发链接的那位已经不能进了，续了也进不来，先说清楚
      const target = access.getSession(request.params.sessionId);
      const inviter = target ? access.resolve(target, clock()).inviter : undefined;
      if (inviter && inviter.state !== "active") {
        return reply.code(409).send({
          ...errorText(
            serverText("error.guest.inviterEnded", { inviter: inviter.session.username }),
          ),
          code: "INVITER_ENDED",
        });
      }
      try {
        const session = access.renew(
          request.params.sessionId,
          expiresAtFrom(body.data.expiresInMinutes, clock()),
        );
        // 他发的链接进来的人截止时间跟着他算（取早的）：成员列表一起刷新
        refreshAccessPresence([...access.familyOf(session.id), ...access.inviteesOf([session.id])]);
        return { session: sessionView(access.resolve(session, clock())) };
      } catch (error) {
        if (error instanceof HiveError) {
          return reply
            .code(error.code === "SESSION_NOT_FOUND" ? 404 : 409)
            .send(hiveErrorBody(error));
        }
        throw error;
      }
    },
  );

  /**
   * 房主把访客移出这个房间：立即断开他在这个房间的连接和他带进这个房间的 Agent，之后都连不上；历史消息保留。
   * 他还能进别的房间的，那些房间不受影响。scope=all 是「移除这个人」：他在所有房间的都一起移除
   */
  app.delete<{ Params: { sessionId: string }; Querystring: { scope?: string } }>(
    "/api/guests/:sessionId",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      try {
        const target = access.getSession(request.params.sessionId);
        const ids =
          request.query.scope === "all" && target?.identityId
            ? access.identitySessionIds(target.identityId)
            : [request.params.sessionId];
        const sessions = ids.map((id) => access.revoke(id));
        // 他发的邀请链接一起撤销，凭这些链接进来的人一起断开
        const family = [
          ...ids.flatMap((id) => access.familyOf(id)),
          ...access.revokeInvitesBy(ids),
        ];
        endSessionConnections(family, "revoked");
        refreshAccessPresence(family);
        const session = sessions.find((item) => item.id === request.params.sessionId)!;
        return { session: sessionView(access.resolve(session, clock())) };
      } catch (error) {
        if (error instanceof HiveError) return reply.code(404).send(hiveErrorBody(error));
        throw error;
      }
    },
  );

  /** 房主看一位访客在各房间的访问（含已结束的）：成员菜单里的「移除这个人」「也让他进…」用 */
  app.get<{ Params: { sessionId: string } }>(
    "/api/guests/:sessionId/rooms",
    async (request, reply): Promise<GuestRoomsResponse | typeof reply> => {
      if (!adminOnly(request, reply)) return reply;
      const session = access.getSession(request.params.sessionId);
      if (!session) {
        return reply
          .code(404)
          .send({ ...errorText(serverText("error.guest.notFound")), code: "SESSION_NOT_FOUND" });
      }
      const current = access.accessOf(session, clock());
      return {
        username: current.username,
        person: Boolean(current.identity),
        rooms: current.grants.map((grant) => ({
          roomId: grant.session.roomId,
          sessionId: grant.session.id,
          expiresAt: grant.expiresAt,
          allowAgents: grant.allowAgents,
          showTrace: grant.showTrace,
          showFiles: grant.showFiles,
          allowInvite: grant.allowInvite,
          state: grant.state,
        })),
      };
    },
  );

  /** 房主让一位访客也进另一个房间（成员菜单「也让他进…」）：不用另发邀请，他开着的页面侧栏直接多出这个房间 */
  app.post<{ Params: { sessionId: string } }>(
    "/api/guests/:sessionId/rooms",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const body = addGuestRoomRequestSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      const room = database.getRoom(body.data.roomId);
      if (!room || room.archivedAt) {
        return reply.code(404).send({
          ...errorText(serverText("error.room.notFoundOrArchived")),
          code: "ROOM_NOT_FOUND",
        });
      }
      try {
        const session = access.addRoom(
          request.params.sessionId,
          {
            roomId: room.id,
            expiresAt: expiresAtFrom(body.data.expiresInMinutes, clock()),
            allowAgents: body.data.allowAgents,
            showTrace: body.data.showTrace,
            showFiles: body.data.showFiles,
            allowInvite: body.data.allowInvite,
          },
          clock(),
          isNameTaken,
        );
        guestRoomAdded(session);
        return reply.code(201).send({ session: sessionView(access.resolve(session, clock())) });
      } catch (error) {
        if (error instanceof HiveError) {
          const status: Record<string, number> = {
            SESSION_NOT_FOUND: 404,
            USERNAME_TAKEN: 409,
            ALREADY_IN_ROOM: 409,
          };
          return reply.code(status[error.code] ?? 400).send(hiveErrorBody(error));
        }
        throw error;
      }
    },
  );

  /**
   * 房主改一位访客在这个房间的权限（成员菜单「改权限…」）：能直接让 Agent 干活、能看执行过程、
   * 能看工作区文件、能再邀请别人，没给的项不变。只改这一个房间的这一行；他带进来的 Agent 跟着他。
   * 访客本人、访客发的链接进来的人都不能调（adminOnly）。关掉以后各项怎么算见 AccessStore.updatePermissions：
   * 服务端每次都按库里现在的值查，关掉看文件后已签发的临时链接也一起失效；已经派出去的任务照常跑完；
   * 关掉再邀请别人时，他发的链接没人用过的撤销、用过的不再收新人
   */
  app.patch<{ Params: { sessionId: string } }>("/api/guests/:sessionId", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const body = updateGuestRequestSchema.safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    try {
      const { session } = access.updatePermissions(request.params.sessionId, body.data, clock());
      // 成员列表里他那一行跟着变：房主的「改权限…」打开时是新值；他自己的页面收起执行过程、
      // 开关「代码」面板、去掉「邀请成员」（见网页 liveGuestAccess）
      refreshAccessPresence(access.familyOf(session.id));
      resendWorkspaceView(session);
      return { session: sessionView(access.resolve(session, clock())) };
    } catch (error) {
      if (error instanceof HiveError) {
        return reply
          .code(error.code === "SESSION_NOT_FOUND" ? 404 : 409)
          .send(hiveErrorBody(error));
      }
      throw error;
    }
  });

  /**
   * 房主暂停 / 恢复访客带进来的 Agent：暂停时立即断开，它在对方电脑上的进程照常隔几秒重连、
   * 被拒；恢复后下一次重连就回到房间。和「移出房间」不同，不用对方重新生成接入命令。
   */
  for (const action of ["pause", "resume"] as const) {
    app.post<{ Params: { sessionId: string } }>(
      `/api/guests/:sessionId/${action}`,
      async (request, reply) => {
        if (!adminOnly(request, reply)) return reply;
        try {
          const session = access.setPaused(request.params.sessionId, action === "pause");
          if (action === "pause") endSessionConnections([session.id], "paused");
          refreshAccessPresence([session.id]);
          return { session: sessionView(access.resolve(session, clock())) };
        } catch (error) {
          if (error instanceof HiveError) {
            return reply
              .code(error.code === "SESSION_NOT_FOUND" ? 404 : 409)
              .send(hiveErrorBody(error));
          }
          throw error;
        }
      },
    );
  }

  /** 访客为自己带入一个 Agent：同房间、同期限，访客到期或被移除时一起失效 */
  app.post("/api/guest-agents", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return reply;
    if (principal.kind !== "guest" || principal.access.kind !== "human") {
      return reply
        .code(403)
        .send({ ...errorText(serverText("error.guest.agentGuestOnly")), code: "GUEST_ONLY" });
    }
    const body = createGuestAgentRequestSchema.safeParse(request.body);
    if (!body.success || !/^[\p{L}\p{N}_.-]+$/u.test(body.data.username)) {
      return reply.code(400).send({
        ...errorText(serverText("error.name.agentFormat")),
        code: "INVALID_NAME",
      });
    }
    // 能进好几个房间的访客：带进哪个房间就跟着他在那个房间的那一行（期限、移出都跟着它）
    const grant = body.data.roomId ? principal.rooms.get(body.data.roomId) : homeGrant(principal);
    if (!grant) {
      return reply
        .code(403)
        .send({ ...errorText(serverText("error.auth.roomForbidden")), code: "ROOM_FORBIDDEN" });
    }
    const sponsor = grant.session;
    if (database.findParticipant(sponsor.roomId, body.data.username)) {
      return reply
        .code(409)
        .send({ ...errorText(serverText("error.name.taken")), code: "USERNAME_TAKEN" });
    }
    const { session, token } = access.createAgentSession(sponsor, body.data.username);
    return reply.code(201).send({
      token,
      command: guestAgentCommand(request, session, token),
      ...sessionView(access.resolve(session, clock())),
    });
  });

  /**
   * 访客带入的 Agent 自己退出房间（本机「带到别处的 Agent」里点「退出房间」、hive leave --leave-room）：
   * 用它自己的凭证撤销自己的访客 Agent 会话，断开连接，之后这个凭证不能再用；历史消息保留。
   */
  app.post("/api/guest-agents/leave", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return reply;
    if (principal.kind !== "guest" || principal.access.kind !== "agent") {
      return reply
        .code(403)
        .send({ ...errorText(serverText("error.guest.agentLeaveOnly")), code: "GUEST_AGENT_ONLY" });
    }
    const session = homeGrant(principal).session;
    access.revoke(session.id);
    const family = access.familyOf(session.id);
    endSessionConnections(family, "revoked");
    refreshAccessPresence(family);
    return { left: true, roomId: session.roomId, username: session.username };
  });

  /**
   * 交接码：访客把自己的身份交给另一个页面（本机 Hive 替网页版加入别人的房间后，在新标签页打开
   * `本站/#房间?handoff=码`，那一页用码换回身份存进自己的 localStorage，不用再填名字）。
   * 码只在内存里，60 秒有效、只能用一次；换回的就是原来的访客令牌，到期、被移出时一起失效。
   * 码是 32 字节随机数，猜不到；每个令牌最多同时挂 5 个、总共最多 1000 个，旧的先丢
   */
  const HANDOFF_TTL_MS = 60_000;
  const HANDOFF_PER_TOKEN = 5;
  const HANDOFF_MAX = 1_000;
  const handoffs = new Map<string, { token: string; expiresAt: number }>();
  function pruneHandoffs(now: number): void {
    for (const [code, entry] of handoffs) if (entry.expiresAt <= now) handoffs.delete(code);
  }

  app.post("/api/guest-handoff", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return reply;
    const token = bearerToken(request);
    if (
      principal.kind !== "guest" ||
      principal.access.kind !== "human" ||
      !token ||
      !isGuestToken(token)
    ) {
      return reply.code(403).send({
        ...errorText(serverText("error.guest.handoffGuestOnly")),
        code: "GUEST_ONLY",
      });
    }
    const now = clock();
    pruneHandoffs(now);
    const mine = [...handoffs].filter(([, entry]) => entry.token === token);
    for (const [code] of mine.slice(0, Math.max(0, mine.length - HANDOFF_PER_TOKEN + 1)))
      handoffs.delete(code);
    while (handoffs.size >= HANDOFF_MAX) handoffs.delete(handoffs.keys().next().value!);
    const code = randomBytes(32).toString("base64url");
    const expiresAt = now + HANDOFF_TTL_MS;
    handoffs.set(code, { token, expiresAt });
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  });

  app.post("/api/guest-handoff/redeem", async (request, reply) => {
    const body = guestHandoffRedeemRequestSchema.safeParse(request.body);
    const invalid = () =>
      reply.code(410).send({
        ...errorText(serverText("error.guest.handoffInvalid")),
        code: "HANDOFF_INVALID",
      });
    if (!body.success) return invalid();
    const now = clock();
    const entry = handoffs.get(body.data.code);
    // 用一次就作废，换不成（过期、身份已失效）也一样
    handoffs.delete(body.data.code);
    if (!entry || entry.expiresAt <= now) return invalid();
    const resolved = access.resolveToken(entry.token, now);
    const principal = resolved ? guestPrincipal(resolved) : undefined;
    if (!principal || principal.access.kind !== "human") return invalid();
    return { token: entry.token, ...guestView(principal) };
  });

  function connectedMcpAgent(request: {
    headers: Record<string, string | string[] | undefined>;
  }): Participant | undefined {
    const principal = principalForToken(
      bearerToken(request as { headers: { authorization?: string } }),
    );
    if (!principal) return undefined;
    const roomId = identityHeader(request.headers["x-hive-room"]);
    const username = identityHeader(request.headers["x-hive-agent-name"]);
    if (!roomId || !username) return undefined;
    // 访客 Agent 的凭证只代表它自己：房间与名字都必须对上，访客本人的凭证不能用来调 Agent 工具
    if (
      principal.kind === "guest" &&
      (principal.access.kind !== "agent" ||
        !principal.rooms.has(roomId) ||
        principal.access.username.toLocaleLowerCase() !== username.toLocaleLowerCase())
    ) {
      return undefined;
    }
    const connection = onlineAgent(roomId, username);
    return connection?.participant?.type === "agent" ? connection.participant : undefined;
  }

  /** 交给模型看的图片上限：多数看图接口按 base64 后约 5 MB 计 */
  const MCP_IMAGE_MAX_BYTES = 3_750_000;

  async function readAttachmentForAgent(
    agent: Participant,
    input: { id: string; offset: number; maxBytes: number },
  ): Promise<AttachmentReadResult> {
    const item = attachments.get(input.id);
    const message = item?.messageId ? database.getMessage(item.messageId) : undefined;
    if (!item || item.roomId !== agent.roomId || item.revokedAt || !message || message.deletedAt) {
      throw new HiveError("ATTACHMENT_NOT_FOUND", serverText("error.attachment.notInRoom"));
    }
    const attachment = publicAttachment(item);
    if (item.kind === "image") {
      if (item.size > MCP_IMAGE_MAX_BYTES) {
        return {
          kind: "file",
          attachment,
          note: "图片超过 3.75 MB，无法作为图片内容返回；如果你能读取本机文件，请用提示里给出的本地路径。",
        };
      }
      return {
        kind: "image",
        attachment,
        data: (await userFsPromises.readFile(item.filePath)).toString("base64"),
      };
    }
    if (item.kind !== "text") {
      return {
        kind: "file",
        attachment,
        note: "二进制文件，无法以文本读取；如果你能读取本机文件，请用提示里给出的本地路径。",
      };
    }
    const handle = await userFsPromises.open(item.filePath, "r");
    try {
      const buffer = Buffer.alloc(Math.min(input.maxBytes, Math.max(0, item.size - input.offset)));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, input.offset);
      let end = bytesRead;
      // 不在多字节字符中间截断：回退到最后一个完整字符的边界
      if (end > 0 && input.offset + end < item.size) {
        let lead = end - 1;
        while (lead > 0 && end - lead < 4 && (buffer[lead]! & 0xc0) === 0x80) lead -= 1;
        const first = buffer[lead]!;
        const length = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
        if (lead + length > end) end = lead;
      }
      const next = input.offset + end;
      return {
        kind: "text",
        attachment,
        text: buffer.subarray(0, end).toString("utf8"),
        nextOffset: next < item.size ? next : null,
      };
    } finally {
      await handle.close();
    }
  }

  /* ---------- 附件：HTTP 上传与鉴权下载，WebSocket 只传附件 ID ---------- */

  /** 房主与本机 Agent 共用一个上传者身份；访客按会话区分，看不到彼此待发的附件 */
  function uploaderOf(principal: Principal): string {
    if (principal.kind === "admin") return "admin";
    // 访客本人按身份（各房间同一个人）；升级前的访客身份 ID 就是原来那一行的 ID，待发的附件接得上
    return `guest:${principal.access.identity?.id ?? homeGrant(principal).session.id}`;
  }

  function attachmentError(reply: FastifyReply, error: unknown) {
    const hiveError = error instanceof HiveError ? error : undefined;
    const status =
      hiveError?.code === "ATTACHMENT_TOO_LARGE"
        ? 413
        : hiveError?.code === "UPLOAD_RATE_LIMIT"
          ? 429
          : hiveError?.code?.endsWith("_QUOTA")
            ? 413
            : hiveError
              ? 400
              : 500;
    return reply
      .code(status)
      .send(
        hiveError
          ? hiveErrorBody(hiveError)
          : { ...errorText(serverText("error.attachment.failed")), code: "ATTACHMENT_FAILED" },
      );
  }

  /**
   * 读权限：撤回的不再提供；还没发出的只有上传者本人能读；发出后按所在房间的权限。
   * 内容相同的文件共享磁盘，但每条记录各自鉴权。
   */
  function readableAttachment(
    principal: Principal,
    id: string,
  ): { item: StoredAttachment } | { status: number; code: string; error: string } {
    const item = attachments.get(id);
    if (!item)
      return {
        status: 404,
        code: "ATTACHMENT_NOT_FOUND",
        ...errorText(serverText("error.attachment.notFound")),
      };
    if (!canAccessRoom(principal, item.roomId)) {
      return {
        status: 403,
        code: "ROOM_FORBIDDEN",
        ...errorText(serverText("error.auth.roomForbidden")),
      };
    }
    if (item.revokedAt) {
      return {
        status: 410,
        code: "ATTACHMENT_REVOKED",
        ...errorText(serverText("error.attachment.messageRecalled")),
      };
    }
    if (!item.messageId) {
      if (item.uploader !== uploaderOf(principal)) {
        return {
          status: 404,
          code: "ATTACHMENT_NOT_FOUND",
          ...errorText(serverText("error.attachment.notFound")),
        };
      }
      if (Date.parse(item.expiresAt) <= clock()) {
        return {
          status: 410,
          code: "ATTACHMENT_EXPIRED",
          ...errorText(serverText("error.attachment.expired")),
        };
      }
    }
    return { item };
  }

  app.post<{ Params: { roomId: string } }>(
    "/api/rooms/:roomId/attachments",
    async (request, reply) => {
      const roomId = roomParamsSchema.parse(request.params).roomId;
      const principal = guard(request, reply, roomId);
      if (!principal) return;
      if (!database.getRoom(roomId)) {
        return reply
          .code(404)
          .send({ ...errorText(serverText("error.room.notFound")), code: "ROOM_NOT_FOUND" });
      }
      return uploadAttachment(request, reply, roomId, uploaderOf(principal));
    },
  );

  /** 移除还没发出的附件（上传队列里点 ×） */
  app.delete<{ Params: { id: string } }>("/api/attachments/:id", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return;
    const id = z.string().uuid().safeParse(request.params.id);
    const pending = id.success && attachments.get(id.data);
    if (!pending || !attachments.discardPending(pending.id, uploaderOf(principal))) {
      return reply.code(404).send({
        ...errorText(serverText("error.attachment.pendingNotFound")),
        code: "ATTACHMENT_NOT_FOUND",
      });
    }
    attachmentSpace.refresh(pending.roomId);
    return reply.code(204).send();
  });

  /**
   * 下载原件：只接受 Authorization 头（不接受 URL 里的凭证）。
   * 图片按嗅探出的类型内联；其余一律 attachment 下载，并用 nosniff + sandbox CSP 防止被当网页执行。
   */
  app.get<{ Params: { id: string } }>("/api/attachments/:id", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return;
    const id = z.string().uuid().safeParse(request.params.id);
    if (!id.success) {
      return reply.code(404).send({
        ...errorText(serverText("error.attachment.notFound")),
        code: "ATTACHMENT_NOT_FOUND",
      });
    }
    const result = readableAttachment(principal, id.data);
    if (!("item" in result)) {
      return reply.code(result.status).send({ error: result.error, code: result.code });
    }
    const { item } = result;
    return downloadAttachment(reply, item);
  });

  async function uploadAttachment(
    request: FastifyRequest,
    reply: FastifyReply,
    roomId: string,
    uploader: string,
  ) {
    if (!request.isMultipart()) {
      return reply.code(415).send({
        ...errorText(serverText("error.attachment.multipartRequired")),
        code: "MULTIPART_REQUIRED",
      });
    }
    try {
      attachments.checkRate(uploader);
      // Content-Length 还包括 multipart 边界、文件名和字段头。给封装留余量，临界值以实际文件大小为准。
      const declared = Number(request.headers["content-length"] ?? 0);
      attachments.checkQuota(
        roomId,
        uploader,
        Number.isFinite(declared) ? Math.max(0, declared - 64 * 1024) : 0,
      );
      const file = await request.file();
      if (!file) {
        return reply.code(400).send({
          ...errorText(serverText("error.attachment.fileRequired")),
          code: "FILE_REQUIRED",
        });
      }
      const stored = await attachments.save({
        roomId,
        uploader,
        name: file.filename,
        stream: file.file,
        truncated: () => file.file.truncated,
      });
      return reply.code(201).send({
        ...publicAttachment(stored),
        roomId: stored.roomId,
        expiresAt: stored.expiresAt,
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "FST_REQ_FILE_TOO_LARGE") {
        return attachmentError(
          reply,
          new HiveError("ATTACHMENT_TOO_LARGE", serverText("error.attachment.tooLarge")),
        );
      }
      // 客户端中途取消：连接已断开，不再回复
      if (request.raw.socket?.destroyed) return reply.hijack();
      if (error instanceof HiveError && error.code === "ROOM_ATTACHMENT_QUOTA") {
        return reply.code(413).send({
          ...hiveErrorBody(error),
          attachmentBytes: attachments.roomStats(roomId).bytes,
          attachmentQuotaBytes: attachments.roomQuota(roomId),
        });
      }
      return attachmentError(reply, error);
    }
  }

  function downloadAttachment(reply: FastifyReply, item: StoredAttachment) {
    if (!userFs.existsSync(item.filePath)) {
      return reply
        .code(410)
        .send({ ...errorText(serverText("error.attachment.gone")), code: "ATTACHMENT_GONE" });
    }
    const inline = item.kind === "image";
    reply
      .header("Content-Type", item.kind === "text" ? "text/plain; charset=utf-8" : item.mime)
      .header("Content-Length", String(item.size))
      .header(
        "Content-Disposition",
        `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(item.name)}`,
      )
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'; sandbox")
      .header("Cache-Control", "private, no-store")
      .header("X-Hive-Attachment-Sha256", item.sha256);
    return reply.send(userFs.createReadStream(item.filePath));
  }

  registerMobileRoutes(app, {
    devices: mobileDevices,
    db: database,
    attachments,
    avatarOf,
    isOwner: mobileOwner,
    waiting: waitingForQuestion,
    post: createAndDispatchMessage,
    answer: submitAnswer,
    cancel: cancelInvocation,
    upload: uploadAttachment,
    download: downloadAttachment,
    read: (roomId, seq) => {
      const rooms = database.advanceReadPositions(
        "owner",
        { [roomId]: seq },
        new Date(clock()).toISOString(),
      );
      if (Object.keys(rooms).length) sendReadState("owner", { type: "read-state.changed", rooms });
    },
  });

  /**
   * HTML 附件预览：Agent（也可能是访客的 Agent）写的网页绝不能以网页本身的源运行，否则能读到
   * localStorage 里的登录凭证。所以先凭现有读权限换一个短时 token，再用不需要鉴权的预览地址
   * 返回原文，响应带 CSP sandbox（不含 allow-same-origin）：浏览器把它当成不透明源，即使在新标签页
   * 直接打开也读不到网页的存储、发请求也带不上凭证。token 只在内存里，几分钟后失效。
   */
  const previewTokens = new Map<
    string,
    { attachmentId: string; expiresAt: number; ancestor?: string }
  >();
  const PREVIEW_TTL_MS = 5 * 60_000;
  /** 只接受 http(s) 的源，原样规范化（防止往 CSP 里塞别的指令） */
  const frameAncestorOf = (origin: string | undefined): string | undefined => {
    if (!origin) return undefined;
    try {
      const url = new URL(origin);
      return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
    } catch {
      return undefined;
    }
  };
  if (pluginRegistry)
    registerPluginRoomRoutes(app, {
      registry: pluginRegistry,
      authorizeRoom: (request, reply, roomId) => {
        const principal = guard(request, reply, roomId);
        return principal ? (principal.kind === "admin" ? "owner" : "guest") : undefined;
      },
      frameAncestorOf,
    });
  const isHtmlAttachment = (item: StoredAttachment) =>
    /\.html?$/i.test(item.name) || item.mime.startsWith("text/html");

  app.post<{ Params: { id: string } }>("/api/attachments/:id/preview", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return;
    const id = z.string().uuid().safeParse(request.params.id);
    if (!id.success) {
      return reply.code(404).send({
        ...errorText(serverText("error.attachment.notFound")),
        code: "ATTACHMENT_NOT_FOUND",
      });
    }
    const result = readableAttachment(principal, id.data);
    if (!("item" in result)) {
      return reply.code(result.status).send({ error: result.error, code: result.code });
    }
    if (!isHtmlAttachment(result.item)) {
      return reply.code(415).send({
        ...errorText(serverText("error.attachment.previewUnsupported")),
        code: "PREVIEW_UNSUPPORTED",
      });
    }
    const now = clock();
    for (const [token, entry] of previewTokens) {
      if (entry.expiresAt <= now) previewTokens.delete(token);
    }
    const token = randomBytes(24).toString("base64url");
    // 网页和 Server 不同源时（开发时的 Vite、单独部署的前端），iframe 的父页面就是发起申请的那个源：
    // 记下来放进 frame-ancestors，否则预览页在弹窗里被浏览器拒绝嵌入
    const ancestor = frameAncestorOf(request.headers.origin);
    previewTokens.set(token, {
      attachmentId: result.item.id,
      expiresAt: now + PREVIEW_TTL_MS,
      ...(ancestor ? { ancestor } : {}),
    });
    return reply
      .header("Cache-Control", "no-store")
      .send({ url: `/api/attachment-previews/${token}` });
  });

  app.get<{ Params: { token: string } }>(
    "/api/attachment-previews/:token",
    async (request, reply) => {
      const entry = previewTokens.get(request.params.token);
      const item =
        entry && entry.expiresAt > clock() ? attachments.get(entry.attachmentId) : undefined;
      if (!entry || !item || item.revokedAt || !userFs.existsSync(item.filePath)) {
        if (entry && entry.expiresAt <= clock()) previewTokens.delete(request.params.token);
        return reply
          .code(404)
          .header("Content-Type", "text/plain; charset=utf-8")
          .header("Content-Security-Policy", "default-src 'none'; sandbox")
          .send(zhText(serverText("error.attachment.previewExpired")));
      }
      reply
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Disposition", "inline")
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        // 先设好 CSP，onSend 里网页自己的 CSP 只在没有时才加，不会覆盖这条
        .header(
          "Content-Security-Policy",
          [
            "sandbox allow-scripts allow-popups allow-forms allow-modals",
            "default-src https: data: blob:",
            "script-src 'unsafe-inline' 'unsafe-eval' https: blob:",
            "style-src 'unsafe-inline' https:",
            "img-src https: data: blob:",
            "font-src https: data:",
            "media-src https: data: blob:",
            "connect-src https:",
            `frame-ancestors 'self'${entry.ancestor ? ` ${entry.ancestor}` : ""}`,
            "base-uri 'none'",
          ].join("; "),
        );
      return reply.send(userFs.createReadStream(item.filePath));
    },
  );

  /**
   * 与 Server 同在一台电脑上的房主 Agent 直接拿 Server 存的那份文件路径，不再下载第二份；
   * 远程 Bridge 拿不到这个接口，改为下载到自己机器上的缓存。
   */
  app.get<{ Params: { id: string } }>("/api/attachments/:id/local-path", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return;
    if (principal.kind !== "admin" || !isLocalNetwork(request).local) {
      return reply
        .code(403)
        .send({ ...errorText(serverText("error.attachment.localOnly")), code: "LOCAL_ONLY" });
    }
    const id = z.string().uuid().safeParse(request.params.id);
    const result = id.success
      ? readableAttachment(principal, id.data)
      : {
          status: 404,
          code: "ATTACHMENT_NOT_FOUND",
          ...errorText(serverText("error.attachment.notFound")),
        };
    if (!("item" in result)) {
      return reply.code(result.status).send({ error: result.error, code: result.code });
    }
    if (!result.item.messageId || !userFs.existsSync(result.item.filePath)) {
      return reply.code(404).send({
        ...errorText(serverText("error.attachment.notFound")),
        code: "ATTACHMENT_NOT_FOUND",
      });
    }
    return { path: result.item.filePath, sha256: result.item.sha256 };
  });

  async function taskWorkspaceResponse(
    request: FastifyRequest,
    reply: FastifyReply,
    messageIds: string[],
    options: { settled?: boolean } = {},
  ) {
    const participant = connectedMcpAgent(request);
    if (!participant) {
      reply.code(401).send({ error: "Online local agent required" });
      return undefined;
    }
    try {
      const configured = localAgents?.list().find((item) => item.name === participant.username);
      if (
        !isLocalNetwork(request.raw).local ||
        guestSessionOf(participant) ||
        !configured ||
        configured.access === "read-only"
      ) {
        reply
          .code(403)
          .send({ error: "Writable local agent required", code: "LOCAL_AGENT_REQUIRED" });
        return undefined;
      }
      const tasks: Array<{
        messageId: string;
        invocationId: string;
        ownerName: string;
        sessionScope: string;
        ancestorIds: string[];
        earlierIds: string[];
      }> = [];
      for (const messageId of messageIds) {
        const invocation = database.getInvocationFor(messageId, participant.id);
        // 结果未知（timed_out）还没人收起时，Agent 可能仍在做：比如等模型服务恢复后接着做，
        // 迟到的进度和结果照常落定，这一轮的任务目录也要照常能复核；人收起后才不再替它选目录。
        // 同房间这个 Agent 后来的任务做完时，Server 会自己把结果未知标成「已被取代」：那只是猜它不做了，
        // 不是人收起的，Agent 排在别的任务后面等着接着做时也会被这样标上，照常能复核（be86c9d8）。
        // settled：这一轮已经跑完，Bridge 只是复核执行期间有没有换任务目录，不是拿它开工。
        // 一轮里合并的几条消息，有的可能在执行中途就结束了（提问被人先回答、续到了新调用，或被人停止），
        // 这时仍按这个 Agent 自己的调用照常回目录，不能因为其中一条已结束就让整轮变成结果未知
        const closed =
          invocation?.status === "timed_out"
            ? invocation.resolution?.kind === "dismissed"
            : Boolean(invocation?.resolution);
        if (
          !invocation ||
          (!options.settled &&
            (closed ||
              invocation.finishedAt ||
              !["queued", "running", "waiting_human", "timed_out"].includes(invocation.status)))
        ) {
          reply.code(409).send({ error: "An active task is required" });
          return undefined;
        }
        const ancestors = database.invocationAncestors(invocation.id);
        // 别的房间替房主转来的任务也算房主的：照样能建任务线（hive_worktree_create 用同一套判断）
        const { requester: owner } = chainOwner([invocation, ...ancestors]);
        // 只有同一件活的上游才沿用它的任务目录；委派链再往上是这个 Agent 之前的别的活，单独交给选目录时说明
        const work = new Set(database.workAncestors(invocation.id).map((item) => item.id));
        // 访客发起的：邀请时允许了直接让 Agent 干活的照样有任务目录（hive_worktree_create 放行的同一批人）
        const guest = owner ? guestSessionOf(owner) : undefined;
        if (owner && (!guest || trustedGuest(guest)))
          tasks.push({
            messageId,
            invocationId: invocation.id,
            ownerName: worktreeOwner(invocation, participant, owner).username,
            sessionScope: invocation.sessionId ?? "main",
            ancestorIds: [...work],
            earlierIds: ancestors.filter((item) => !work.has(item.id)).map((item) => item.id),
          });
      }
      if (tasks.length) worktreeRuntimeAgents.add(participant.id);
      const workspace = database.getRoom(participant.roomId)?.workspace;
      const selections = workspace
        ? await worktrees.runtimeWorkspaces(workspace, participant, tasks)
        : new Map();
      const chosen: Record<string, unknown> = {};
      // 没沿用「上次用的任务目录」的说明：Bridge 写进这次开工的提示和任务卡片，Agent 不会不知情地落到默认目录
      const notices: Record<string, { kind: "focus_dropped"; path: string; reason: string }> = {};
      for (const id of messageIds) {
        const task = tasks.find((item) => item.messageId === id);
        const selection = task ? selections.get(task.invocationId) : undefined;
        if (selection && "focusDropped" in selection) {
          chosen[id] = null;
          notices[id] = {
            kind: "focus_dropped",
            path: selection.focusDropped.path,
            reason: selection.focusDropped.reason,
          };
        } else chosen[id] = selection ?? null;
      }
      return { worktrees: chosen, ...(Object.keys(notices).length ? { notices } : {}) };
    } catch (error) {
      // git 超时只是机器忙，Bridge 收到 503 会等一会儿再问；身份不符、目录被换等仍是 403，直接失败。
      // 只把我们自己写的原因（HiveError）交出去，其它异常的原文可能夹着本机细节，只记日志
      const busy = error instanceof HiveError && error.code === "WORKTREE_GIT_LIMIT";
      if (!(error instanceof HiveError))
        request.log.warn({ err: error }, "task workspace lookup failed");
      reply
        .code(busy ? 503 : 403)
        .send(
          error instanceof HiveError
            ? { error: error.message, code: error.code }
            : { error: "Task workspace lookup failed", code: "WORKTREE_LOOKUP_FAILED" },
        );
      return undefined;
    }
  }

  app.get<{ Querystring: { messageId?: string } }>(
    "/api/agent/worktree",
    async (request, reply) => {
      const parsed = z.string().uuid().safeParse(request.query.messageId);
      if (!parsed.success) return reply.code(400).send({ error: "Invalid message ID" });
      const response = await taskWorkspaceResponse(request, reply, [parsed.data]);
      if (!response) return reply;
      const notice = response.notices?.[parsed.data];
      return { worktree: response.worktrees[parsed.data], ...(notice ? { notice } : {}) };
    },
  );
  app.post<{ Body: unknown }>("/api/agent/worktree", async (request, reply) => {
    const parsed = z
      .object({
        messageIds: z.array(z.string().uuid()).min(1).max(100),
        settled: z.boolean().optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid message IDs" });
    const response = await taskWorkspaceResponse(
      request,
      reply,
      [...new Set(parsed.data.messageIds)],
      { settled: parsed.data.settled === true },
    );
    return response ?? reply;
  });

  app.post("/mcp", async (request, reply) => {
    const participant = connectedMcpAgent(request);
    if (!participant) {
      return reply.code(401).send({
        jsonrpc: "2.0",
        error: {
          code: -32001,
          message:
            "Hive MCP requires a valid Bearer token and an online Agent identity in X-Hive-Room / X-Hive-Agent-Name.",
        },
        id: null,
      });
    }
    /** 本机和房主令牌接入的 Agent 与房主共用 admin；访客带入的 Agent 按它的访客会话 */
    const mcpUploader = () => {
      const principal = requestPrincipal(request);
      return principal ? uploaderOf(principal) : "admin";
    };
    // 本次工具调用（包括等待后附上的新消息）固定使用发起那一轮的会话。
    // 并发子会话通过 X-Hive-Session 精确归属；旧版单会话 Bridge 省略该头时退回单槽判断。
    const rawSessionHeader = identityHeader(request.headers["x-hive-session"]);
    if (
      rawSessionHeader !== undefined &&
      !roomSessionScopeSchema.safeParse(rawSessionHeader).success
    ) {
      return reply.code(400).send({
        jsonrpc: "2.0",
        error: { code: -32602, message: "Invalid X-Hive-Session header." },
        id: null,
      });
    }
    const requestedScope = rawSessionHeader;
    const connection = onlineAgent(participant.roomId, participant.username);
    const turnsBySession = connection?.turnsBySession;
    const turn =
      requestedScope !== undefined && turnsBySession
        ? turnsBySession.get(requestedScope)
        : connection?.turn;
    const batch = executingBatch(participant, requestedScope);
    const trigger = batch && inferExecutingParent(participant, batch);
    const isCurrentTurn = () => {
      if (onlineAgent(participant.roomId, participant.username) !== connection) return false;
      if (requestedScope !== undefined && turnsBySession) {
        if (connection?.turnsBySession?.get(requestedScope) !== turn) return false;
        return Boolean(turn && batch && trigger);
      }
      if (connection?.turnsBySession && connection.turnsBySession.size > 1) return false;
      if (connection?.turn !== turn) return false;
      return Boolean(batch && (!turn || trigger));
    };
    const sessionId =
      requestedScope !== undefined
        ? requestedScope === "main"
          ? undefined
          : requestedScope
        : trigger?.sessionId;
    const scope = sessionId ?? "main";
    const actionsTask = () => {
      if (!isCurrentTurn())
        throw new HiveError(
          "NOT_EXECUTING",
          serverText("error.room.outsideTask", { action: serverText("action.actionsWatch") }),
        );
      const { requester, parent } = ownerTask(
        participant,
        serverText("action.actionsWatch"),
        { relay: "forbid" },
        requestedScope,
      );
      return { requester, parent, agent: participant };
    };
    const repositories =
      actionsWatches &&
      !guestSessionOf(participant) &&
      request.headers["x-hive-tools"] !== "compact"
        ? github.inRoom(participant.roomId).map((grant) => grant.repository)
        : [];
    const mcpServer = createHiveMcpServer({
      compact: request.headers["x-hive-tools"] === "compact",
      roomId: participant.roomId,
      username: participant.username,
      isCurrentTurn,
      turnRejectionReason: () =>
        !requestedScope && connection?.turnsBySession && connection.turnsBySession.size > 1
          ? zhText(serverText("error.mcp.sessionHeaderRequired"))
          : undefined,
      // 只读当前话题：开启新话题或清空房间后，之前的消息不再作为 Agent 的上下文
      readMessages: (afterSeq, limit) => ({
        messages: database
          .getMessages(
            participant.roomId,
            Math.max(afterSeq, database.currentTopicSeq(participant.roomId, scope) - 1),
            limit,
            scope,
          )
          .filter((message) => !message.deletedAt),
        latestSeq: database.latestSeq(participant.roomId, scope),
      }),
      readMessage: (id) => {
        const message = database.getMessage(id);
        const topic = database.currentTopicSeq(participant.roomId, scope);
        // 长消息在提示中可能只有索引。只允许补读创建时明确带进来的那一条。
        const source =
          sessionId &&
          !topic &&
          database.session(participant.roomId, sessionId)?.source_message_id === id;
        if (
          !message ||
          message.roomId !== participant.roomId ||
          message.deletedAt ||
          (message.sessionId !== sessionId && !source) ||
          message.seq < topic
        ) {
          throw new HiveError("MESSAGE_NOT_FOUND", serverText("error.message.unreadable"));
        }
        return message;
      },
      questionReplyId: (question) => {
        if (question.sessionId !== sessionId || !question.parentMessageId || question.withdrawn)
          return undefined;
        const task = database.getInvocationFor(question.parentMessageId, question.senderId);
        if (
          task?.questionMessageId !== question.id ||
          !task.finishedAt ||
          !task.replyMessageId ||
          !isCurrentQuestion(question, task)
        )
          return undefined;
        // 仅服务端发卡时写明了答复的提问可关联前面的答复。旧卡的 Bridge 上报仍须晚于提问。
        const reply = database.getMessage(task.replyMessageId);
        if (
          !reply ||
          reply.deletedAt ||
          reply.kind ||
          reply.roomId !== question.roomId ||
          reply.sessionId !== question.sessionId ||
          (reply.seq <= question.seq &&
            (question.replyToMessageId !== reply.id ||
              reply.seq < database.currentTopicSeq(participant.roomId, scope))) ||
          reply.createdAt > task.finishedAt ||
          reply.senderId !== question.senderId ||
          !reply.parentMessageId
        )
          return undefined;
        // 合批时答复只能挂在一条触发消息下。另一条调用必须在同一会话中也交付了这份答复。
        if (reply.parentMessageId !== question.parentMessageId) {
          const parent = database.getInvocationFor(reply.parentMessageId, question.senderId);
          if (
            !parent ||
            parent.roomId !== task.roomId ||
            parent.laneKey !== task.laneKey ||
            parent.replyMessageId !== reply.id ||
            (parent.status !== "completed" && parent.status !== "waiting_human") ||
            !parent.startedAt ||
            parent.startedAt > reply.createdAt ||
            !parent.finishedAt ||
            parent.finishedAt < reply.createdAt ||
            database.questionAttempt(question.id) === undefined
          )
            return undefined;
        }
        // 旧版可能在交付的同一毫秒用补充消息覆盖了答复。有更早的候选时无法确定原文，回退到提问。
        if (
          reply.createdAt === task.finishedAt &&
          database.questionAttempt(question.id) === undefined &&
          database.hasEarlierReply(question, reply.seq)
        )
          return undefined;
        return reply.id;
      },
      listMembers: () => participantsOf(participant.roomId),
      sendMessage: async ({ progress, toImGroup, attachmentIds, ...input }) => {
        if (
          trigger &&
          input.parentMessageId &&
          (database.getMessage(input.parentMessageId)?.sessionId !== sessionId ||
            (turn && !batch?.some((item) => item.messageId === input.parentMessageId)))
        )
          throw new HiveError("SESSION_MISMATCH", serverText("error.request.invalid"));
        // 发进群：先核对是房主本人发起的任务、房间有现在能发的群，不行就整条都不发（房间里也不出现）
        const requester = toImGroup
          ? imGroupPostTask(participant, requestedScope).requester
          : undefined;
        if (toImGroup) imHub.checkGroupPost(participant.roomId);
        // 重试同一条（同一个 clientMessageId）直接用已发的那条，不再复制附件
        const sent = database.findMessageByClientId(participant.id, input.clientMessageId);
        if (sent && trigger && sent.sessionId !== sessionId)
          throw new HiveError("SESSION_MISMATCH", serverText("error.request.invalid"));
        // 提问卡跟在最终回复后面。分析改用这个工具发，中间隔着别的消息，人看到卡片时要往回翻
        if (!sent && !progress) {
          for (const invocation of batch ?? []) {
            const draft = database.deferredQuestion(invocation);
            if (draft)
              throw new ToolInputError(
                `这条没有发出。已登记调研提问（questionMessageId=${draft.id}），提问卡只随最终回复发出，请把完整分析直接写进最终回复。中途进度传 progress=true，进度不算交付分析。确实要先用本工具发，就先用 hive_question_withdraw 收回登记，发完再省略 afterReply 直接提问。`,
              );
          }
        }
        // 到消息和附件落库为止不让出执行权，同键重试直接复用已提交的消息。
        const forward = attachmentIds?.length
          ? { ids: attachmentIds, uploader: mcpUploader() }
          : undefined;
        if (!isCurrentTurn())
          throw new HiveError("SESSION_MISMATCH", serverText("error.request.invalid"));
        let message: ChatMessage;
        if (sent) message = sent;
        else if (progress) message = sendProgress(participant, input, requestedScope, forward);
        else if (input.parentMessageId) {
          message = createAndDispatchMessage(participant, input, {
            fromTool: true,
            forward,
          }).message;
        } else {
          const parent = trigger;
          message = createAndDispatchMessage(
            participant,
            {
              ...input,
              ...(parent ? { parentMessageId: parent.id } : sessionId ? { sessionId } : {}),
            },
            { inferredParent: Boolean(parent), forward },
          ).message;
        }
        if (!requester) return { message };
        const imGroups = await imHub.postToGroups(message, {
          agent: participant.username,
          requester: requester.username,
        });
        return { message, imGroups };
      },
      readWhiteboard: () => database.listWhiteboard(participant.roomId),
      ...(pluginRecords
        ? {
            plugins: {
              records: pluginRecords,
              actor: () => {
                const connection = onlineAgent(participant.roomId, participant.username);
                const principal = requestPrincipal(request);
                if (
                  !principal ||
                  connection?.participant?.id !== participant.id ||
                  connection.principal?.kind !== principal.kind ||
                  connectedMcpAgent(request)?.id !== participant.id ||
                  !ensureActive(connection)
                )
                  throw new PluginDataError("PERMISSION_DENIED", "Online room agent required");
                return pluginActor(participant, principal);
              },
            },
          }
        : {}),
      listTodos: () => database.listTodos(participant.roomId),
      addTodo: (input) => {
        if (requestPrincipal(request)?.kind !== "admin")
          throw new HiveError("OWNER_ONLY", serverText("error.auth.ownerOnly"));
        const todo = database.addTodo(participant, input);
        broadcast(participant.roomId, { type: "todo.updated", todo });
        return todo;
      },
      updateTodo: (id, input) => {
        if (requestPrincipal(request)?.kind !== "admin")
          throw new HiveError("OWNER_ONLY", serverText("error.auth.ownerOnly"));
        const todo = database.updateTodo(participant.roomId, id, input);
        broadcast(participant.roomId, { type: "todo.updated", todo });
        return todo;
      },
      updateWhiteboard: async (input) => {
        if (input.claim) {
          const workspace = localWorktreeAgent(
            participant,
            isLocalNetwork(request.raw).local,
            false,
          );
          const repository = await worktreeRepository(workspace);
          const claimed = await worktreeRepository(input.claim.repo);
          if (repository.commonDir !== claimed.commonDir)
            throw new HiveError(
              "WORKTREE_REPOSITORY_INVALID",
              serverText("error.worktree.repository", { reason: input.claim.repo }),
            );
          input.claim = { repo: repository.repo, branch: input.claim.branch };
        }
        const source = trigger;
        const result = database.upsertWhiteboardEntry(participant, {
          ...input,
          ...(source ? { source: { id: source.id, seq: source.seq } } : {}),
        });
        if (result.changed) {
          broadcast(participant.roomId, { type: "whiteboard.updated", entry: result.entry });
          for (const entryId of result.evicted) {
            broadcast(participant.roomId, {
              type: "whiteboard.removed",
              roomId: participant.roomId,
              entryId,
            });
          }
        }
        return { entry: result.entry, changed: result.changed };
      },
      createWorktree: async (input) => {
        const workspace = localWorktreeAgent(participant, isLocalNetwork(request.raw).local, true);
        const { invocation, requester } = ownerTask(
          participant,
          serverText("action.worktree"),
          { guests: "allowAgents" },
          requestedScope,
        );
        const handoff = worktreeRuntimeAgents.has(participant.id);
        if (
          !handoff &&
          localAgents!.list().find((item) => item.name === participant.username)!.access ===
            "workspace"
        )
          throw new HiveError(
            "WORKTREE_RUNTIME_REQUIRED",
            serverText("error.worktree.runtimeRequired"),
          );
        const ids = (batch ?? []).map((item) => item.id);
        const created = await worktrees.create(
          workspace,
          participant,
          // 回答提问接着做的那一轮：同一个 slug 照常复用提问那件活的任务目录，不因换了个名字回答就冲突
          worktreeOwner(invocation, participant, requester).username,
          ids,
          input,
          scope,
        );
        return {
          ...created,
          requiresWorkspaceApproval: false,
          runtimeHandoff: handoff
            ? "Finish this setup turn without editing files. The managed local Bridge will close this runtime and continue in a new session whose cwd is this exact checkout, retaining your existing access mode. Workspace mode does not grant the -wt parent or sibling checkouts. Do not cd the existing session into a different checkout."
            : "This Bridge does not support automatic directory handoff. Full-access agents must explicitly execute commands in the returned path; do not move an old session to another checkout.",
        };
      },
      listWorktrees: () =>
        worktrees.list(localWorktreeAgent(participant, isLocalNetwork(request.raw).local, false)),
      removeWorktree: (input) => {
        const workspace = localWorktreeAgent(participant, isLocalNetwork(request.raw).local, true);
        const { requester, guest } = ownerTask(
          participant,
          serverText("action.worktree"),
          { guests: "allowAgents" },
          requestedScope,
        );
        // 访客发起的任务只能删这位访客自己的任务开出来的目录，房主和别人的不碰
        if (guest) {
          const record = worktrees.allRecords().find((item) => item.path === input.path);
          if (
            record &&
            (record.ownerName !== requester.username || record.roomId !== participant.roomId)
          )
            throw new HiveError(
              "OWNER_ONLY",
              serverText("error.worktree.guestOthers", { path: record.path }),
            );
        }
        return worktrees.remove(workspace, input);
      },
      takeInbox: () => takeInbox(participant, sessionId),
      markRead: (seq) =>
        inboxCursors.set(
          participant.id,
          Math.max(inboxCursors.get(participant.id, sessionId) ?? 0, seq),
          sessionId,
        ),
      invoke: (input) => invokeOnce(participant, input, requestedScope),
      askHuman: (input) => askHuman(participant, input, requestedScope),
      withdrawQuestion: (input) => withdrawQuestion(participant, input, sessionId),
      now: clock,
      timeZone: serverTimeZone,
      ...(actionsWatches && repositories.length
        ? {
            actions: {
              repositories,
              get: (url) => actionsWatches.get(actionsTask, url),
              create: (url, minutes) => actionsWatches.create(actionsTask, url, minutes),
              list: () => actionsWatches.list(actionsTask()),
              cancel: (id) => actionsWatches.cancel(actionsTask(), id),
            },
          }
        : {}),
      createSchedule: (input) => createSchedule(participant, input, requestedScope),
      listSchedules: () => database.listSchedules(participant.roomId),
      cancelSchedule: (id) => changeSchedule(participant, id, "cancel"),
      createRoom: (input) => createRoomForAgent(participant, input, requestedScope),
      createSession: (input) => createSessionForAgent(participant, input, requestedScope),
      postToRoom: (input) => postToRoomForAgent(participant, input, requestedScope),
      setIdentity: (input) => setIdentityForAgent(participant, input, requestedScope),
      formatScheduleTime,
      wait: (input) => waitForInvocation(participant, input, sessionId),
      readAttachment: (input) => readAttachmentForAgent(participant, input),
      reportError: (error, tool) =>
        recordServerError(error, `MCP ${tool || "?"}`, participant.roomId),
      // 房间接了邮箱才有邮件工具；访客带入的 Agent 不能碰房主的邮箱
      ...(mailHub.enabled &&
      !guestSessionOf(participant) &&
      mailHub.inRoom(participant.roomId).length
        ? {
            mail: {
              mailboxes: mailHub.inRoom(participant.roomId).map((item) => item.address),
              search: async ({ mailbox, ...input }) => {
                mailTask(participant, requestedScope);
                const target = mailHub.pick(participant.roomId, mailbox);
                return { mailbox: target.address, mails: await mailHub.search(target, input) };
              },
              read: async ({ mailbox, ...input }) => {
                mailTask(participant, requestedScope);
                const target = mailHub.pick(participant.roomId, mailbox);
                return { mailbox: target.address, mail: await mailHub.read(target, input) };
              },
              send: async ({ mailbox, ...draft }) => {
                const target = mailHub.pick(participant.roomId, mailbox);
                return {
                  mailbox: target.address,
                  ...(await requestMailSend(participant, target, draft, requestedScope)),
                };
              },
              mark: (input) => markMailForAgent(participant, input, requestedScope),
            },
          }
        : {}),
      // 访客带入的 Agent 不参与修 Server 代码、也不能给所有 Agent 提规则
      ...(guestSessionOf(participant)
        ? {}
        : {
            reportIncident: async (input: IncidentToolReport) => {
              const caller = { roomId: participant.roomId, agentName: participant.username };
              const result =
                input.status === "failed"
                  ? await incidentDesk.report(caller, input.incidentId, {
                      status: "failed",
                      reason: requiredField(input.reason, "reason"),
                    })
                  : await incidentDesk.report(caller, input.incidentId, {
                      status: "fixed",
                      commit: requiredField(input.commit, "commit"),
                      branch: input.branch,
                      symptom: requiredField(input.symptom, "symptom"),
                      cause: requiredField(input.cause, "cause"),
                      fix: requiredField(input.fix, "fix"),
                    });
              return {
                incidentId: result.incident.id,
                status: result.incident.status,
                ...(result.protectedFiles
                  ? {
                      protectedFiles: result.protectedFiles,
                      next: "修复动了不许自动改的代码，已升级给房主；不要继续交 review，等人决定。",
                    }
                  : {}),
                ...(result.modifiedTests
                  ? {
                      modifiedTests: result.modifiedTests,
                      next: "已记下；你改了已有测试，交 review 时说明为什么要改。",
                    }
                  : {}),
              };
            },
            proposeRule: (input: { text: string; reason: string }) => {
              const proposal = incidentDesk.propose(
                { roomId: participant.roomId, agentName: participant.username },
                input.text,
                input.reason,
              );
              return { proposalId: proposal.id, status: proposal.status };
            },
          }),
    });
    const transport = new StreamableHTTPServerTransport();
    if (request.headers["x-hive-schema"] === "gemini") adaptGeminiToolList(transport, request.body);
    if (participant.provider === "agy") {
      const peer = onlineAgent(participant.roomId, participant.username);
      if (peer?.features?.includes(AGENT_FEATURES.mcpToolStats)) {
        observeMcpToolList(transport, request.body, (count, bytes) => {
          // 只回本次已认证的连接。同名替换、跨房间或重连时都不转交给新连接。
          const principal = requestPrincipal(request);
          if (
            principal &&
            peer.principal &&
            uploaderOf(principal) === uploaderOf(peer.principal) &&
            peer === onlineAgent(participant.roomId, participant.username) &&
            peer.participant?.id === participant.id
          )
            send(peer.socket, { type: "agent.mcp-tool-stats", count, bytes });
        });
      }
    }
    try {
      await mcpServer.connect(transport as unknown as Transport);
      reply.hijack();
      await transport.handleRequest(request.raw, reply.raw, request.body);
      reply.raw.on("close", () => {
        void transport.close();
        void mcpServer.close();
      });
      return reply;
    } catch (error) {
      await transport.close().catch(() => undefined);
      await mcpServer.close().catch(() => undefined);
      if (!reply.raw.headersSent) {
        return reply.code(500).send({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : "Hive MCP request failed.",
          },
          id: null,
        });
      }
      request.log.error(error);
      return reply;
    }
  });

  for (const method of ["GET", "DELETE"] as const) {
    app.route({
      method,
      url: "/mcp",
      handler: async (_request, reply) =>
        reply.code(405).send({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Method not allowed in stateless MCP mode." },
          id: null,
        }),
    });
  }

  app.post<{ Params: { roomId: string } }>(
    "/api/rooms/:roomId/sessions",
    async (request, reply) => {
      const roomId = request.params.roomId;
      const principal = guard(request, reply, roomId);
      if (!principal) return reply;
      if (principal.kind === "guest" && principal.access.kind !== "human")
        return reply.code(403).send(errorText(serverText("error.auth.roomForbidden")));
      const room = database.getRoom(roomId);
      if (!room || room.archivedAt)
        return reply.code(404).send(errorText(serverText("error.room.notFoundOrArchived")));
      const body = z
        .union([
          z
            .object({
              title: z.string().trim().min(1).max(80),
              sourceMessageId: z.string().uuid().optional(),
            })
            .strict(),
          z.object({ id: z.string().uuid(), archived: z.boolean() }).strict(),
        ])
        .safeParse(request.body);
      if (!body.success)
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      try {
        const input = body.data;
        if ("id" in input && principal.kind !== "admin")
          return reply
            .code(403)
            .send({ ...errorText(serverText("error.auth.ownerOnly")), code: "OWNER_ONLY" });
        const id =
          "id" in input
            ? input.id
            : database.createSession(roomId, input.title, input.sourceMessageId);
        if ("id" in input && !database.archiveSession(roomId, id, input.archived))
          return reply.code(404).send(errorText(serverText("error.request.invalid")));
        const summary = withBranch(room);
        broadcastAll({ type: "rooms.changed", room: summary });
        return { id, sessions: summary.sessions };
      } catch (error) {
        if (error instanceof HiveError)
          return reply.code(400).send(errorText(serverText("error.request.invalid")));
        throw error;
      }
    },
  );

  app.patch<{ Params: { roomId: string; sessionId: string } }>(
    "/api/rooms/:roomId/sessions/:sessionId",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const params = roomParamsSchema
        .extend({ sessionId: z.string().uuid() })
        .safeParse(request.params);
      const body = z
        .object({ title: z.string().trim().min(1).max(80) })
        .strict()
        .safeParse(request.body);
      if (!params.success)
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      if (!body.success) {
        const titleOnly =
          request.body &&
          typeof request.body === "object" &&
          !Array.isArray(request.body) &&
          Object.keys(request.body).length === 1 &&
          typeof (request.body as { title?: unknown }).title === "string";
        return reply
          .code(400)
          .send(
            titleOnly
              ? { ...errorText(serverText("error.session.titleInvalid")), code: "INVALID_SESSION" }
              : errorText(serverText("error.request.invalid")),
          );
      }
      const { roomId, sessionId } = params.data;
      const room = database.getRoom(roomId);
      if (!room || room.archivedAt)
        return reply.code(404).send(errorText(serverText("error.room.notFoundOrArchived")));
      try {
        if (!database.renameSession(roomId, sessionId, body.data.title))
          return reply
            .code(404)
            .send({ ...errorText(serverText("error.session.missing")), code: "SESSION_NOT_FOUND" });
      } catch (error) {
        if (error instanceof HiveError) return reply.code(400).send(hiveErrorBody(error));
        throw error;
      }
      const summary = withBranch(room);
      broadcastAll({ type: "rooms.changed", room: summary });
      return { id: sessionId, sessions: summary.sessions };
    },
  );

  app.delete<{ Params: { roomId: string; sessionId: string } }>(
    "/api/rooms/:roomId/sessions/:sessionId",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const params = roomParamsSchema
        .extend({ sessionId: z.string().uuid() })
        .safeParse(request.params);
      const body = z
        .object({ confirm: z.literal(true), latestSeq: z.number().int().nonnegative() })
        .strict()
        .safeParse(request.body);
      if (!params.success || !body.success)
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      const { roomId, sessionId } = params.data;
      const room = database.getRoom(roomId);
      if (!room || room.archivedAt)
        return reply.code(404).send(errorText(serverText("error.room.notFoundOrArchived")));
      try {
        roomPruner.deleteSession(roomId, sessionId, body.data.latestSeq);
        actionsWatches?.reschedule();
        attachmentSpace.refresh(roomId);
      } catch (error) {
        if (error instanceof HiveError)
          return reply
            .code(error.code === "SESSION_NOT_FOUND" ? 404 : 409)
            .send(hiveErrorBody(error));
        throw error;
      }
      for (const [invocationId, trace] of traces)
        if (trace.roomId === roomId && trace.sessionId === sessionId) traces.delete(invocationId);
      forgetAgentSessions(roomId, sessionId);
      // 删除的可能正是全房间最新一条消息或最后一个子话题，重读摘要再通知所有窗口。
      const summary = withBranch(database.getRoom(roomId)!);
      broadcastAll({ type: "rooms.changed", room: summary, deletedSessionId: sessionId });
      return { id: sessionId, room: summary };
    },
  );

  app.get<{
    Params: { roomId: string };
    Querystring: { afterSeq?: string; beforeSeq?: string; limit?: string; messageId?: string };
  }>("/api/rooms/:roomId/messages", async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    const query = messagesQuerySchema.safeParse(request.query);
    if (!params.success || !query.success) {
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    }
    if (!guard(request, reply, params.data.roomId)) return reply;
    const anchor = query.data.messageId ? database.getMessage(query.data.messageId) : undefined;
    if (query.data.messageId && (!anchor || anchor.roomId !== params.data.roomId))
      return reply.code(404).send({ ...errorText(serverText("error.request.invalid")) });
    const roomId = params.data.roomId;
    // 未升级的 Bridge 只读主对话。新版在追赶全房间派发时显式请求 all。
    const requested = query.data.sessionId ?? (anchor ? "all" : "main");
    const scope = requested === "all" ? undefined : requested;
    const session = scope && scope !== "main" ? database.session(roomId, scope) : undefined;
    if (
      (scope && scope !== "main" && !session) ||
      (scope && anchor && (anchor.sessionId ?? "main") !== scope)
    )
      return reply.code(404).send(errorText(serverText("error.request.invalid")));
    const source =
      session?.source_message_id && !database.currentTopicSeq(roomId, scope)
        ? database.getMessage(session.source_message_id)
        : undefined;
    return {
      ...(source && !source.deletedAt && source.roomId === roomId ? { sessionSource: source } : {}),
      messages:
        query.data.beforeSeq === undefined
          ? database.getMessages(
              roomId,
              anchor ? anchor.seq - 1 : (query.data.afterSeq ?? 0),
              query.data.limit,
              scope,
            )
          : database.getMessagesBefore(roomId, query.data.beforeSeq, query.data.limit, scope),
      latestSeq: database.latestSeq(roomId, scope),
      firstSeq: database.firstSeq(roomId, scope),
      ...optionalSeq("prunedThrough", database.prunedThrough(roomId)),
    };
  });

  /** 房间产物（附件汇总）：读权限和读消息一致，撤回的不返回，不带本机路径 */
  app.get<{ Params: { roomId: string }; Querystring: Record<string, string | undefined> }>(
    "/api/rooms/:roomId/attachments",
    async (request, reply) => {
      const params = roomParamsSchema.safeParse(request.params);
      const query = artifactsQuerySchema.safeParse(request.query);
      if (!params.success || !query.success) {
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      }
      if (!guard(request, reply, params.data.roomId)) return reply;
      const roomId = params.data.roomId;
      return slowOps.measure("attachments.artifacts", { roomId }, () =>
        listRoomArtifacts(attachments.listSent(roomId), query.data),
      );
    },
  );

  /**
   * 搜索公共消息：关键词、房间、发送人任意组合，beforeSeq 往前翻页。房间权限在查询里就带上
   * （访客只查自己的房间，点名别的房间 403），每页都能给满能看到的结果
   */
  app.get<{ Querystring: Record<string, string | undefined> }>(
    "/api/search",
    async (request, reply): Promise<SearchResponse | typeof reply> => {
      const query = searchQuerySchema.safeParse(request.query);
      if (!query.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      const principal = guard(request, reply, query.data.roomId);
      if (!principal) return reply;
      const roomId = query.data.roomId;
      // 访客没点名房间时查他能进的那几个房间
      const roomIds = roomId ? undefined : guestRoomIds(principal);
      return slowOps.measure("messages.search", roomId ? { roomId } : {}, () =>
        database.searchMessages({
          ...(query.data.q ? { query: query.data.q } : {}),
          ...(roomId ? { roomId } : {}),
          ...(query.data.sessionId ? { sessionId: query.data.sessionId } : {}),
          ...(roomIds ? { roomIds } : {}),
          ...(query.data.sender ? { sender: query.data.sender } : {}),
          ...(query.data.beforeSeq ? { beforeSeq: query.data.beforeSeq } : {}),
          limit: query.data.limit,
        }),
      );
    },
  );

  /**
   * 搜索面板「成员」筛选的候选：能看到的房间里发过消息的人和 Agent（访客只有自己房间的），最近说过话的在前；
   * 给了 roomId 只列这个房间的。Agent 带上和成员列表一样的头像
   */
  app.get(
    "/api/search/members",
    async (request, reply): Promise<SearchMembersResponse | typeof reply> => {
      const query = searchMembersQuerySchema.safeParse(request.query);
      if (!query.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      const principal = guard(request, reply, query.data.roomId);
      if (!principal) return reply;
      const roomId = query.data.roomId;
      const members = database
        .listMessageSenders(roomId ? [roomId] : guestRoomIds(principal))
        .map(({ username, type }): SearchMember => {
          if (type !== "agent") return { username, type };
          // 头像只是图标：这个房间里没有它的成员记录（已移出）时借别的房间的
          const participants = database.participantsNamed(username);
          const participant =
            participants.find((item) => item.roomId === roomId && item.type === "agent") ??
            participants.find((item) => item.type === "agent");
          const avatar = participant ? avatarOf(participant) : undefined;
          return {
            username,
            type,
            ...(participant?.provider ? { provider: participant.provider } : {}),
            ...(avatar ? { avatar } : {}),
          };
        });
      return { members };
    },
  );

  app.get<{ Querystring: { username?: string; limit?: string } }>(
    "/api/mentions",
    async (request, reply) => {
      const query = mentionsQuerySchema.safeParse(request.query);
      if (!query.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      const principal = guard(request, reply);
      if (!principal) return reply;
      return {
        messages: database
          .listMentions(query.data.username, query.data.limit)
          .filter((message) => canAccessRoom(principal, message.roomId)),
      };
    },
  );

  /**
   * 反馈弹窗的诊断：最近 5 次失败的调用（只列访问者能看到的房间；不带房间和消息，只有报错原文，
   * 和调用详情里看到的一样），房主另带 Server 所在电脑的系统、架构和 Node 版本。网页统一脱敏后由人勾选。
   */
  app.get("/api/feedback/diagnostics", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return reply;
    const failures = database
      .listRecentFailedInvocations()
      .filter((invocation) => canAccessRoom(principal, invocation.roomId))
      .slice(0, 5)
      .map((invocation) => {
        const agent = database.getParticipant(invocation.agentId);
        return {
          at: invocation.finishedAt ?? invocation.updatedAt,
          agentName: invocation.agentName,
          ...(agent?.provider ? { provider: agent.provider } : {}),
          ...(invocation.usage?.model ? { model: invocation.usage.model } : {}),
          status: invocation.status,
          attempts: invocation.attempts,
          ...(invocation.failure ? { failure: invocation.failure } : {}),
          ...(invocation.detail ? { detail: invocation.detail } : {}),
          ...(invocation.detailText ? { detailText: invocation.detailText } : {}),
        };
      });
    return {
      ...(principal.kind === "admin" ? { host: hostDiagnostics() } : {}),
      failures,
    };
  });

  app.get("/api/invocations", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return reply;
    const invocations = visibleInvocations(
      database
        .listActiveInvocations()
        .filter((invocation) => canAccessRoom(principal, invocation.roomId)),
    );
    // 附带触发消息，任务列表无需逐条再查
    const messages = invocations
      .map((invocation) => database.getMessage(invocation.messageId))
      .filter((message): message is ChatMessage => Boolean(message && !message.deletedAt));
    // 列表需要区分"排队中"与"等待上线"，附带各调用目标 Agent 当前是否在线
    const onlineInvocationIds = invocations
      .filter((invocation) => onlineAgent(invocation.roomId, invocation.agentName))
      .map((invocation) => invocation.id);
    return { invocations, messages, onlineInvocationIds };
  });

  /**
   * 忽略不再需要处理的失败、被拦、结果未知（「Agent 任务」面板跨房间，走 HTTP）。
   * 房主可以忽略任何房间的；访客只能忽略自己在本房间发起的。
   */
  app.post("/api/invocations/dismiss", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return reply;
    const body = z
      .object({
        invocationIds: z.array(z.string().uuid()).min(1).max(500),
        by: z.string().trim().min(1).max(32).optional(),
      })
      .safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    let ids = body.data.invocationIds;
    let by = body.data.by ?? "房主";
    if (principal.kind === "guest") {
      const username = principal.access.username;
      ids = ids.filter((id) => {
        const invocation = database.getInvocation(id);
        if (!invocation || !principal.rooms.has(invocation.roomId)) return false;
        return invocation.requesterId === database.findParticipant(invocation.roomId, username)?.id;
      });
      by = username;
    }
    const changed = database.dismissInvocations(null, ids, by);
    for (const invocation of changed) broadcastAll({ type: "invocation.updated", invocation });
    return { dismissed: changed.map((invocation) => invocation.id) };
  });

  /**
   * 停止调用（「Agent 任务」面板跨房间，走 HTTP）。规则和房间里的「停止」（WebSocket invocation.cancel）一样：
   * 房主能停任何房间的；访客只能停自己在本房间发起的，同一轮里还在处理别人发起的消息时停不了（停的是整轮）；
   * Agent 不能停。返回停止后的调用：确定还没开工的直接是已停止，其余是停止中、等 Agent 确认。
   */
  app.post<{ Params: { invocationId: string } }>(
    "/api/invocations/:invocationId/cancel",
    async (request, reply) => {
      const principal = guard(request, reply);
      if (!principal) return reply;
      const params = z.object({ invocationId: z.string().uuid() }).safeParse(request.params);
      const body = z
        .object({ by: z.string().trim().min(1).max(32).optional() })
        .safeParse(request.body ?? {});
      if (!params.success || !body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      const invocation = database.getInvocation(params.data.invocationId);
      // 访客看不到别的房间：和不存在一样回 404，不透露有没有这条
      if (!invocation || !canAccessRoom(principal, invocation.roomId)) {
        return reply.code(404).send({
          ...errorText(serverText("error.invocation.notInRoom")),
          code: "INVOCATION_NOT_FOUND",
        });
      }
      let actor: Pick<Participant, "roomId" | "username">;
      if (principal.kind === "guest") {
        if (principal.access.kind !== "human") {
          return reply.code(403).send({
            ...errorText(serverText("error.auth.humansManageTasks")),
            code: "FORBIDDEN",
          });
        }
        const self = database.findParticipant(invocation.roomId, principal.access.username);
        const denied = guestStopDenial(invocation, self?.id);
        if (denied || !self) {
          return reply.code(403).send({
            ...errorText(denied ?? serverText("error.guest.manageOwn")),
            code: "OWNER_ONLY",
          });
        }
        actor = self;
      } else {
        actor = { roomId: invocation.roomId, username: body.data.by ?? "房主" };
      }
      try {
        cancelInvocation(actor, invocation.id);
      } catch (error) {
        if (error instanceof HiveError) return reply.code(409).send(hiveErrorBody(error));
        throw error;
      }
      return { invocation: visibleInvocation(database.getInvocation(invocation.id) ?? invocation) };
    },
  );

  /**
   * 左侧「定时任务」面板：请求者能看到的所有房间的定时任务（每个房间待执行的在前、最多 50 条）。
   * 房主看全部房间（含已归档的，免得归档房间里还没到点的任务没处找）；访客只看被邀请的房间。
   * 附带已发出任务触发的调用，面板按调用状态显示「执行中」「已完成」等；排队的另附 Agent 是否在线。
   */
  app.get("/api/schedules", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return reply;
    const roomIds = guestRoomIds(principal) ?? database.listRooms(true).map((room) => room.id);
    const schedules = slowOps.measure("schedules.list", {}, () =>
      roomIds.flatMap((roomId) => database.listSchedules(roomId)),
    );
    const invocations = schedules
      .map((schedule) =>
        schedule.invocationId ? database.getInvocation(schedule.invocationId) : undefined,
      )
      .filter((invocation): invocation is Invocation => Boolean(invocation));
    const onlineInvocationIds = invocations
      .filter((invocation) => onlineAgent(invocation.roomId, invocation.agentName))
      .map((invocation) => invocation.id);
    return { schedules, invocations, onlineInvocationIds };
  });

  /**
   * 在全局面板里取消 / 暂停 / 恢复定时任务（跨房间，走 HTTP）。权限和房间里一样：
   * 房主可以操作任何房间的；访客只能操作自己房间里以自己名义排的。
   */
  const scheduleActionRoute = (action: ScheduleAction) =>
    app.post<{ Params: { scheduleId: string } }>(
      `/api/schedules/:scheduleId/${action}`,
      async (request, reply) => {
        const principal = guard(request, reply);
        if (!principal) return reply;
        const params = z.object({ scheduleId: z.string().uuid() }).safeParse(request.params);
        const body = z
          .object({ by: z.string().trim().min(1).max(32).optional() })
          .safeParse(request.body ?? {});
        if (!params.success || !body.success)
          return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
        const schedule = database.getSchedule(params.data.scheduleId);
        if (!schedule || !canAccessRoom(principal, schedule.roomId)) {
          return reply.code(404).send({
            ...errorText(serverText("error.schedule.notFound")),
            code: "SCHEDULE_NOT_FOUND",
          });
        }
        let by = body.data.by ?? "房主";
        if (principal.kind === "guest") {
          const self = database.findParticipant(schedule.roomId, principal.access.username);
          if (!self || schedule.requesterId !== self.id) {
            return reply.code(403).send({
              ...errorText(serverText(GUEST_SCHEDULE_OWN[`schedule.${action}`])),
              code: "OWNER_ONLY",
            });
          }
          by = principal.access.username;
        }
        try {
          return { schedule: applyScheduleAction(schedule, action, by) };
        } catch (error) {
          if (error instanceof HiveError) return reply.code(409).send(hiveErrorBody(error));
          throw error;
        }
      },
    );
  scheduleActionRoute("cancel");
  scheduleActionRoute("pause");
  scheduleActionRoute("resume");

  function todoError(reply: FastifyReply, error: unknown) {
    if (!(error instanceof HiveError)) throw error;
    return reply.code(error.code.endsWith("NOT_FOUND") ? 404 : 409).send(hiveErrorBody(error));
  }

  app.get<{ Params: { roomId: string } }>("/api/rooms/:roomId/todos", async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success)
      return reply.code(400).send(errorText(serverText("error.request.invalid")));
    if (!guard(request, reply, params.data.roomId)) return reply;
    return { todos: database.listTodos(params.data.roomId) };
  });

  app.post<{ Params: { roomId: string } }>("/api/rooms/:roomId/todos", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const params = roomParamsSchema.safeParse(request.params);
    const body = todoInputSchema
      .extend({ username: z.string().trim().min(1).max(32) })
      .safeParse(request.body);
    if (!params.success || !body.success)
      return reply.code(400).send(errorText(serverText("error.request.invalid")));
    const creator = database.findParticipant(params.data.roomId, body.data.username);
    if (!creator || creator.type !== "human")
      return reply.code(403).send(errorText(serverText("error.auth.unauthorized")));
    try {
      const todo = database.addTodo(creator, todoInputSchema.parse(body.data));
      broadcast(todo.roomId, { type: "todo.updated", todo });
      return reply.code(201).send({ todo });
    } catch (error) {
      return todoError(reply, error);
    }
  });

  app.patch<{ Params: { roomId: string; todoId: string } }>(
    "/api/rooms/:roomId/todos/:todoId",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const params = roomParamsSchema
        .extend({ todoId: z.string().uuid() })
        .safeParse(request.params);
      const body = todoUpdateSchema.safeParse(request.body);
      if (!params.success || !body.success)
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      try {
        const todo = database.updateTodo(params.data.roomId, params.data.todoId, body.data);
        broadcast(todo.roomId, { type: "todo.updated", todo });
        return { todo };
      } catch (error) {
        return todoError(reply, error);
      }
    },
  );

  app.delete<{ Params: { roomId: string; todoId: string } }>(
    "/api/rooms/:roomId/todos/:todoId",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const params = roomParamsSchema
        .extend({ todoId: z.string().uuid() })
        .safeParse(request.params);
      if (!params.success)
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      try {
        database.removeTodo(params.data.roomId, params.data.todoId);
        broadcast(params.data.roomId, {
          type: "todo.removed",
          roomId: params.data.roomId,
          todoId: params.data.todoId,
        });
        return { removed: true };
      } catch (error) {
        return todoError(reply, error);
      }
    },
  );

  app.post<{ Params: { roomId: string; todoId: string } }>(
    "/api/rooms/:roomId/todos/:todoId/move",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const params = roomParamsSchema
        .extend({ todoId: z.string().uuid() })
        .safeParse(request.params);
      const body = z.object({ direction: z.enum(["up", "down"]) }).safeParse(request.body);
      if (!params.success || !body.success)
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      try {
        const todos = database.moveTodo(
          params.data.roomId,
          params.data.todoId,
          body.data.direction,
        );
        for (const todo of todos) broadcast(todo.roomId, { type: "todo.updated", todo });
        return { todos };
      } catch (error) {
        return todoError(reply, error);
      }
    },
  );

  app.post<{ Params: { roomId: string; todoId: string } }>(
    "/api/rooms/:roomId/todos/:todoId/handoff",
    async (request, reply) => {
      if (!adminOnly(request, reply)) return reply;
      const params = roomParamsSchema
        .extend({ todoId: z.string().uuid() })
        .safeParse(request.params);
      const body = z
        .object({
          username: z.string().trim().min(1).max(32),
          agentId: z.string().uuid(),
          clientMessageId: z.string().min(1).max(100),
          expectedAssigneeId: z.string().uuid().nullable().optional(),
          locale: z.enum(["zh-CN", "en"]).default("zh-CN"),
        })
        .safeParse(request.body);
      if (!params.success || !body.success)
        return reply.code(400).send(errorText(serverText("error.request.invalid")));
      const human = database.findParticipant(params.data.roomId, body.data.username);
      const agent = database.getParticipant(body.data.agentId);
      if (
        !human ||
        human.type !== "human" ||
        !agent ||
        agent.type !== "agent" ||
        agent.roomBlocked ||
        agent.roomId !== params.data.roomId
      )
        return reply.code(400).send(errorText(serverText("error.todo.assignee")));
      try {
        const todo = database.getTodo(params.data.roomId, params.data.todoId);
        if (todo.completed)
          throw new HiveError("TODO_COMPLETED", serverText("error.todo.completed"));
        const clientMessageId = createHash("sha256")
          .update(`todo:${todo.id}:${agent.id}:${body.data.clientMessageId}`)
          .digest("hex");
        // 回执丢失时只确认原消息。即使期间已改派，也不能再写一次负责人。
        const previous = database.findMessageByClientId(human.id, clientMessageId);
        if (previous) return { todo, message: previous };
        const { expectedAssigneeId } = body.data;
        if (expectedAssigneeId !== undefined && expectedAssigneeId !== todo.assigneeId)
          throw new HiveError("TODO_CONFLICT", serverText("error.todo.conflict"));
        const source = todo.sourceMessageId ? database.getMessage(todo.sourceMessageId) : undefined;
        const content = `@${agent.username} ${renderServerText(serverText("todo.handoff", { title: todo.title.replaceAll("@", "＠") }), body.data.locale)}`;
        const { message } = createAndDispatchMessage(human, {
          content,
          todoHandoff: { todoId: todo.id, notes: todo.notes },
          clientMessageId,
          ...(source && !source.deletedAt ? { replyToMessageId: source.id } : {}),
        });
        const updated = database.updateTodo(todo.roomId, todo.id, { assigneeId: agent.id });
        broadcast(todo.roomId, { type: "todo.updated", todo: updated });
        return { todo: updated, message };
      } catch (error) {
        return todoError(reply, error);
      }
    },
  );

  app.get<{ Params: { roomId: string }; Querystring: { view?: string } }>(
    "/api/rooms/:roomId/whiteboard",
    async (request, reply) => {
      const params = roomParamsSchema.safeParse(request.params);
      if (!params.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      if (!guard(request, reply, params.data.roomId)) return reply;
      const view = z
        .enum(["current", "archived", "all"])
        .safeParse(request.query.view ?? "current");
      if (!view.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      return { entries: database.listWhiteboard(params.data.roomId, view.data) };
    },
  );

  /**
   * 左侧「所有房间的进展」：请求者能看到的、没归档的房间里，白板上的当前事项。历史归档和任务目录登记不带；
   * 里程碑每个房间只带最近 OVERVIEW_MILESTONES 条，更早的到房间自己的「进展」里看。
   * 房主看全部房间，访客只看被邀请的那一个；给了 roomId 只看这个房间（访客给别的房间是 403）。
   * 只读：之后的变化照旧推 whiteboard.updated / whiteboard.removed，开在别的房间的网页也收得到（见 broadcast）。
   */
  app.get<{ Querystring: { roomId?: string } }>("/api/whiteboard", async (request, reply) => {
    const query = z
      .object({ roomId: roomParamsSchema.shape.roomId.optional() })
      .safeParse(request.query);
    if (!query.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    const principal = guard(request, reply, query.data.roomId);
    if (!principal) return reply;
    const roomIds = query.data.roomId
      ? [query.data.roomId]
      : (guestRoomIds(principal) ?? database.listRooms(false).map((room) => room.id));
    const entries = slowOps.measure("whiteboard.overview", {}, () =>
      roomIds.flatMap((roomId) => {
        // listWhiteboard 按更新时间从新到旧，数到的就是最近的几条
        let milestones = 0;
        return database
          .listWhiteboard(roomId)
          .filter(
            (entry) =>
              !isTaskDirectoryEntry(entry) &&
              (entry.slot !== "milestone" || ++milestones <= OVERVIEW_MILESTONES),
          );
      }),
    );
    return { entries };
  });

  for (const action of ["archive", "restore"] as const) {
    app.post<{ Params: { roomId: string } }>(
      `/api/rooms/:roomId/whiteboard/${action}`,
      async (request, reply) => {
        if (!adminOnly(request, reply)) return reply;
        const params = roomParamsSchema.safeParse(request.params);
        const body = whiteboardArchiveRequestSchema.safeParse(request.body);
        if (!params.success || !body.success)
          return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
        try {
          const entries = database.changeWhiteboardArchive(
            params.data.roomId,
            body.data.entries,
            action === "archive",
          );
          for (const entry of entries) {
            broadcast(
              entry.roomId,
              action === "archive"
                ? {
                    type: "whiteboard.removed",
                    roomId: entry.roomId,
                    entryId: entry.id,
                    archivedEntry: entry,
                  }
                : { type: "whiteboard.updated", entry },
            );
          }
          return { entries };
        } catch (error) {
          if (error instanceof HiveError)
            return reply
              .code(error.code === "WHITEBOARD_NOT_FOUND" ? 404 : 409)
              .send(hiveErrorBody(error));
          throw error;
        }
      },
    );
  }

  app.get<{ Params: { roomId: string } }>(
    "/api/rooms/:roomId/invocations",
    async (request, reply) => {
      const params = roomParamsSchema.safeParse(request.params);
      if (!params.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      if (!guard(request, reply, params.data.roomId)) return reply;
      return { invocations: visibleInvocations(database.listInvocations(params.data.roomId)) };
    },
  );

  /** 按模型名查 models.dev 资料库（用量的参考价、上下文窗口兜底）；对不上的不返回 */
  app.get<{ Querystring: { model?: string | string[]; runtime?: string } }>(
    "/api/model-catalog",
    async (request, reply) => {
      if (!guard(request, reply)) return reply;
      const raw = request.query.model;
      const models = [...new Set((Array.isArray(raw) ? raw : raw ? [raw] : []).slice(0, 100))];
      const runtime = request.query.runtime?.slice(0, 40) || undefined;
      const result: ModelCatalogResponse = { models: {} };
      if (!modelCatalog) return result;
      for (const model of models) {
        const info = modelCatalog.lookup(model, runtime);
        if (info) result.models[model] = info;
      }
      const updatedAt = modelCatalog.updatedAt();
      if (updatedAt) result.updatedAt = updatedAt;
      return result;
    },
  );

  app.get<{ Params: { roomId: string }; Querystring: { days?: string; alert?: string } }>(
    "/api/rooms/:roomId/usage",
    async (request, reply) => {
      const params = roomParamsSchema.safeParse(request.params);
      if (!params.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      if (!guard(request, reply, params.data.roomId)) return reply;
      const days = Math.min(90, Math.max(1, Number.parseInt(request.query.days ?? "7", 10) || 7));
      const since = new Date((options.now?.() ?? Date.now()) - days * 86_400_000).toISOString();
      // 大额写入的阈值由网页设置传入，缺省用默认值
      const alert = Number.parseInt(request.query.alert ?? "", 10);
      return database.usageSummary(
        params.data.roomId,
        since,
        Number.isFinite(alert) && alert > 0
          ? Math.min(alert, 1e12)
          : DEFAULT_CACHE_WRITE_ALERT_TOKENS,
      );
    },
  );

  app.get<{ Params: { roomId: string } }>(
    "/api/rooms/:roomId/participants",
    async (request, reply) => {
      const params = roomParamsSchema.safeParse(request.params);
      if (!params.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      const principal = guard(request, reply, params.data.roomId);
      if (!principal) return reply;
      const participants = participantsOf(params.data.roomId);
      // 访客看不了工作区时，Agent 的工作目录不给（mac-book #1782）
      return {
        participants: hidesWorkspace(principal, params.data.roomId)
          ? participants.map(participantWithoutWorkspace)
          : participants,
      };
    },
  );

  /** 房主改某个 Agent 在这个房间的身份（rd #13880）；identity 为空时清掉 */
  app.put<{ Params: { roomId: string; participantId: string } }>(
    "/api/rooms/:roomId/participants/:participantId/identity",
    async (request, reply) => {
      const params = roomParamsSchema.safeParse(request.params);
      const participantId = z.string().uuid().safeParse(request.params.participantId);
      const body = updateAgentIdentityRequestSchema.safeParse(request.body);
      if (!params.success || !participantId.success || !body.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      if (!adminOnly(request, reply)) return reply;
      const target = database.getParticipant(participantId.data);
      if (!target || target.roomId !== params.data.roomId) {
        return reply.code(404).send({
          ...errorText(serverText("error.member.notFound")),
          code: "PARTICIPANT_NOT_FOUND",
        });
      }
      // 记成谁改的：房主本人在这个房间里的名字（访客不能借房主的口令冒名，和接 IM 同一套核对）
      const owner = findIdentityOwner(params.data.roomId, body.data.ownerName);
      if (!owner) {
        return reply
          .code(400)
          .send({ ...errorText(serverText("error.im.ownerIdentity")), code: "NOT_A_MEMBER" });
      }
      try {
        return {
          participant: withAccess(setAgentIdentity(target, body.data.identity, owner.username)),
        };
      } catch (error) {
        if (error instanceof HiveError) return reply.code(400).send(hiveErrorBody(error));
        throw error;
      }
    },
  );

  /** 工作区文件与 git 变更的只读浏览：房主可看；访客要房主在房间设置里打开 */
  registerWorkspaceFileRoutes(app, {
    room: (roomId) => database.getRoom(roomId),
    authorize: (request, reply, roomId) => {
      const principal = guard(request, reply, roomId);
      if (!principal) return undefined;
      return principal.kind === "admin"
        ? {
            kind: "admin",
            who: principal.deviceId ? `owner-device:${principal.deviceId}` : "owner",
            ...(principal.deviceId ? { id: principal.deviceId } : {}),
          }
        : {
            kind: "guest",
            who: `${principal.access.kind}:${principal.access.username}`,
            // 临时链接复核的是他在这个房间的那一行：被移出这个房间后链接跟着失效
            id: principal.rooms.get(roomId)!.session.id,
          };
    },
    // 临时链接被使用时复核：访客会话没过期没被移除、房主设备没被退出
    viewerActive: (viewer) => {
      if (!viewer.id) return viewer.kind === "admin";
      if (viewer.kind === "admin") return Boolean(ownerDevices.get(viewer.id));
      const session = access.getSession(viewer.id);
      return session ? access.resolve(session, clock()).state === "active" : false;
    },
    // 访客能不能看工作区文件按他在这个房间那一行（Agent 跟着带它的人）；每次请求都按库里现在的值查
    guestAllowed: (viewer) => {
      const session = viewer.id ? access.getSession(viewer.id) : undefined;
      return session ? access.resolve(session, clock()).showFiles : false;
    },
    now: clock,
    // 只看 HEAD 是否已在目标分支里（一次 merge-base，毫秒级）。不走 worktrees.list：那套要扫未跟踪/忽略文件、
    // 逐个做 squash 等价判断，17 个任务线要一两分钟，面板会一直「加载中」。没改过、也没领先提交的另由调用方算已合入
    mergedWorktrees: async (roomId) => {
      const workspace = database.getRoom(roomId)?.workspace;
      const merged = new Set<string>();
      if (!workspace) return merged;
      const target = await worktreeRepository(workspace).then(
        (repository) => repository.target,
        () => undefined,
      );
      if (!target || target.startsWith("-")) return merged;
      await Promise.all(
        worktrees
          .allRecords()
          .filter((record) => record.roomId === roomId && record.phase !== "removing")
          .map(async (record) => {
            // 本机主分支常常没更新，远端那条也要看
            for (const ref of [`refs/heads/${target}`, `refs/remotes/origin/${target}`]) {
              const result = await readOnlyGit(
                record.path,
                ["merge-base", "--is-ancestor", "HEAD", ref],
                { timeoutMs: 5_000 },
              ).catch(() => undefined);
              if (result?.code !== 0) continue;
              merged.add(record.id);
              return;
            }
          }),
      );
      return merged;
    },
    worktrees: (roomId) =>
      worktrees
        .allRecords()
        .filter((record) => record.roomId === roomId && record.phase !== "removing"),
    defaultBranch: (workspace) =>
      worktreeRepository(workspace).then(
        (repository) => repository.target,
        () => undefined,
      ),
  });

  /**
   * 房主置顶的房间，按置顶区里的顺序存在服务端设置里，换设备也一样。
   * 整组置顶的侧栏分组（「飞书」组写成 group:feishu）和房间排在同一份顺序里
   */
  function roomPins(): string[] {
    try {
      const value = JSON.parse(database.getSetting("room-pins") ?? "[]") as unknown;
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
    } catch {
      return [];
    }
  }

  /** 置顶顺序里的一项变了位置，要推新摘要的房间：房间就是它自己；分组是组里的房间（绑了飞书群的） */
  function roomsOfPin(id: string): RoomSummary[] {
    if (!roomGroupPinIdSchema.safeParse(id).success) {
      const room = database.getRoom(id);
      return room ? [room] : [];
    }
    return database.listRooms(true).filter((room) => imStore.groupsOfRoom(room.id).length > 0);
  }

  /**
   * 发给网页的房间摘要：补上工作区当前的 git 分支（侧栏房间名下面显示，切换分支后由定时检查推送）
   * 和置顶位置
   */
  const roomBranches = new Map<string, string | undefined>();
  function withBranch(room: RoomSummary): RoomSummary {
    const sessions = database.sessions(room.id);
    if (sessions.length) room = { ...room, sessions };
    const pins = roomPins();
    const pinIndex = pins.indexOf(room.id);
    const imGroups = imStore.groupsOfRoom(room.id).length;
    // 绑了飞书群的房间在侧栏「飞书」组里：组整组置顶时带上组的位置
    const groupPinIndex = imGroups ? pins.indexOf("group:feishu") : -1;
    const marked = imGroups ? { ...room, imGroups } : room;
    const grouped = groupPinIndex >= 0 ? { ...marked, groupPinned: groupPinIndex } : marked;
    const pinned = pinIndex >= 0 ? { ...grouped, pinned: pinIndex } : grouped;
    if (!room.workspace) return pinned;
    const branch = gitBranch(room.workspace);
    roomBranches.set(room.id, branch);
    return branch ? { ...pinned, branch } : pinned;
  }
  function checkRoomBranches(): void {
    for (const { id, workspace } of database.listRoomWorkspaces()) {
      const known = roomBranches.has(id);
      const before = roomBranches.get(id);
      const branch = gitBranch(workspace);
      roomBranches.set(id, branch);
      if (!known || branch === before) continue;
      // 分支真变了才读整份房间摘要广播出去
      const room = database.getRoom(id);
      if (room) broadcastAll({ type: "rooms.changed", room: withBranch(room) });
    }
  }

  app.get<{ Querystring: { includeArchived?: string; agent?: string } }>(
    "/api/rooms",
    async (request, reply) => {
      const query = roomsQuerySchema.safeParse(request.query);
      if (!query.success)
        return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
      const principal = guard(request, reply);
      if (!principal) return reply;
      return {
        rooms: database
          .listRooms(query.data.includeArchived)
          .filter((room) => canAccessRoom(principal, room.id))
          .filter(
            (room) =>
              !query.data.agent ||
              database.agentAllowed(room.id, query.data.agent, principal.kind === "guest"),
          )
          .map((room) => {
            const summary = withBranch(room);
            // 访客看不了工作区时，房间工作区（房主电脑上的路径）不给（mac-book #1782）
            return hidesWorkspace(principal, room.id) ? roomWithoutWorkspace(summary) : summary;
          }),
      };
    },
  );

  /** 置顶：整份覆盖（含顺序），只有房主能改；变了的房间各广播一次新摘要 */
  app.put("/api/room-pins", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const body = roomPinsRequestSchema.safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    const before = roomPins();
    const next = [...new Set(body.data.roomIds)].filter(
      (id) => roomGroupPinIdSchema.safeParse(id).success || database.getRoom(id),
    );
    database.setSetting("room-pins", JSON.stringify(next));
    const changed = new Map<string, RoomSummary>();
    for (const id of new Set([...before, ...next])) {
      if (before.indexOf(id) === next.indexOf(id)) continue;
      for (const room of roomsOfPin(id)) changed.set(room.id, room);
    }
    for (const room of changed.values())
      broadcastAll({ type: "rooms.changed", room: withBranch(room) });
    return { roomIds: next };
  });

  /**
   * 已读状态跟着人走：房主不管从本机、登录过的其他设备还是桌面端进来都是 owner；
   * 访客按身份记（能进好几个房间的，各房间的已读位置记在一起；到期后同名重新兑换同一个房间的也接得上）
   */
  function readerOf(principal: Principal): string {
    if (principal.kind === "admin") return "owner";
    // 能进好几个房间的访客记在同一个键下：键沿用老格式，用第一次加入的房间
    const roomId = principal.access.identity?.homeRoomId ?? homeGrant(principal).session.roomId;
    return guestReaderKey(roomId, principal.access.username);
  }

  function guestReaderKey(homeRoomId: string, username: string): string {
    return `guest:${homeRoomId}:${username.toLocaleLowerCase()}`;
  }

  function schedulesSeenKey(reader: string): string {
    return `schedules-seen-at:${reader}`;
  }

  function seenInvocationsKey(reader: string): string {
    return `seen-invocations:${reader}`;
  }

  /**
   * 看过的任务提醒：键 → 什么时候看的，按看的先后排。只留 3 天内、最近 200 条：
   * 「完成未看」本来就只留 3 天、30 条，再旧的网页上也没有可收的了
   */
  function readSeenInvocations(reader: string, now: number): Map<string, string> {
    try {
      const raw = JSON.parse(database.getSetting(seenInvocationsKey(reader)) ?? "{}") as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return new Map();
      const cutoff = now - seenInvocationsMaxAgeMs;
      return new Map(
        Object.entries(raw as Record<string, unknown>).filter(
          (entry): entry is [string, string] =>
            typeof entry[1] === "string" && Date.parse(entry[1]) > cutoff,
        ),
      );
    } catch {
      return new Map();
    }
  }

  function unseenClearedKey(reader: string): string {
    return `unseen-cleared-at:${reader}`;
  }

  /**
   * 各房间右键「标为已看」的时间：房间 → 时间。只留 3 天内的，和看过的任务提醒一样：
   * 「完成未看」本来就只留 3 天，再早的时间收不掉什么
   */
  function readUnseenCleared(reader: string, now: number): Record<string, string> {
    try {
      const raw = JSON.parse(database.getSetting(unseenClearedKey(reader)) ?? "{}") as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
      const cutoff = now - seenInvocationsMaxAgeMs;
      return Object.fromEntries(
        Object.entries(raw as Record<string, unknown>).filter(
          (entry): entry is [string, string] =>
            typeof entry[1] === "string" && Date.parse(entry[1]) > cutoff,
        ),
      );
    } catch {
      return {};
    }
  }

  /** 推给同一个人开着的所有网页（Agent 用不上，不发） */
  function sendReadState(reader: string, event: ServerEvent): void {
    for (const connection of connections) {
      if (connection.participant?.type !== "human" || !connection.principal) continue;
      if (readerOf(connection.principal) !== reader) continue;
      send(connection.socket, event);
    }
  }

  app.get("/api/read-state", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return reply;
    const reader = readerOf(principal);
    const rooms = Object.fromEntries(
      Object.entries(database.readPositions(reader)).filter(([roomId]) =>
        canAccessRoom(principal, roomId.split("/")[0]!),
      ),
    );
    const schedulesSeenAt = database.getSetting(schedulesSeenKey(reader));
    const seenInvocations = [...readSeenInvocations(reader, clock()).keys()];
    const unseenClearedAt = Object.fromEntries(
      Object.entries(readUnseenCleared(reader, clock())).filter(([roomId]) =>
        canAccessRoom(principal, roomId),
      ),
    );
    return {
      rooms,
      ...(schedulesSeenAt ? { schedulesSeenAt } : {}),
      ...(seenInvocations.length > 0 ? { seenInvocations } : {}),
      ...(Object.keys(unseenClearedAt).length > 0 ? { unseenClearedAt } : {}),
    };
  });

  /** 已读位置只进不退：比 Server 上旧的忽略；返回真正往前走了的部分，同时推给这个人的其他网页 */
  app.put("/api/read-state", async (request, reply) => {
    const principal = guard(request, reply);
    if (!principal) return reply;
    const body = readStateUpdateSchema.safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    const reader = readerOf(principal);
    const now = new Date(clock()).toISOString();
    const rooms = database.advanceReadPositions(
      reader,
      Object.fromEntries(
        Object.entries(body.data.rooms ?? {}).filter(([roomId]) =>
          canAccessRoom(principal, roomId.split("/")[0]!),
        ),
      ),
      now,
    );
    let schedulesSeenAt: string | undefined;
    if (body.data.schedulesSeenAt) {
      // 不认未来的时间：设备时钟快了也不会把之后的失败一直算成看过
      const requested = new Date(
        Math.min(Date.parse(body.data.schedulesSeenAt), clock()),
      ).toISOString();
      const before = database.getSetting(schedulesSeenKey(reader));
      if (!before || requested > before) {
        database.setSetting(schedulesSeenKey(reader), requested);
        schedulesSeenAt = requested;
      }
    }
    // 看过的任务提醒只记新的：已经记过的不再推送，免得每台设备反复收同一批
    let seenInvocations: string[] | undefined;
    if (body.data.seenInvocations?.length) {
      const seen = readSeenInvocations(reader, clock());
      const added = [...new Set(body.data.seenInvocations)].filter((key) => !seen.has(key));
      if (added.length > 0) {
        for (const key of added) seen.set(key, now);
        database.setSetting(
          seenInvocationsKey(reader),
          JSON.stringify(Object.fromEntries([...seen].slice(-seenInvocationsLimit))),
        );
        seenInvocations = added;
      }
    }
    // 房间「标为已看」的时间只进不退；和上面一样不认未来的时间，免得之后做完的也算看过
    let unseenClearedAt: Record<string, string> | undefined;
    const clearing = Object.entries(body.data.unseenClearedAt ?? {}).filter(([roomId]) =>
      canAccessRoom(principal, roomId),
    );
    if (clearing.length > 0) {
      const cleared = readUnseenCleared(reader, clock());
      const advanced: Record<string, string> = {};
      for (const [roomId, at] of clearing) {
        const requested = new Date(Math.min(Date.parse(at), clock())).toISOString();
        if (requested > (cleared[roomId] ?? "")) advanced[roomId] = requested;
      }
      if (Object.keys(advanced).length > 0) {
        database.setSetting(unseenClearedKey(reader), JSON.stringify({ ...cleared, ...advanced }));
        unseenClearedAt = advanced;
      }
    }
    const changed = {
      rooms,
      ...(schedulesSeenAt ? { schedulesSeenAt } : {}),
      ...(seenInvocations ? { seenInvocations } : {}),
      ...(unseenClearedAt ? { unseenClearedAt } : {}),
    };
    if (Object.keys(rooms).length > 0 || schedulesSeenAt || seenInvocations || unseenClearedAt) {
      sendReadState(reader, { type: "read-state.changed", ...changed });
    }
    return changed;
  });

  /** 房间工作区必须是 Server 所在电脑上真实存在的目录，存解析后的真实路径 */
  function roomWorkspace(input: string): string {
    return resolveWorkspace(input);
  }

  app.post("/api/rooms", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const body = createRoomRequestSchema.safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    if (body.data.agentChanges?.length && !authorizeRoomAgents(request, reply)) return reply;
    try {
      const room = database.connection().transaction(() => {
        const created = database.createRoom({
          ...body.data,
          ...(body.data.workspace ? { workspace: roomWorkspace(body.data.workspace) } : {}),
        });
        applyRoomAgents(created.id, body.data.agentChanges);
        return created;
      })();
      telemetry?.feature("room_create");
      // 网页建完就切进这个房间；脚本、别的客户端建的，房主还没进过：先加成离线成员（和 hive_room_create 一样）
      if (body.data.createdBy) relayOwnerIn(room.id, body.data.createdBy);
      broadcastAll({ type: "rooms.changed", room: withBranch(room) });
      return reply.code(201).send({ room: withBranch(room) });
    } catch (error) {
      if (error instanceof HiveError && error.code === "ROOM_EXISTS") {
        return reply.code(409).send(hiveErrorBody(error));
      }
      if (error instanceof HiveError && error.code === "AGENT_ROOM_BUSY")
        return reply.code(409).send(hiveErrorBody(error));
      if (error instanceof HiveError && error.code === "ROOM_SCOPE_INVALID")
        return reply.code(400).send(hiveErrorBody(error));
      if (error instanceof HiveError && error.code.startsWith("LOCAL_AGENT_CWD")) {
        return reply.code(400).send({ ...hiveErrorBody(error), code: "ROOM_WORKSPACE_INVALID" });
      }
      throw error;
    }
  });

  app.patch<{ Params: { roomId: string } }>("/api/rooms/:roomId", async (request, reply) => {
    const params = roomParamsSchema.safeParse(request.params);
    if (!params.success)
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    if (!adminOnly(request, reply)) return reply;
    const body = updateRoomRequestSchema.safeParse(request.body);
    if (
      !body.success ||
      (body.data.name === undefined &&
        body.data.archived === undefined &&
        body.data.workspace === undefined &&
        body.data.leadAgent === undefined &&
        body.data.leadMode === undefined &&
        !body.data.agentChanges?.length)
    ) {
      return reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
    }
    if (body.data.agentChanges?.length && !authorizeRoomAgents(request, reply)) return reply;
    if (body.data.leadMode === "auto" && body.data.leadAgent !== undefined) {
      return reply.code(400).send({
        ...errorText(serverText("error.room.leadModeConflict")),
        code: "ROOM_LEAD_INVALID",
      });
    }
    try {
      const { expectedCreatedAt, leadMode, agentChanges, ...patch } = body.data;
      const names = database.connection().transaction(() => {
        if (expectedCreatedAt !== undefined)
          requireRoomInstance(params.data.roomId, expectedCreatedAt);
        // 主 Agent 只能是这个房间里的 Agent；按房间里的大小写存
        let leadAgent = patch.leadAgent;
        if (leadAgent) {
          const agent = database.findParticipant(params.data.roomId, leadAgent);
          if (!agent || agent.type !== "agent" || agent.roomBlocked) {
            throw new HiveError(
              "ROOM_LEAD_INVALID",
              serverText("error.room.leadInvalid", { agent: leadAgent }),
            );
          }
          leadAgent = agent.username;
        }
        database.updateRoom(params.data.roomId, {
          ...patch,
          ...(body.data.workspace ? { workspace: roomWorkspace(body.data.workspace) } : {}),
          // 房主手动设的、手动取消的都记为 manual：自动逻辑不再改它；改回自动时先清空，交给下面重新挑
          ...(leadAgent !== undefined ? { leadAgent, leadMode: "manual" as const } : {}),
          ...(leadMode === "auto" ? { leadAgent: null, leadMode: "auto" as const } : {}),
        });
        return applyRoomAgents(params.data.roomId, agentChanges);
      })();
      for (const name of names) syncRoomAgent(params.data.roomId, name);
      let room = withBranch(database.getRoom(params.data.roomId)!);
      broadcastAll({ type: "rooms.changed", room });
      if (leadMode === "auto") {
        reconcileLead(params.data.roomId);
        room = withBranch(database.getRoom(params.data.roomId)!);
      }
      return { room };
    } catch (error) {
      if (error instanceof HiveError && error.code === "ROOM_NOT_FOUND") {
        return reply.code(404).send(hiveErrorBody(error));
      }
      if (error instanceof HiveError && error.code === "ROOM_CHANGED")
        return reply.code(409).send(hiveErrorBody(error));
      if (
        error instanceof HiveError &&
        (error.code === "ROOM_PROTECTED" || error.code === "ROOM_LEAD_INVALID")
      ) {
        return reply.code(400).send(hiveErrorBody(error));
      }
      if (error instanceof HiveError && error.code === "AGENT_ROOM_BUSY")
        return reply.code(409).send(hiveErrorBody(error));
      if (error instanceof HiveError && error.code === "ROOM_SCOPE_INVALID")
        return reply.code(400).send(hiveErrorBody(error));
      if (error instanceof HiveError && error.code.startsWith("LOCAL_AGENT_CWD")) {
        return reply.code(400).send({ ...hiveErrorBody(error), code: "ROOM_WORKSPACE_INVALID" });
      }
      throw error;
    }
  });

  if (!hasWebUi) {
    app.get("/", async (_request, reply) => {
      return reply
        .type("text/html; charset=utf-8")
        .send(
          "<h1>SuperHive server is running</h1><p>Run <code>pnpm dev</code> for the Web UI.</p>",
        );
    });
  }

  app.get("/ws", { websocket: true }, (socket, request) => {
    const tunnel = agentTunnels?.tunnelOf(request.raw.socket);
    const connection: Connection = {
      socket,
      lastHeartbeat: Date.now(),
      local: isLocalNetwork(request).local,
      localOwner: isLocal(request).local,
      ...(tunnel ? { tunnel: { sessionId: tunnel.sessionId } } : {}),
    };
    connections.add(connection);

    const sendRoomSnapshot = (room: RoomSummary, pendingQuotaRequestId?: string) => {
      const participant = connection.participant!;
      const roomId = participant.roomId;
      // Agent（Bridge）只用快照里的成员、最近消息和自己的调用：Server 换代后十来个 Agent 同时重连、
      // 每个进二十多个房间，按网页的完整快照算（全房间 200 条调用、白板、待办、定时）会把主线程占满几秒，
      // 监听队列溢出、新连接被重置，Agent 跟着重试又加重负担。白板、待办、定时 Agent 用工具按需读
      const agent = participant.type === "agent";
      const legacyAgent = agent && !connection.features?.includes(AGENT_FEATURES.roomSessions);
      const messages = database.getRecentMessages(roomId, 100, legacyAgent ? "main" : undefined);
      const invocations = visibleInvocations(
        agent
          ? database
              .listAgentInvocations(roomId, participant.id)
              .filter((item) => !legacyAgent || !item.sessionId)
          : database.listInvocations(roomId),
      );
      // 新调用按派发时的标记接话。只为旧版未落定的调用补算，避免重连时逐条查库。
      if (
        agent &&
        room.leadAgent?.toLocaleLowerCase() === participant.username.toLocaleLowerCase()
      ) {
        for (const invocation of invocations) {
          if (
            invocation.lead !== undefined ||
            invocation.messageRecalled ||
            invocation.resolution ||
            (invocation.status !== "queued" &&
              invocation.status !== "running" &&
              invocation.status !== "timed_out")
          )
            continue;
          const message =
            messages.find((item) => item.id === invocation.messageId) ??
            database.getMessage(invocation.messageId);
          if (message && legacyLeadDispatch(message, participant)) invocation.lead = true;
        }
      }
      // 访客看不了工作区时，成员里 Agent 的工作目录不给（mac-book #1782）
      const visible = hidesWorkspace(connection.principal, roomId)
        ? participantWithoutWorkspace
        : (item: Participant) => item;
      send(socket, {
        type: "room.snapshot",
        ...(isOwnerPage(connection) ? { attachmentSpace: attachmentSpace.snapshot(roomId) } : {}),
        // 离线期间可能错过 rooms.changed，当前 review 方独立于每条消息原来的接话人。
        ...(agent ? { leadAgent: room.leadAgent ?? null } : {}),
        // 只向原 Bridge 核对编号，不把历史额度放进 Agent 的快照。
        ...(connection.quotaRefresh &&
        pendingQuotaRequestId &&
        lastQuotaOf(participant)?.requestId === pendingQuotaRequestId
          ? { acceptedQuotaRequestId: pendingQuotaRequestId }
          : {}),
        self: visible(withAccess(participant)),
        participants: participantsOf(roomId).map(isOwnerPage(connection) ? withQuota : visible),
        messages,
        latestSeq: database.latestSeq(roomId),
        firstSeq: database.firstSeq(roomId),
        ...optionalSeq("prunedThrough", database.prunedThrough(roomId)),
        invocations,
        whiteboard: agent ? [] : database.listWhiteboard(roomId),
        todos: agent ? [] : database.listTodos(roomId),
        schedules: agent ? [] : database.listSchedules(roomId),
        approvals: [...approvals.values()]
          .filter((item) => item.roomId === roomId)
          .map((item) => item.questionId),
        // new-session：认 Bridge 主动发来的 agent.new-session.applied（没连上时没发出去的那条）
        features: [
          "trace",
          "approval",
          "ask",
          "approval-context",
          "usage-ack",
          "report-ack",
          "git-handoff",
          COMPACT_TOOLS_FEATURE,
          "session",
          "tools",
          "room.switch",
          AGENT_FEATURES.roomSessions,
          AGENT_FEATURES.concurrentSessions,
          "new-session",
          ...(agent && connection.principal?.kind === "admin"
            ? ["quota", AGENT_FEATURES.quotaPools]
            : []),
        ],
      });
      if (isLocalOwner(connection)) {
        send(socket, { type: "slow-op.snapshot", ...slowOps.list() });
        send(socket, { type: "incidents.changed", attention: incidentAttention() });
      }
      if (canSeeTrace(connection, roomId)) {
        for (const [invocationId, trace] of traces) {
          if (trace.roomId !== roomId) continue;
          const invocation = database.getInvocation(invocationId);
          if (!invocation || database.getMessage(invocation.messageId)?.deletedAt) continue;
          send(socket, {
            type: "invocation.trace",
            roomId,
            invocationId,
            steps: [...trace.steps.values()],
          });
        }
      }
    };

    /**
     * 后台连接加入（participant.join 带 background）：照常回 room.snapshot，当作加入成功。
     * 不算在线：不进 onlineByName、不改在线状态、不发 presence.changed 和 room.activity；
     * 这个房间里还没有这个人时也不建成员记录（成员列表里不多出一个从没来过的人），用一份不落库的代替
     */
    const joinInBackground = (roomId: string, username: string) => {
      // 不像普通加入那样顺手建房间：房间不在就是不在
      const room = database.getRoom(roomId);
      if (!room || room.archivedAt) {
        send(socket, {
          type: "error",
          code: room ? "ROOM_ARCHIVED" : "ROOM_NOT_FOUND",
          ...wsText(serverText(room ? "error.room.archivedJoin" : "error.room.notFound")),
        });
        socket.close(1008, room ? "Room archived" : "Room not found");
        return;
      }
      const existing = database.findParticipant(roomId, username);
      if (existing && existing.type !== "human") {
        send(socket, {
          type: "error",
          code: "USERNAME_TAKEN",
          ...wsText(serverText("error.name.otherType")),
        });
        return;
      }
      const now = new Date(clock()).toISOString();
      connection.background = true;
      connection.participant = existing ?? {
        id: randomUUID(),
        roomId,
        username,
        type: "human",
        status: "offline",
        joinedAt: now,
        lastSeenAt: now,
      };
      connection.lastHeartbeat = Date.now();
      sendRoomSnapshot(room);
    };

    // 还没加入房间的连接（加入请求、以及加入完成前跟着来的消息）进加入队列分片处理，顺序不变；
    // 已经加入的连接照常立即处理
    socket.on("message", (raw: RawData) => {
      if (!connections.has(connection)) return;
      if (connection.participant && !connection.queued) {
        handleMessage(raw);
        return;
      }
      connection.queued = (connection.queued ?? 0) + 1;
      joinQueue.push(() => {
        connection.queued! -= 1;
        // 排队期间连接已断开：不再为它算快照
        if (socket.readyState !== socket.OPEN) return;
        handleMessage(raw);
      });
    });

    // 每个事件的同步处理记下事件类型：主线程卡顿时说得出是哪类事件（类型只在跑得久时才解析）
    const handleMessage = (raw: RawData) =>
      slowOps.sync(
        () => `ws ${String((JSON.parse(raw.toString()) as { type?: unknown }).type ?? "")}`,
        () => processMessage(raw),
        connection.participant?.roomId,
      );

    const processMessage = (raw: RawData) => {
      let json: unknown;
      try {
        json = JSON.parse(raw.toString());
      } catch {
        send(socket, {
          type: "error",
          code: "INVALID_JSON",
          ...wsText(serverText("error.ws.invalidJson")),
        });
        return;
      }
      const parsed = clientEventSchema.safeParse(json);
      if (!parsed.success) {
        const messageTooLong = parsed.error.issues.some(
          (issue) => issue.code === "too_big" && issue.path.join(".") === "content",
        );
        // 已接入的 Agent 发来格式不对的事件：Bridge 与 Server 对不上，是我们的问题。
        // 人的页面、未接入的连接发来的可能是任何东西，不归档
        const sender = connection.participant;
        if (sender?.type === "agent" && !messageTooLong) {
          const type = (json as { type?: unknown } | null)?.type;
          recordIncident(
            classifyProtocolError(
              typeof type === "string" ? type : undefined,
              parsed.error.issues,
              {
                roomId: sender.roomId,
                agentName: sender.username,
                provider: sender.provider,
                codeVersion: runningCommit,
              },
            ),
          );
        }
        const sentId = (json as { type?: unknown; clientMessageId?: unknown } | null) ?? {};
        send(socket, {
          type: "error",
          code: messageTooLong ? "MESSAGE_TOO_LONG" : "INVALID_EVENT",
          ...wsText(
            messageTooLong
              ? serverText("error.message.tooLong", { max: LIMITS.maxMessageLength })
              : serverText("error.ws.invalidEvent"),
          ),
          // 格式不对的 message.send：同样带回 clientMessageId，网页标在先显示的那条上
          ...(sentId.type === "message.send" &&
          typeof sentId.clientMessageId === "string" &&
          sentId.clientMessageId.length <= 100
            ? { clientMessageId: sentId.clientMessageId }
            : {}),
        });
        return;
      }
      const event = parsed.data;

      if (event.type === "participant.join") {
        if (connection.participant) {
          send(socket, {
            type: "error",
            code: "ALREADY_JOINED",
            ...wsText(serverText("error.ws.alreadyJoined")),
          });
          return;
        }
        const principal = principalForToken(event.token);
        // 隧道里的连接只认 Hive 交给这个远端的那份凭证（房主令牌、别的访客令牌都不行）
        if (connection.tunnel && !tunnelToken(connection.tunnel.sessionId, event.token)) {
          send(socket, {
            type: "error",
            code: "TUNNEL_TOKEN",
            ...wsText(serverText("error.agentTunnel.wrongToken")),
          });
          socket.close(1008, "Forbidden");
          return;
        }
        if (!principal) {
          // 区分「从没被邀请」和「访问已到期 / 被移除」，后者给出明确原因
          const ended = isGuestToken(event.token)
            ? access.resolveToken(event.token, clock())
            : undefined;
          send(
            socket,
            ended
              ? { type: "error", ...endedMessages[endedState(ended)] }
              : {
                  type: "error",
                  code: "UNAUTHORIZED",
                  ...wsText(serverText("error.ws.invalidToken")),
                },
          );
          socket.close(1008, "Unauthorized");
          return;
        }
        if (principal.kind === "guest") {
          const home = homeGrant(principal).session;
          // 能进好几个房间的访客要进的这个已经结束了（或者从没进过）：告诉网页换到还能进的房间再连
          if (
            principal.access.identity &&
            event.participantType === "human" &&
            principal.access.username.toLocaleLowerCase() === event.username.toLocaleLowerCase() &&
            !principal.rooms.has(event.roomId) &&
            /^[A-Za-z0-9_-]+$/.test(event.roomId)
          ) {
            const latest = [...principal.access.grants]
              .reverse()
              .find((grant) => grant.session.roomId === event.roomId);
            send(socket, {
              type: "room.access-ended",
              roomId: event.roomId,
              reason: latest?.state === "expired" ? "expired" : "revoked",
              fallbackRoomId: home.roomId,
            });
            socket.close(4000, "room-ended");
            return;
          }
          if (
            !principal.rooms.has(event.roomId) ||
            principal.access.kind !== event.participantType ||
            principal.access.username.toLocaleLowerCase() !== event.username.toLocaleLowerCase()
          ) {
            send(socket, {
              type: "error",
              code: "ROOM_FORBIDDEN",
              ...wsText(
                serverText("error.invite.identity", {
                  name: principal.access.username,
                  room: home.roomId,
                }),
              ),
            });
            socket.close(1008, "Forbidden");
            return;
          }
          if (!database.getRoom(event.roomId)) {
            send(socket, {
              type: "error",
              code: "ROOM_NOT_FOUND",
              ...wsText(serverText("error.room.notFound")),
            });
            socket.close(1008, "Room not found");
            return;
          }
        }
        connection.principal = principal;
        if (!/^[\p{L}\p{N}_.-]+$/u.test(event.username) || !/^[A-Za-z0-9_-]+$/.test(event.roomId)) {
          send(socket, {
            type: "error",
            code: "INVALID_NAME",
            ...wsText(serverText("error.name.format")),
          });
          return;
        }
        // 被删除过的房间不再自动建回来：断线重连的旧标签页、只认这个房间的 Agent 收到后不再重连
        if (!database.getRoom(event.roomId) && database.roomWasDeleted(event.roomId)) {
          send(socket, {
            type: "error",
            code: "ROOM_DELETED",
            ...wsText(serverText("error.room.deleted", { room: event.roomId })),
          });
          socket.close(1008, "Room deleted");
          return;
        }
        // 别的 Hive 替这个人连着的后台连接：只认人，Agent 带了照旧当普通连接
        if (event.background && event.participantType === "human") {
          joinInBackground(event.roomId, event.username);
          return;
        }
        if (
          event.participantType === "agent" &&
          !database.agentAllowed(event.roomId, event.username, principal.kind === "guest")
        ) {
          send(socket, {
            type: "error",
            code: "ROOM_AGENT_EXCLUDED",
            ...wsText(serverText("error.room.excluded")),
          });
          socket.close(1008, "Agent excluded");
          return;
        }
        const { room, created: roomCreated } = database.ensureRoom(event.roomId, event.username);
        if (room.archivedAt) {
          send(socket, {
            type: "error",
            code: "ROOM_ARCHIVED",
            ...wsText(serverText("error.room.archivedJoin")),
          });
          socket.close(1008, "Room archived");
          return;
        }
        if (roomCreated) broadcastAll({ type: "rooms.changed", room });
        const key = participantKey(event.roomId, event.username);
        const namedConnections = onlineByName.get(key);
        const existingConnection = namedConnections?.values().next().value;
        const existingParticipant = existingConnection?.participant;
        if (
          (existingParticipant &&
            (event.participantType !== "human" || existingParticipant.type !== "human")) ||
          (event.participantType === "agent" && localAgents?.isRemoving(event.username))
        ) {
          send(socket, {
            type: "error",
            code: "USERNAME_TAKEN",
            ...wsText(serverText("error.name.online")),
          });
          return;
        }
        try {
          // 不能根据回环地址、名字、运行时或共享房主凭据推断它由本机启动。
          const managedAgentId =
            localAgents &&
            event.participantType === "agent" &&
            principal.kind === "admin" &&
            connection.local &&
            !connection.tunnel &&
            event.provider &&
            event.localLaunchId
              ? database.matchLocalLaunch(event.username, event.provider, event.localLaunchId)
              : undefined;
          const participant =
            existingParticipant ??
            database.upsertParticipant({
              roomId: event.roomId,
              username: event.username,
              type: event.participantType,
              ...(managedAgentId ? { managedAgentId } : {}),
              ...(event.persona ? { persona: event.persona } : {}),
              ...(event.provider ? { provider: event.provider } : {}),
            });
          // 旧 Bridge 会把快照里的委派当成普通任务补跑。
          if (
            participant.type === "agent" &&
            !event.gitProject &&
            database.listOpenInvocationsForAgent(participant.id).some((i) => i.gitHandoff)
          ) {
            send(socket, {
              type: "error",
              code: "GIT_HANDOFF_REQUIRED",
              message: "有待处理的 Git 交接，请升级 Bridge。",
            });
            socket.close(1008, "Git handoff required");
            return;
          }
          connection.participant = participant;
          if (managedAgentId && event.localLaunchId) connection.localLaunchId = event.localLaunchId;
          connection.lastHeartbeat = Date.now();
          bumpOfflineQuotaSeq(participant.id);
          offlineQuotas.delete(participant.id);
          offlineQuotaRefresh.delete(participant.id);
          if (participant.type !== "agent" || connection.principal?.kind !== "admin") {
            clearLastQuota(participant.id);
          } else {
            const cached = lastQuotas.get(participant.id);
            const existing =
              cached === undefined && !databaseClosed
                ? (database.getParticipantQuota(participant.id) ?? null)
                : (cached ?? null);
            lastQuotas.set(participant.id, existing);
            if (
              existing &&
              (existing.roomId !== participant.roomId || existing.provider !== participant.provider)
            ) {
              clearLastQuota(participant.id);
            }
          }
          if (participant.type === "agent") {
            telemetry?.feature("agent_join");
            connection.version = event.version;
            connection.workspace = event.workspace;
            connection.features = event.features;
            if (
              event.features?.includes(AGENT_FEATURES.activeTurn) ||
              event.features?.includes(AGENT_FEATURES.concurrentSessions)
            )
              connection.turn = new Map();
            if (event.features?.includes(AGENT_FEATURES.concurrentSessions))
              connection.turnsBySession = new Map();
            if (event.gitProject) connection.gitProject = event.gitProject;
            if (
              connection.principal?.kind === "admin" &&
              (event.features?.includes(AGENT_FEATURES.quotaRefresh) ||
                event.features?.includes(AGENT_FEATURES.quotaPools))
            ) {
              connection.quotaRefresh = "ready";
            }
          }
          const activeConnections = namedConnections ?? new Set<Connection>();
          activeConnections.add(connection);
          onlineByName.set(key, activeConnections);
          // 网页上给它设的模型、思考强度：先于快照推，快照里待处理的消息开工时就按它
          if (acceptsRemoteSettings(connection)) {
            send(socket, {
              type: "agent.settings",
              ...remoteSettings.get(participant.username),
            });
          }
          sendRoomSnapshot(room, event.pendingQuotaRequestId);
          // 房主的页面开了：只在有页面时连的后台连接（对方没升级的）跟着连上
          if (isOwnerPage(connection)) remoteLinks?.ownerPagesChanged();
          if (participant.type === "agent") {
            for (const invocation of database.listCancellingInvocations(participant.id)) {
              send(socket, { type: "agent.cancel", messageId: invocation.messageId });
            }
            scheduleAutoLead(event.roomId, participant.id);
          }
          if (!existingParticipant) {
            broadcast(event.roomId, {
              type: "presence.changed",
              participant: withAccess(participant),
            });
            broadcastRoomActivity(event.roomId);
          }
        } catch (error) {
          const hiveError = error instanceof HiveError ? error : undefined;
          send(socket, {
            type: "error",
            code: hiveError?.code ?? "JOIN_FAILED",
            ...wsText(
              hiveError?.text ??
                (hiveError ? hiveError.message : serverText("error.ws.joinFailed")),
            ),
          });
        }
        return;
      }

      const participant = connection.participant;
      if (!participant) {
        send(socket, {
          type: "error",
          code: "NOT_JOINED",
          ...wsText(serverText("error.ws.notJoined")),
        });
        return;
      }
      // 访客每次操作前都复核期限：到期或被移除后，已建立的连接也不能再收发
      if (!ensureActive(connection)) return;
      // 后台连接只收不发：换房间（要换就重新连）、发消息这些都回错，只放行心跳和 message.ack
      if (
        connection.background &&
        event.type !== "presence.heartbeat" &&
        event.type !== "message.ack"
      ) {
        send(socket, {
          type: "error",
          code: "BACKGROUND_READ_ONLY",
          ...wsText(serverText("error.ws.invalidEvent")),
          ...(event.type === "message.send" ? { clientMessageId: event.clientMessageId } : {}),
        });
        return;
      }
      const guest = connection.principal?.kind === "guest";
      if (event.type === "plugin.call") {
        const response = {
          type: "plugin.result" as const,
          requestId: event.requestId,
          roomId: participant.roomId,
        };
        try {
          if (
            !pluginRecords ||
            !connection.principal ||
            participant.type !== "human" ||
            event.roomId !== participant.roomId
          )
            throw new PluginDataError("PERMISSION_DENIED", "Room panel required");
          const result = pluginRecords.call(
            pluginActor(participant, connection.principal),
            event.pluginId,
            event.method,
            event.params,
          );
          send(socket, { ...response, result });
        } catch (error) {
          const expected = error instanceof PluginDataError;
          if (!expected) app.log.error({ err: error }, "plugin request failed");
          send(socket, {
            ...response,
            error: expected
              ? { code: error.code, message: error.message }
              : { code: "FAILED", message: "Plugin request failed" },
          });
        }
        return;
      }
      if (event.type === "room.switch") {
        // 访客能换到他能进的别的房间（同一份身份、同一个名字）
        if (
          participant.type !== "human" ||
          (connection.principal && !canAccessRoom(connection.principal, event.roomId))
        ) {
          send(socket, {
            type: "error",
            code: "ROOM_FORBIDDEN",
            ...wsText(
              serverText(
                participant.type === "human"
                  ? "error.auth.roomForbidden"
                  : "error.guest.ownerActions",
              ),
            ),
          });
          return;
        }
        const room = database.getRoom(event.roomId);
        if (!room || room.archivedAt) {
          send(socket, {
            type: "error",
            code: room ? "ROOM_ARCHIVED" : "ROOM_NOT_FOUND",
            ...wsText(serverText(room ? "error.room.archivedJoin" : "error.room.notFound")),
          });
          return;
        }
        if (event.roomId === participant.roomId) {
          sendRoomSnapshot(room);
          return;
        }
        const key = participantKey(event.roomId, participant.username);
        const namedConnections = onlineByName.get(key);
        const existingParticipant = namedConnections?.values().next().value?.participant;
        try {
          if (existingParticipant && existingParticipant.type !== "human") {
            throw new HiveError("USERNAME_TAKEN", serverText("error.name.online"));
          }
          const next =
            existingParticipant ??
            database.upsertParticipant({
              roomId: event.roomId,
              username: participant.username,
              type: "human",
            });
          const previousKey = participantKey(participant.roomId, participant.username);
          const previousConnections = onlineByName.get(previousKey);
          previousConnections?.delete(connection);
          if (!previousConnections?.size) {
            onlineByName.delete(previousKey);
            setStatus(connection, "offline");
          }
          connection.participant = next;
          connection.lastHeartbeat = Date.now();
          const activeConnections = namedConnections ?? new Set<Connection>();
          activeConnections.add(connection);
          onlineByName.set(key, activeConnections);
          sendRoomSnapshot(room);
          if (!existingParticipant) {
            broadcast(event.roomId, { type: "presence.changed", participant: withAccess(next) });
            broadcastRoomActivity(event.roomId);
          }
        } catch (error) {
          const hiveError = error instanceof HiveError ? error : undefined;
          send(socket, {
            type: "error",
            code: hiveError?.code ?? "JOIN_FAILED",
            ...wsText(hiveError?.text ?? serverText("error.ws.joinFailed")),
          });
        }
        return;
      }
      const ownerOnly =
        event.type === "topic.start" ||
        event.type === "budget.extend" ||
        event.type === "whiteboard.remove";
      if (guest && ownerOnly) {
        send(socket, {
          type: "error",
          code: "OWNER_ONLY",
          ...wsText(serverText("error.guest.ownerActions")),
        });
        return;
      }
      if (guest && event.type === "invocation.dismiss") {
        const foreign = event.invocationIds.some(
          (id) => database.getInvocation(id)?.requesterId !== participant.id,
        );
        if (foreign) {
          send(socket, {
            type: "error",
            code: "OWNER_ONLY",
            ...wsText(serverText("error.guest.dismissOwn")),
          });
          return;
        }
      }
      if (
        guest &&
        (event.type === "schedule.cancel" ||
          event.type === "schedule.pause" ||
          event.type === "schedule.resume")
      ) {
        // 访客只能取消 / 暂停 / 恢复以自己名义排的定时任务
        if (database.getSchedule(event.scheduleId)?.requesterId !== participant.id) {
          send(socket, {
            type: "error",
            code: "OWNER_ONLY",
            ...wsText(serverText(GUEST_SCHEDULE_OWN[event.type])),
          });
          return;
        }
      }
      if (guest && event.type === "invocation.preempt") {
        // 停下别人正在执行的任务：只有房主能做
        send(socket, {
          type: "error",
          code: "OWNER_ONLY",
          ...wsText(serverText("error.guest.preempt")),
        });
        return;
      }
      if (
        guest &&
        (event.type === "invocation.retry" ||
          event.type === "invocation.cancel" ||
          event.type === "invocation.steer")
      ) {
        const invocation = database.getInvocation(event.invocationId);
        // 访客只能管自己发起的调用；房主批准访客的请求不能由访客自己点
        // 换模型要花房主的钱、可能换到更贵的模型：只有房主能指定
        if (event.type === "invocation.retry" && (event.model || event.effort)) {
          send(socket, {
            type: "error",
            code: "OWNER_ONLY",
            ...wsText(serverText("error.guest.retryModel")),
          });
          return;
        }
        if (
          !invocation ||
          invocation.requesterId !== participant.id ||
          (event.type === "invocation.retry" && invocation.blockReason === "guest_approval")
        ) {
          send(socket, {
            type: "error",
            code: "OWNER_ONLY",
            ...wsText(serverText("error.guest.manageOwn")),
          });
          return;
        }
        const denied =
          event.type === "invocation.cancel"
            ? guestStopDenial(invocation, participant.id)
            : undefined;
        if (denied) {
          send(socket, { type: "error", code: "OWNER_ONLY", ...wsText(denied) });
          return;
        }
      }

      if (event.type === "presence.heartbeat") {
        connection.lastHeartbeat = Date.now();
        if (connection.participant?.status === "offline") setStatus(connection, "online");
        return;
      }
      if (event.type === "agent.typing") {
        if (participant.type === "agent") {
          if (connection.turnsBySession) {
            const previous = connection.turnsBySession;
            const next = new Map<string, Map<string, number>>();
            if (event.active && event.turnsBySession) {
              for (const [scope, items] of Object.entries(event.turnsBySession)) {
                if (!items.length) continue;
                const map = new Map(items.map(({ messageId, attempt }) => [messageId, attempt]));
                const prev = previous?.get(scope);
                next.set(scope, sameTurnMap(prev, map) ? prev! : map);
              }
            }
            connection.turnsBySession = next;
            const flat = new Map<string, number>();
            for (const map of next.values()) {
              for (const [id, attempt] of map) flat.set(id, attempt);
            }
            connection.turn =
              connection.turn && sameTurnMap(connection.turn, flat) ? connection.turn : flat;
          } else if (connection.turn || event.turn) {
            const flat = new Map(
              event.active ? event.turn?.map(({ messageId, attempt }) => [messageId, attempt]) : [],
            );
            connection.turn =
              connection.turn && sameTurnMap(connection.turn, flat) ? connection.turn : flat;
          }
          setStatus(connection, event.active ? "busy" : "online");
        }
        return;
      }
      if (event.type === "message.ack") return;
      if (event.type === "invocation.trace") {
        if (participant.type === "agent") recordTrace(participant, event.messageId, event.steps);
        return;
      }
      if (event.type === "approval.request") {
        if (participant.type === "agent") requestApproval(participant, event);
        return;
      }
      // Agent 不用人再答了（例如人已经在浏览器里登录完）：只能关自己发起的
      if (event.type === "approval.cancel") {
        const pending = approvals.get(event.requestId);
        if (
          participant.type === "agent" &&
          pending?.agentId === participant.id &&
          !pending.onSettle
        )
          settleApproval(event.requestId, "expired", { closed: "withdrawn" });
        return;
      }
      if (event.type === "quota.refresh") {
        if (!isOwnerPage(connection)) return;
        const member = database.getParticipant(event.agentId);
        if (!member || member.roomId !== participant.roomId) return;
        const target = onlineAgent(member.roomId, member.username);
        if (target?.participant?.id === member.id) void refreshQuota(target);
        else if (!target) void refreshOfflineQuota(member);
        return;
      }
      if (event.type === "git.published") {
        gitRequests.resolve(connection, event.requestId, event);
        return;
      }
      if (event.type === "agent.quota.result") {
        quotaRequests.resolve(connection, event.requestId, event);
        return;
      }
      if (event.type === "agent.quota") {
        if (retiredProfiles.has(connection)) return;
        if (participant.type !== "agent" || connection.principal?.kind !== "admin") return;
        connection.quota = event.quota;
        delete connection.quotaRequestId;
        saveLastQuota(participant, event.quota);
        if (connection.quotaRefresh === "failed") connection.quotaRefresh = "ready";
        notifyQuota(participant);
        return;
      }
      if (event.type === "agent.tools") {
        if (participant.type !== "agent") return;
        const next: AgentHiveTools | undefined =
          event.hive === "unavailable"
            ? {
                status: "unavailable",
                ...(event.detail ? { detail: redact(event.detail).slice(0, 500) } : {}),
                at: new Date(clock()).toISOString(),
              }
            : undefined;
        if (!next && !connection.hiveTools) return;
        connection.hiveTools = next;
        broadcast(participant.roomId, {
          type: "presence.changed",
          participant: withAccess(participant),
        });
        return;
      }
      if (event.type === "agent.models") {
        remoteModels.resolve(connection, event.requestId, event.list);
        return;
      }
      if (event.type === "agent.session") {
        if (retiredProfiles.has(connection)) return;
        // 只认房主自己的 Agent（joinToken 接入）：访客带入的 Agent 不能冒充本机 Agent 上报，
        // 否则房主点「在终端打开」时会 cd 进它给的目录（那里的配置、钩子可以跑任意代码）
        if (participant.type === "agent" && !guest) {
          const scope = event.roomSessionId ?? "main";
          let byScope = agentSessions.get(participant.id);
          if (!byScope) {
            byScope = new Map();
            agentSessions.set(participant.id, byScope);
          }
          byScope.set(scope, { sessionId: event.sessionId, cwd: event.cwd });
        }
        return;
      }
      // 换新会话的回答和生效通知：同样只认房主自己的 Agent，而且只认这次请求发给的那条连接
      if (event.type === "agent.new-session.ack") {
        if (participant.type !== "agent" || guest) return;
        if (!newSessionRequests.resolve(connection, event.requestId, event.queued)) return;
        if (event.queued) {
          const existing = pendingNewSessions.get(participant.id);
          const entry =
            existing?.connection === connection
              ? existing
              : { connection, all: false, sessions: new Set<string>() };
          if (event.sessionId) entry.sessions.add(event.sessionId);
          else entry.all = true;
          pendingNewSessions.set(participant.id, entry);
          broadcast(participant.roomId, {
            type: "presence.changed",
            participant: withAccess(participant),
          });
        } else forgetAgentSession(participant, event.sessionId);
        return;
      }
      if (event.type === "agent.new-session.applied") {
        if (participant.type !== "agent" || guest) return;
        forgetAgentSession(participant, event.sessionId);
        return;
      }
      if (
        event.type === "invocation.report" ||
        event.type === "invocation.retry" ||
        event.type === "invocation.cancel" ||
        event.type === "invocation.dismiss" ||
        event.type === "budget.extend" ||
        event.type === "whiteboard.remove" ||
        event.type === "schedule.cancel" ||
        event.type === "schedule.pause" ||
        event.type === "schedule.resume" ||
        event.type === "invocation.steer" ||
        event.type === "invocation.preempt"
      ) {
        try {
          if (event.type === "invocation.report") {
            if (participant.type !== "agent") {
              throw new HiveError("FORBIDDEN", serverText("error.auth.agentsReportOnly"));
            }
            handleReport(socket, participant, event);
            // 用量入账早于终态写入，两者独立确认。旧轮或已落定的终态也无需再投。
            if (
              event.attempt &&
              !event.usageOnly &&
              event.status !== "running" &&
              event.status !== "received"
            ) {
              send(socket, {
                type: "invocation.report-ack",
                messageId: event.messageId,
                attempt: event.attempt,
              });
            }
            return;
          }
          if (participant.type !== "human") {
            throw new HiveError("FORBIDDEN", serverText("error.auth.humansManageTasks"));
          }
          if (event.type === "invocation.dismiss") {
            for (const invocation of database.dismissInvocations(
              participant.roomId,
              event.invocationIds,
              participant.username,
            )) {
              broadcastAll({ type: "invocation.updated", invocation });
            }
          } else if (event.type === "invocation.retry")
            retryInvocation(participant, event.invocationId, event.model, event.effort);
          else if (event.type === "invocation.cancel") {
            cancelInvocation(participant, event.invocationId);
          } else if (event.type === "budget.extend") extendBudget(participant, event.turns);
          else if (event.type === "schedule.cancel")
            changeSchedule(participant, event.scheduleId, "cancel");
          else if (event.type === "schedule.pause")
            changeSchedule(participant, event.scheduleId, "pause");
          else if (event.type === "schedule.resume")
            changeSchedule(participant, event.scheduleId, "resume");
          else if (event.type === "invocation.steer")
            steerInvocation(participant, event.invocationId);
          else if (event.type === "invocation.preempt") {
            preemptInvocation(participant, event.invocationId);
          } else if (
            database.removeWhiteboardEntry(participant.roomId, event.entryId, event.updatedAt)
          ) {
            broadcast(participant.roomId, {
              type: "whiteboard.removed",
              roomId: participant.roomId,
              entryId: event.entryId,
            });
          }
        } catch (error) {
          const hiveError = error instanceof HiveError ? error : undefined;
          recordServerError(error, `ws ${event.type}`, participant.roomId);
          send(socket, {
            type: "error",
            code: hiveError?.code ?? "REQUEST_FAILED",
            ...wsText(
              hiveError?.text ??
                (hiveError ? hiveError.message : serverText("error.ws.requestFailed")),
            ),
          });
        }
        return;
      }
      if (event.type === "topic.start") {
        // 只有人能开启新话题；Agent 不能借此清掉其他 Agent 的上下文
        if (participant.type !== "human") {
          send(socket, {
            type: "error",
            code: "TOPIC_FORBIDDEN",
            ...wsText(serverText("error.topic.humansOnly")),
          });
          return;
        }
        if (
          event.sessionId &&
          database.session(participant.roomId, event.sessionId)?.archived !== 0
        ) {
          send(socket, {
            type: "error",
            code: "SESSION_UNAVAILABLE",
            ...wsText(serverText("error.request.invalid")),
          });
          return;
        }
        const started = serverText("topic.started", { name: participant.username });
        createAndDispatchMessage(participant, {
          content: zhText(started),
          text: started,
          clientMessageId: `topic-${randomUUID()}`,
          ...(event.sessionId ? { sessionId: event.sessionId } : {}),
          kind: "topic",
        });
        return;
      }
      if (event.type === "message.delete") {
        try {
          recallMessage(participant, event.messageId, Boolean(event.stop));
        } catch (error) {
          const hiveError = error instanceof HiveError ? error : undefined;
          send(socket, {
            type: "error",
            code: hiveError?.code ?? "DELETE_FAILED",
            ...wsText(
              hiveError?.text ??
                (hiveError ? hiveError.message : serverText("error.ws.recallFailed")),
            ),
          });
        }
        return;
      }

      if (event.type === "question.answer") {
        try {
          if (participant.type !== "human") {
            throw new HiveError("FORBIDDEN", serverText("error.auth.humansAnswer"));
          }
          const result = submitAnswer(participant, event);
          if (!result.created) send(socket, { type: "message.created", message: result.message });
        } catch (error) {
          const hiveError = error instanceof HiveError ? error : undefined;
          send(socket, {
            type: "error",
            code: hiveError?.code ?? "ANSWER_FAILED",
            ...wsText(
              hiveError?.text ??
                (hiveError ? hiveError.message : serverText("error.ws.answerFailed")),
            ),
          });
        }
        return;
      }

      try {
        // 重发同一条消息（断线重试）直接返回已有结果，附件此时已经绑定在那条消息上
        const sent = database.findMessageByClientId(participant.id, event.clientMessageId);
        if (sent && event.sessionId && sent.sessionId !== event.sessionId)
          throw new HiveError("SESSION_MISMATCH", serverText("error.request.invalid"));
        if (sent) {
          send(socket, { type: "message.created", message: sent });
          return;
        }
        // 仅约束 Bridge 自动交付的新回复。已入库的同编号回复即使后来撤回也要确认；
        // 手动发言仍按 completeFromReply 的规则保留消息、停止后不再派发。
        let finalFor: Invocation | undefined;
        if (participant.type === "agent" && event.requireActiveParent && event.parentMessageId) {
          const invocation = database.getInvocationFor(event.parentMessageId, participant.id);
          if (
            event.parentAttempt !== undefined &&
            event.parentAttempt !== (invocation?.attempts ?? 1)
          )
            throw new HiveError("REPLY_SUPERSEDED", serverText("error.message.replySuperseded"));
          if (invocation?.status === "cancelling" || invocation?.status === "cancelled")
            throw new HiveError("REPLY_STOPPED", serverText("error.message.replyStopped"));
          const parent = database.getMessage(event.parentMessageId);
          if (parent?.roomId === participant.roomId && parent.deletedAt)
            throw new HiveError("REPLY_RECALLED", serverText("error.message.replyRecalled"));
          finalFor = invocation;
        }
        const attachmentIds = [...new Set(event.attachmentIds ?? [])];
        const claimed =
          attachmentIds.length && connection.principal
            ? attachments.claim(attachmentIds, {
                roomId: participant.roomId,
                uploader: uploaderOf(connection.principal),
              })
            : undefined;
        const result = createAndDispatchMessage(
          participant,
          {
            content: event.content,
            clientMessageId: event.clientMessageId,
            ...(event.sessionId ? { sessionId: event.sessionId } : {}),
            ...(event.replyToMessageId ? { replyToMessageId: event.replyToMessageId } : {}),
            ...(event.parentMessageId ? { parentMessageId: event.parentMessageId } : {}),
            ...(event.quotedMessageId ? { quotedMessageId: event.quotedMessageId } : {}),
            ...(claimed
              ? {
                  attachments: claimed,
                  onInsert: (messageId: string) => attachments.bind(attachmentIds, messageId),
                }
              : {}),
          },
          { ...(event.steer ? { steer: true } : {}), ...(finalFor ? { finalFor } : {}) },
        );
        if (!result.created) {
          send(socket, { type: "message.created", message: result.message });
          return;
        }
      } catch (error) {
        const hiveError = error instanceof HiveError ? error : undefined;
        send(socket, {
          type: "error",
          code: hiveError?.code ?? "MESSAGE_FAILED",
          ...(hiveError?.retryAfterMs ? { retryAfterMs: hiveError.retryAfterMs } : {}),
          ...wsText(
            hiveError?.text ?? (hiveError ? hiveError.message : serverText("error.ws.sendFailed")),
          ),
          // 网页先显示了这条：带上它的 clientMessageId，好在那条上标「没发出去」、可重试
          clientMessageId: event.clientMessageId,
        });
      }
    };

    socket.on("close", () => disconnect(connection));
    socket.on("error", () => disconnect(connection));
  });

  // 电脑睡眠（合盖）期间整个进程被挂起，醒来时定时器一次性补跑：这时连接的「最后心跳」都很旧，
  // 但不是对方掉线，只是这边也没在跑。检测到这种时间跳变就先给一轮宽限，等 Agent 重新报到
  const heartbeatIntervalMs = Math.min(15_000, Math.max(1_000, heartbeatTimeoutMs / 3));
  let lastHeartbeatCheck = Date.now();
  const heartbeatTimer = setInterval(() => {
    const now = Date.now();
    const resumedFromSleep = now - lastHeartbeatCheck > heartbeatIntervalMs * 3;
    lastHeartbeatCheck = now;
    if (resumedFromSleep) {
      for (const connection of connections) connection.lastHeartbeat = now;
      return;
    }
    for (const connection of connections) {
      if (connection.participant && now - connection.lastHeartbeat > heartbeatTimeoutMs) {
        connection.socket.close(1001, "Heartbeat timeout");
        disconnect(connection);
      }
    }
  }, heartbeatIntervalMs);
  heartbeatTimer.unref();
  const invocationTimer = setInterval(
    () => slowOps.sync("timer sweepStaleInvocations", sweepStaleInvocations),
    sweepIntervalMs,
  );
  // 扫完再隔一段时间才扫下一次（不是固定间隔）：任务线一多一次就要扫一分钟，固定 30 秒一次等于一直在扫，
  // 主线程持续有三成时间耗在拉起 git 上。启动后也先等一会：换代后最初这段时间要留给本机 Agent 重连
  const worktreeScanDelay = options.worktreeScan?.initialDelayMs ?? 60_000;
  const worktreeScanInterval = options.worktreeScan?.intervalMs ?? 60_000;
  let worktreeTimer: NodeJS.Timeout | undefined;
  const scheduleWorktreeScan = (delay: number) => {
    worktreeTimer = setTimeout(() => {
      void worktrees
        .scan()
        .catch((error) => app.log.warn({ err: error }, "worktree cleanup scan failed"))
        .finally(() => {
          if (!shuttingDown) scheduleWorktreeScan(worktreeScanInterval);
        });
    }, delay);
    worktreeTimer.unref();
  };
  scheduleWorktreeScan(worktreeScanDelay);
  app.decorate("runWorktreeCleanup", () => worktrees.scan());
  // 里程碑（含合入后自动转成的）放几天就收进历史，白板和「进展」里不留过期的事
  const archiveStaleMilestones = () => {
    try {
      for (const entry of database.archiveStaleMilestones(
        new Date(clock() - MILESTONE_ARCHIVE_MS).toISOString(),
      ))
        broadcast(entry.roomId, {
          type: "whiteboard.removed",
          roomId: entry.roomId,
          entryId: entry.id,
          archivedEntry: entry,
        });
    } catch (error) {
      app.log.warn({ err: error }, "milestone archive failed");
    }
  };
  const milestoneTimer = setInterval(archiveStaleMilestones, 60 * 60_000);
  milestoneTimer.unref();
  // 分支是在工作区里切的（Agent 或人在终端里切），没有事件可听：隔一会儿读一下 HEAD
  const branchTimer = setInterval(() => {
    try {
      slowOps.sync("timer checkRoomBranches", checkRoomBranches);
    } catch (error) {
      app.log.warn({ err: error }, "room branch check failed");
    }
  }, options.branchCheckMs ?? 10_000);
  branchTimer.unref();
  // 到点就断开访客，不等它下一次操作；每次操作和重连时也会复核
  const accessTimer = setInterval(sweepExpiredAccess, options.accessSweepMs ?? 10_000);
  // 测试里直接触发清理
  app.decorate("localSecret", localSecret);
  app.decorate("attachmentStore", attachments);
  app.decorate("runSchedules", runSchedules);
  app.decorate("hiveDatabase", database);
  app.decorate("incidentDesk", incidentDesk);
  // 测试里直接跑一次「每天按保留设置删」（见 room-retention.test.ts）
  app.decorate("roomRetention", roomRetention);
  /**
   * 关闭前先让本机 Agent 正常下线：要趁 WebSocket 还连着（Windows 上靠它通知 Agent 退出），
   * app.close() 时连接已经被关掉了。换代交接时不下线，由 onClose 交给下一个 Server。
   */
  // 启动日志里打印一次性设置链接用（index.ts）；设过密码时为 undefined
  app.decorate("ownerSetupPath", () => {
    const token = ownerPassword.setupTokenValue();
    return token ? `/?setup=${token}` : undefined;
  });
  app.decorate("prepareClose", async () => {
    if (localAgents && !handoverPending(options.handoverFile)) await localAgents.shutdown();
  });
  const attachmentTimer = setInterval(
    () => {
      try {
        if (attachments.sweep().removedRows) {
          const rooms = database
            .connection()
            .prepare("SELECT id FROM rooms WHERE attachment_notice IS NOT NULL")
            .pluck()
            .all() as string[];
          for (const roomId of rooms) attachmentSpace.refresh(roomId);
        }
      } catch (error) {
        app.log.warn({ err: error }, "attachment sweep failed");
      }
    },
    options.attachmentSweepMs ?? 10 * 60_000,
  );
  attachmentTimer.unref();
  invocationTimer.unref();

  /**
   * 有副作用的启动：拉起 / 接管本机 Agent、连 IM、把上一个 Server 留下的调用收尾、补发续接和到点的定时任务、
   * 防睡眠、使用统计。startAfterListen 时由 index.ts 在端口绑定成功后调（只做一次），否则在 onReady 里做。
   */
  let servicesStarting: Promise<void> | undefined;
  const startServices = (): Promise<void> =>
    (servicesStarting ??= (async () => {
      telemetry?.start();
      void keepAwake?.start();
      void nearby?.start();
      archiveStaleMilestones();
      await localAgents?.start();
      agentTunnels?.start();
      if (!sandbox) imHub.start();
      mailHub.start();
      remoteLinks?.start();
      supersedeStale();
      for (const invocation of database.listPendingContinuations())
        deliverContinuation(invocation.id);
      // 重启前到点没发出的定时任务：宽限期内照常发出，超过的标为错过
      runSchedules();
      actionsWatches?.start((error) =>
        app.log.warn({ err: error }, "GitHub Actions watch sweep failed"),
      );
      // 消息保留：启动后等一会儿（Agent 都连上、补发做完）删一次，之后每天一次
      if (options.roomRetention !== false)
        roomRetention.start(options.roomRetentionDelayMs ?? 60_000, 24 * 60 * 60_000);
      markServicesStarted();
    })());
  if (options.startAfterListen) app.decorate("startServices", startServices);
  else app.addHook("onReady", startServices);

  app.addHook("onClose", async () => {
    shuttingDown = true;
    actionsWatches?.close();
    clearTimeout(worktreeTimer);
    clearInterval(milestoneTimer);
    await worktrees.close();
    keepAwake?.close();
    stopCliTelemetry?.();
    telemetry?.close();
    // 换代重启：本机 Agent 交给下一个 Server 接管，正在跑的任务不中断；否则先让它们正常离线
    if (localAgents && consumeHandover(options.handoverFile)) {
      localAgents.detach();
      app.log.info("本机 Agent 已交接给下一个 Server，进程保持运行");
    } else {
      await localAgents?.shutdown();
    }
    await remoteLinks?.stop();
    await imHub.close();
    await mailHub.close();
    await agentTunnels?.close();
    stopNearbyPush();
    await nearby?.close();
    clearInterval(heartbeatTimer);
    clearInterval(invocationTimer);
    clearInterval(branchTimer);
    clearInterval(accessTimer);
    clearInterval(attachmentTimer);
    roomRetention.stop();
    if (scheduleTimer) clearTimeout(scheduleTimer);
    for (const timer of leadTimers.values()) clearTimeout(timer);
    leadTimers.clear();
    for (const connection of connections) {
      // 后台连接没改过在线状态，它的成员可能根本没有记录
      if (connection.participant && !connection.background)
        database.setParticipantStatus(connection.participant.id, "offline");
      connection.socket.close(1001, "Server shutting down");
    }
    connections.clear();
    onlineByName.clear();
    // 运行时可指定很短的提问时限。数据库关闭后不能让回调再去读取已失效的申请。
    for (const pending of approvals.values()) clearTimeout(pending.timer);
    approvals.clear();
    approvalByQuestion.clear();
    databaseClosed = true;
    database.close();
  });

  return app;
}
