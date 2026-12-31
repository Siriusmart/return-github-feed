import { z } from "zod";
import { reasoningEffortSchema } from "./reasoning-effort.js";
import { cliEffortConfigSchema } from "./cli-effort.js";
import { agentAvatarSchema } from "./agent-avatar.js";
import {
  claudeCacheTtlSchema,
  claudeCompactWindowSchema,
  contextCompactionSchema,
} from "./claude-context.js";
import { agentCodeVersionSchema } from "./agent-version.js";
import { installKindSchema } from "./install-kind.js";
import { failureKindSchema } from "./failure-kind.js";
import { serverTextSchema } from "./server-text.js";
import { mailNoticeSchema } from "./mail.js";
import { mcpSignInSchema } from "./mcp-signin.js";
import { worktreeCleanupEventSchema } from "./worktree.js";
import {
  pluginCallSchema,
  pluginResultSchema,
  pluginRecordsChangedSchema,
} from "./plugin-resources.js";
export * from "./plugin-resources.js";
import { pluginsChangedEventSchema } from "./plugin-manifest.js";
import {
  nearbyKnocksEventSchema,
  nearbyOffersEventSchema,
  nearbyOutgoingEventSchema,
  nearbyPeersEventSchema,
  nearbyStateEventSchema,
} from "./nearby.js";
import { SKILL_ID_PATTERN, SKILL_SOURCE_PATTERN } from "./skill-market.js";
import { federationSchema, hiveIdSchema, remoteMentionEventSchema } from "./remote-rooms.js";
import { guestRoomsChangedEventSchema } from "./guest-rooms.js";

export const LIMITS = {
  /**
   * 单个 Agent 每分钟最多发言条数，防止失控刷屏。服务端代发的子任务回执不算这个 Agent 发言。
   * 转交链本身不再限深度、不限总条数：hive_invoke 派活 → 回执 → 再派活是正常推进，多少轮都不拦；
   * 真正的死循环由下面的「来回检测」和每分钟条数兜住（rd #6608）。
   */
  maxAgentRepliesPerMinute: 12,
  /**
   * 来回检测：同一对 Agent 不经人、互相 @ 的连续消息条数（沿回复链往上数，两边交替发言）达到这个数，
   * 下一次唤醒就暂停等人确认。8 条＝各说 4 次：一问一答、review 一来一回改两轮都在 8 条以内，
   * 再往下仍没人插话、也没有附件或白板更新这类实际产出，基本是在客套或绕圈子。
   * 派活（hive_invoke）、子任务回执、定时触发不算互相 @，遇到就断开计数；人点「继续」按追加的轮数放宽。
   */
  maxAgentPingPongMessages: 8,
  /** 防止误粘巨型文件；展示折叠和模型上下文预算与此保护上限分开。单位为 UTF-16 code units。 */
  maxMessageLength: 100_000,
  /** 容纳上限内正文的 UTF-8 / JSON 转义开销，同时限制传输层的内存占用。 */
  maxClientPayloadBytes: 1_048_576,
  /**
   * 自上一条人类消息以来，房间内 Agent 发言触发其他 Agent 的最多轮数；人一发言即清零。
   * 这是费用刹车，不是防循环：环路由来回检测、每分钟条数、同一对每天次数兜住，
   * 所以放得比较宽，一次委派几个 Agent、来回 review 两轮的协作不用人中途点「继续」。
   * 服务端代发的子任务回执、进度消息不计入；hive_invoke 的派活消息和被委派方对派活的最终答复
   * （不再 @ 别人时）也不计入，委派链来回多少轮都不占这份额度。
   */
  maxConsecutiveAgentTurns: 50,
  /** 同一对 Agent（发起方 → 目标）在一个房间里 24 小时内经普通 @ 的最多唤醒次数；派活和回执不计 */
  maxAgentPairTurnsPerDay: 100,
  /** running 调用超过这么久没有任何回报，视为结果未知（timed_out） */
  invocationStaleMs: 10 * 60_000,
  /** Agent 在线却一直没确认收到 @，视为投递未被接收 */
  invocationUnacknowledgedMs: 2 * 60_000,
  maxWhiteboardEntriesPerSlot: 50,
  maxTodoTitleLength: 200,
  maxTodoNoteLength: 5000,
  maxTodosPerRoom: 1000,
  /** hive_ask_human 的选项数上限（字母 A 起依次分配）与每项长度 */
  maxQuestionOptions: 10,
  maxQuestionOptionLength: 64,
  /** 点选回答里「其它」输入的长度上限 */
  maxQuestionOtherLength: 2000,
  /** hive_question_withdraw 收回提问时写的原因（显示在提问卡片上） */
  maxQuestionWithdrawReasonLength: 200,
  /**
   * 在网页或用 hive_identity_set 给 Agent 设的身份（擅长什么、负责什么）：和成员列表里每人的截断长度一致，
   * 写进别的 Agent 的提示词时不会被截掉
   */
  maxAgentIdentityLength: 200,
  /** 邀请与续期的最长时长（分钟），超过请选「永久」 */
  maxInviteMinutes: 365 * 24 * 60,
  /** 附件：单个文件、单条消息的件数与总量；房间总量与个人未发送暂存量可在 Server 配置里调整 */
  maxAttachmentBytes: 20 * 1024 * 1024,
  maxAttachmentsPerMessage: 10,
  maxMessageAttachmentBytes: 50 * 1024 * 1024,
  defaultRoomAttachmentQuotaBytes: 1024 * 1024 * 1024,
  defaultPendingAttachmentQuotaBytes: 200 * 1024 * 1024,
  /** 每个上传者每分钟最多上传次数 */
  maxAttachmentUploadsPerMinute: 30,
  /** 上传后一直没随消息发出的附件，过期即清理 */
  pendingAttachmentTtlMs: 24 * 60 * 60_000,
  maxAttachmentNameLength: 200,
  /** 定时任务：每个房间同时待执行的上限、最远可以排到多久以后、到点后多久内仍照常执行（超过即标为已错过） */
  maxActiveSchedulesPerRoom: 20,
  maxScheduleAheadMs: 30 * 24 * 60 * 60_000,
  scheduleGraceMs: 10 * 60_000,
  maxScheduleTaskLength: 4000,
  /** 周期定时任务：最短间隔（分钟）、一个周期最多执行几次 */
  minScheduleIntervalMinutes: 5,
  maxScheduleOccurrences: 288,
  /** 执行中途发给人看的进度消息：人发起的任务每个最多几条（Agent 之间的委派只允许一条，防止刷屏） */
  maxProgressPerTask: 3,
  /** Agent 执行中申请权限（运行时的审批请求）等人批的最长时间，过时按拒绝 */
  approvalTimeoutMs: 10 * 60_000,
  /** 执行过程：每步摘要与中途文字的长度上限、每次调用在内存里最多保留的步数 */
  maxTraceSummaryLength: 300,
  maxTraceTextLength: 2000,
  maxTraceSteps: 300,
  maxTraceStepsPerEvent: 50,
} as const;

/** 房间会话归属："main"（主对话）或子会话 UUID */
export const roomSessionScopeSchema = z.union([z.literal("main"), z.string().uuid()]);
export type RoomSessionScope = z.infer<typeof roomSessionScopeSchema>;

export const participantTypeSchema = z.enum(["human", "agent"]);
export const participantStatusSchema = z.enum(["online", "offline", "busy"]);
export const agentProviderSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[A-Za-z0-9_.-]+$/);

/**
 * 凭限时邀请进入的访客（及其带入的 Agent）的访问期限；房主和本机 Agent 没有这个字段。
 * expiresAt 为 null 表示永久（仍可被房主撤销）。
 */
export const participantAccessSchema = z.object({
  kind: z.literal("guest"),
  sessionId: z.string().uuid(),
  expiresAt: z.string().datetime().nullable(),
  /** 访客带入的 Agent：带它进来的访客名字；它随访客一起到期或被移除 */
  sponsorName: z.string().optional(),
  /** 已到期或被移除：留在离线列表里（下次可能再被邀请），但不能再访问 */
  ended: z.boolean().optional(),
  /** 被房主移除或所在链接被撤销（区别于自然到期）：不能续期，只能重新邀请 */
  revoked: z.boolean().optional(),
  /** 房主暂停了这个访客 Agent：暂时连不上，恢复后它自己会重连回来 */
  paused: z.boolean().optional(),
  /** 房主接入的远端 Agent（设置里「接入远端 Agent」）：不是哪位访客带来的，只能进这一个房间 */
  remote: z.boolean().optional(),
  /** 凭别的访客发的链接进来的：发链接的那位的名字；那位被移出、到期或链接被撤销时他一起断开 */
  inviterName: z.string().optional(),
  /**
   * 凭邀请进来的人能不能只读查看工作区文件与 git 变更（按每次邀请设，房主可在成员菜单「改权限…」里改）。
   * 访客带的 Agent、飞书群访客、远端 Agent 和老版本 Server 没有这个字段
   */
  showFiles: z.boolean().optional(),
  /**
   * 凭邀请进来的人在这个房间的另外三项权限（和 showFiles 一样只给本人，房主改了马上推）：
   * 能直接让 Agent 干活、能看执行过程、能再邀请别人（实际能不能发，凭别的访客的链接进来的一律不能）。
   * 房主的成员菜单据此打开「改权限…」时的现值，他自己的页面据此收起执行过程、去掉「邀请成员」。
   * 老版本 Server 没有这三项：房主页面据此不给「改权限…」（那时 PATCH 只收 showFiles）
   */
  allowAgents: z.boolean().optional(),
  showTrace: z.boolean().optional(),
  allowInvite: z.boolean().optional(),
});

/** Agent 在某个房间实际的工作目录：加入房间时上报，成员列表据此显示、提示工作区变更是否已生效 */
export const agentWorkspaceSchema = z.object({
  /** Provider 进程实际的工作目录 */
  cwd: z.string().min(1).max(4096),
  /** 建这个房间的会话时房间设置的工作区（原样）；和房间当前的不同，说明变更还没生效 */
  roomWorkspace: z.string().min(1).max(4096).optional(),
  /** 房间工作区没有用上的原因（目录不存在、不在允许范围内等） */
  note: z.string().max(2000).optional(),
  /**
   * 工作区档却没有系统沙箱（Windows 上的 Claude Code）：命令能访问工作区以外的文件，
   * 有风险的操作靠运行时的审核加人工审批。成员列表据此显示「无沙箱」
   */
  noSandbox: z.boolean().optional(),
});
export type AgentWorkspace = z.infer<typeof agentWorkspaceSchema>;

/**
 * Agent 的 Hive 工具（hive_* MCP）连不上：Agent 读不到附件、看不到白板，回复只能靠 Bridge 代发。
 * Bridge 从运行时的启动信息里看到 hive MCP 失败时上报，连上后清除。
 */
export const agentHiveToolsSchema = z.object({
  status: z.literal("unavailable"),
  /** 运行时给出的原因（已截断、去掉本机用户目录）；运行时没说时为空 */
  detail: z.string().max(500).optional(),
  at: z.string().datetime(),
});
export type AgentHiveTools = z.infer<typeof agentHiveToolsSchema>;

/**
 * Agent 最近一轮结束时的上下文和缓存，由 Server 从这一轮的用量算出：会话现在多大、离自动压缩还有多远、
 * 缓存大约什么时候过期。只放拿得准的数：Runtime 没报缓存有效期就没有 cacheExpiresAt。
 */
export const agentContextStatusSchema = z.object({
  /** 最后一次请求的上下文 token（压缩过的话是压缩后的） */
  contextTokens: z.number().int().min(0).max(100_000_000),
  /** 这一轮传给 Claude Code 的自动压缩阈值 */
  compactWindow: z.number().int().min(0).max(100_000_000).optional(),
  /** 模型的上下文窗口 */
  contextWindow: z.number().int().min(0).max(100_000_000).optional(),
  /** 最后一次请求 + 缓存有效期：缓存大约在这时过期 */
  cacheExpiresAt: z.string().datetime().optional(),
  /** 最后一次模型请求的时间 */
  at: z.string().datetime(),
});

/** Agent 最近一轮实际用的模型（运行时报的；设置里选「运行时默认」时靠它知道到底是哪个） */
export const agentLastModelSchema = z.object({
  id: z.string().min(1).max(120),
  /** 那一轮的思考强度（传给运行时的，或运行时报出的会话当前值）；不知道不填 */
  effort: z.string().max(32).optional(),
  at: z.string().datetime(),
});
export type AgentLastModel = z.infer<typeof agentLastModelSchema>;
export type AgentContextStatus = z.infer<typeof agentContextStatusSchema>;

/** 服务商返回的额度窗口。只收固定类别、数字和时间，不传原始账号、请求头或错误。 */
export const quotaWindowSchema = z
  .object({
    kind: z.enum(["primary", "secondary", "opus", "sonnet", "premium", "chat", "completions"]),
    /** Bee / pi 收到的订阅响应头所属服务。仅限已识别的类别。 */
    source: z.enum(["codex", "claude"]).optional(),
    /** Antigravity 明确区分的模型额度池。同一周期可以在不同池各出现一次。 */
    pool: z.enum(["gemini", "claude-gpt"]).optional(),
    minutes: z.number().int().positive().max(525600).optional(),
    remaining: z.number().min(0).max(100).optional(),
    status: z.enum(["allowed", "warning", "rejected", "unlimited"]).optional(),
    resetsAt: z.string().datetime().optional(),
    at: z.string().datetime(),
  })
  .refine((window) => window.remaining !== undefined || window.status !== undefined);
export type QuotaWindow = z.infer<typeof quotaWindowSchema>;
export const agentQuotaSchema = z
  .array(quotaWindowSchema)
  .min(1)
  .max(7)
  .refine(
    (windows) =>
      windows.every(
        (w) =>
          w.source === windows[0]?.source &&
          Boolean(w.pool) === Boolean(windows[0]?.pool) &&
          (!w.pool || (!w.source && (w.kind === "primary" || w.kind === "secondary"))),
      ) && new Set(windows.map((w) => `${w.pool ?? ""}/${w.kind}`)).size === windows.length,
  );

export const participantSchema = z.object({
  id: z.string().uuid(),
  roomId: z.string().min(1).max(64),
  username: z.string().min(1).max(32),
  type: participantTypeSchema,
  status: participantStatusSchema,
  /**
   * 角色描述（网页上叫「身份」：擅长什么、负责什么）。房主在网页上、或 Agent 用 hive_identity_set 设过的优先，
   * 没设过就是 Agent 接入时用 --persona 报的；成员栏、@ 补全、各 Agent 提示词里的成员列表都用它
   */
  persona: z.string().max(500).optional(),
  /** 身份是在 Hive 里设的（不是接入时报的）：谁、什么时候设的。Agent 重连时不会被 --persona 改回去 */
  personaEdited: z
    .object({ by: z.string().min(1).max(64), at: z.string().datetime() })
    .optional()
    .catch(undefined),
  provider: agentProviderSchema.optional(),
  joinedAt: z.string().datetime(),
  /** 最后在线：连上、断开、状态变化、发消息都会更新；判断 Agent 离线了多久用它 */
  lastSeenAt: z.string().datetime(),
  /**
   * 最近活跃：只在发消息、开始干活（变成忙碌）时更新，连上、断开、重连都不动。
   * 成员列表按它排序；旧版 Server 不报时按 lastSeenAt 排
   */
  lastActiveAt: z.string().datetime().optional(),
  access: participantAccessSchema.optional(),
  /** 在线的 Agent 上报的代码版本（旧版 Bridge 不上报） */
  version: agentCodeVersionSchema.optional(),
  /** 在线的 Agent 运行的代码比 Server 当前的旧：重启后才用上新代码 */
  outdated: z.boolean().optional(),
  /** 在线的 Agent 在本房间实际的工作目录（旧版 Bridge 不上报） */
  workspace: agentWorkspaceSchema.optional(),
  /** 在线的 Agent 的 Hive 工具连不上（连得上、旧版 Bridge 不上报时没有） */
  hiveTools: agentHiveToolsSchema.optional(),
  /** 在线的 Agent 最近一轮结束时的上下文和缓存（从用量算；Runtime 不报时没有） */
  context: agentContextStatusSchema.optional(),
  /** 仅发往房主网页。上次连接的历史读数单独标记，旧网页也不会误认为实时值。 */
  quota: agentQuotaSchema.optional(),
  lastQuota: agentQuotaSchema.optional(),
  quotaRefresh: z.enum(["ready", "loading", "failed"]).optional(),
  /** 房主给它换了新会话，它手上的任务做完才换（按房间；换好、断线后没有） */
  newSessionPending: z.boolean().optional(),
  /** 房主按单个房间会话（"main" 或子会话 UUID）安排了换新会话，该会话上的任务做完再换 */
  newSessionPendingSessions: z.array(roomSessionScopeSchema).max(64).optional(),
  /** Agent 在这个房间最近一轮实际用的模型（从用量账本取，Hive 重启后也在） */
  lastModel: agentLastModelSchema.optional(),
  /**
   * Agent 显示用的头像图标：设置里选的，或「自动」按模型认出的厂商（不是运行时自家的模型时）。
   * 没有时界面按 provider 显示运行时的图标；认不出的值当作没有
   */
  avatar: agentAvatarSchema.optional().catch(undefined),
  roomSinceSeq: z.number().int().nonnegative().optional(),
  roomBlocked: z.boolean().optional(),
  /** 服务端核实由本机启动的成员，每次加入都会换一个版本。与进程的私有启动标记无关。 */
  managedRevision: z.string().uuid().optional(),
  hidden: z.boolean().optional(),
});

/** 外部 IM 渠道：飞书（含 Lark）与个人微信 */
export const imChannelSchema = z.enum(["feishu", "wechat"]);
/** 经外部 IM 发进房间的消息：发言者仍是本人，这里只标记来源，供界面显示「来自飞书」 */
export const messageViaSchema = z.object({
  channel: imChannelSchema,
  /**
   * 飞书群里没 @ 机器人的消息（开了「同步群里全部消息」）：只记进房间给人看、给 Agent 当上下文，
   * 不唤醒任何 Agent（主 Agent 也不接）、不重置 Agent 连续轮数、不推回 IM
   */
  passive: z.boolean().optional(),
  /**
   * 飞书群里别的机器人（智能体）发的。和 passive 一起出现时只同步进房间、不派活（默认如此，哪怕它 @ 了
   * Hive 的机器人、回复了它的消息，免得两个机器人互相 @ 来回刷）；没有 passive 的是它在接房间里某个 Agent 的话
   * （那个 Agent 不久前在群里真 @ 过它，它回复或 @ 了 Hive 的机器人）：正文开头 @ 那个 Agent 唤醒它，
   * 同一个群里每个机器人连续接话有次数上限，不算人在场
   */
  bot: z.boolean().optional(),
  /**
   * passive 里的群闲聊：不是房主发的、没 @ 房主或房间里的 Agent、回复的也不是房间里要显示的消息。
   * Server 记进房间时按 groupChatterOf 判断一次存下来，网页折叠、未读、Agent 的新消息排序都只认它（见 isGroupChatter）
   */
  chatter: z.boolean().optional(),
  /** 绑定或补上授权时从群里补进来的历史消息：在飞书里原本的发送时间 */
  sentAt: z.string().datetime().optional(),
});

type ChatterFlags = {
  via?: { passive?: boolean | undefined; chatter?: boolean | undefined } | undefined;
};

/**
 * 飞书群闲聊：群里没 @ 机器人、也不是冲着房主或 Agent 的发言。网页把连续的几条折成一行、不算未读，
 * Agent 拿到的新消息里排在后面。判断只在 Server 记进房间时做一次（groupChatterOf），各处只认存下的标记
 */
export function isGroupChatter(message: ChatterFlags): boolean {
  return Boolean(message.via?.passive && message.via.chatter);
}

/**
 * 群里一条没 @ 机器人的消息算不算闲聊：房主发的、群里别的机器人（智能体）发的、@ 了房主或 Agent（房间里的，
 * 或群里别的机器人）、回复的是房间里不算闲聊的消息，都不算（房主在乎的、接着要显示的话头）；其余都算
 */
export function groupChatterOf(facts: {
  fromOwner: boolean;
  /** 群里别的机器人发的（via.bot） */
  fromBot?: boolean | undefined;
  mentionsOwner: boolean;
  /** @ 了房间里的 Agent，或群里别的机器人 */
  mentionsAgent: boolean;
  /** 回复的房间里那条消息；没回复，或回复的那条房间里没有时不填 */
  quoted?: ChatterFlags | undefined;
}): boolean {
  if (facts.fromOwner || facts.fromBot || facts.mentionsOwner || facts.mentionsAgent) return false;
  return !facts.quoted || isGroupChatter(facts.quoted);
}

/** @所有人：飞书里正文写成 @_all（卡片里是 @all），也算冲着房主 */
export function mentionsEveryone(names: readonly string[]): boolean {
  return names.some((name) => ["all", "_all", "所有人"].includes(name.toLocaleLowerCase()));
}

/**
 * 算不算「有新消息」：点亮未读、把房间顶到侧栏前面、响提示音、计「↓ N 条新消息」。
 * 系统提示（kind=notice）和群闲聊不算。Server 查库时的同一口径见 database.ts 的 COUNTS_AS_UNREAD
 */
export function countsAsUnread(message: ChatterFlags & { kind?: string | undefined }): boolean {
  return message.kind !== "notice" && !isGroupChatter(message);
}

/** 提问的选项：key 由服务端按顺序分配（A、B、C…），刷新或重连后保持不变 */
export const questionOptionSchema = z.object({
  key: z.string().regex(/^[A-Z]$/),
  label: z.string().min(1).max(LIMITS.maxQuestionOptionLength),
});
export const questionSpecSchema = z.object({
  options: z.array(questionOptionSchema).min(2).max(LIMITS.maxQuestionOptions),
  /** true=多选（复选框 + 提交）；false=单选（点一下即提交） */
  multiple: z.boolean(),
});
/** Agent 执行中申请权限时发出的批准请求：提问消息带上它，人点「允许 / 拒绝」后服务端把结果交回正在跑的这一轮 */
export const approvalRefSchema = z.object({
  requestId: z.string().uuid(),
  /** 申请的工具或动作，例如 Bash、commandExecution */
  tool: z.string().max(64),
  /**
   * 不是「允许 / 拒绝」，是 Agent 执行中要人回答的问题（Bee 的扩展弹的选择框、输入框，MCP 登录）：
   * choice 从选项里点一项，text 回复这条消息写答案。答案同样直接交回正在跑的这一轮
   */
  ask: z.enum(["choice", "text"]).optional(),
});
/** 点选产生的答案：正文由服务端按已存的题目生成，这里只记下所选，供界面高亮 */
export const questionAnswerSchema = z.object({
  questionMessageId: z.string().uuid(),
  /** 提问的序号：隔了很久才回答时，Agent 端据此按 seq+id 补拉提问原文；旧消息没有这个字段 */
  questionSeq: z.number().int().positive().optional(),
  selected: z.array(z.string().regex(/^[A-Z]$/)).max(LIMITS.maxQuestionOptions),
  other: z.string().max(LIMITS.maxQuestionOtherLength).optional(),
});
/** 提问的 Agent 用 hive_question_withdraw 收回了这条提问：不再等回答，卡片显示「已收回：原因」 */
export const questionWithdrawalSchema = z.object({
  reason: z.string().min(1).max(LIMITS.maxQuestionWithdrawReasonLength),
  at: z.string().datetime(),
});

/**
 * 附件元数据由服务端在上传完成时生成：kind 与 mime 按文件内容嗅探，不信任浏览器给的类型。
 * image 只包括可安全内联显示的 PNG/JPEG/GIF/WebP；SVG、HTML 等一律当普通文件下载。
 */
export const attachmentKindSchema = z.enum(["image", "text", "file"]);
export const attachmentSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(LIMITS.maxAttachmentNameLength),
  mime: z.string().min(1).max(100),
  size: z.number().int().min(0),
  kind: attachmentKindSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});
/** 上传接口的返回：附件尚未随消息发出，只有上传者本人可读，过期后清理 */
export const uploadedAttachmentSchema = attachmentSchema.extend({
  roomId: z.string().min(1).max(64),
  expiresAt: z.string().datetime(),
});

/** 一条消息正文的通用约束；带附件的消息允许正文为空，见 message.send */
export const messageContentSchema = z.string().trim().min(1).max(LIMITS.maxMessageLength);

export const gitProjectSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/);
const gitShaSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const gitHandoffSchema = z
  .object({
    project: gitProjectSchema,
    branch: z.string().regex(/^hive\/[a-zA-Z0-9_-]{1,40}\/[a-f0-9]{32}$/),
    sha: gitShaSchema,
    excluded: z.number().int().nonnegative(),
  })
  .strict()
  .refine((value) => value.branch.startsWith(`hive/${value.project}/`));

export const todoHandoffSchema = z.object({
  todoId: z.string().uuid(),
  notes: z.string().max(LIMITS.maxTodoNoteLength),
});

/**
 * 这条消息引用了哪条（网页右键「引用回复」）：服务端发送时按房间内的原消息补上序号和发送者，
 * 原消息之后撤回也不改；正文里照样带着人看的 Markdown 引用块
 */
export const messageQuoteSchema = z.object({
  messageId: z.string().uuid(),
  seq: z.number().int().positive(),
  senderName: z.string().max(64),
});

export const chatMessageSchema = z.object({
  sessionId: z.string().uuid().optional(),
  id: z.string().uuid(),
  roomId: z.string().min(1).max(64),
  seq: z.number().int().positive(),
  senderId: z.string().uuid(),
  senderName: z.string(),
  senderType: participantTypeSchema,
  // 已撤回的消息正文会被清空，因此不要求 min(1)
  content: z.string().max(LIMITS.maxMessageLength),
  mentions: z.array(z.string()),
  replyToMessageId: z.string().uuid().optional(),
  traceId: z.string().uuid(),
  parentMessageId: z.string().uuid().optional(),
  hopCount: z.number().int().min(0),
  clientMessageId: z.string().min(1).max(100).optional(),
  createdAt: z.string().datetime(),
  deletedAt: z.string().datetime().optional(),
  /**
   * topic：话题分隔（有人开启了新话题，或房主清空了房间）。
   * Agent 遇到它会丢弃之前的 Provider 会话，只把分隔之后的消息当作上下文。
   * delegation：Agent 经 hive_invoke 委派子任务时发出的消息；只是中间动作，不算这一轮的回复。
   * receipt：子任务结束后服务端代被委派方发给委派方的结果回执。
   * question：Agent 经 hive_ask_human 向人提的问题；人回复它即可把答案交回并唤醒提问的 Agent。
   * schedule：定时任务到点后服务端代发起人发出的触发消息；不算人在场，不重置 Agent 连续轮数。
   * progress：Agent 执行中途发给人看的进度（hive_message_send progress=true）；不算这一轮的回复，不唤醒其他 Agent。
   * notice：服务端发的房间提示（例如自动设了主 Agent），以相关成员名义发出；不唤醒任何人，网页显示成一行系统提示。
   * mail：邮箱连接器收到新邮件后，服务端代房主在提醒房间发出的「📬 新邮件」提醒；正文来自外部发件人，
   * 不唤醒任何 Agent、不算人在场、不推到 IM（邮箱自己会推一条带房间名的提醒），但算未读。
   */
  kind: z
    .enum(["topic", "delegation", "receipt", "question", "schedule", "progress", "notice", "mail"])
    .optional(),
  /** kind=question 且带选项时的题目定义；没有它就是自由回答的问题 */
  question: questionSpecSchema.optional(),
  /** 经网页点选提交的答案；手打的回答没有这个字段，正文照样是答案 */
  answer: questionAnswerSchema.optional(),
  /** kind=question 且是 Agent 执行中申请权限：人点选允许 / 拒绝，结果直接交回正在跑的这一轮，不另起一轮 */
  approval: approvalRefSchema.optional(),
  /**
   * kind=question 且提问的 Agent 已经收回（不用再回答了）：点选和回复都会被拒，等着的那次调用已结束。
   * 收回只能是提问者本人，所以不另记是谁
   */
  withdrawn: questionWithdrawalSchema.optional(),
  gitHandoff: gitHandoffSchema.optional(),
  todoHandoff: todoHandoffSchema.optional(),
  /** 经飞书、微信等外部 IM 发来的消息 */
  via: messageViaSchema.optional(),
  /** 随消息发出的附件；撤回后清空 */
  attachments: z.array(attachmentSchema).max(LIMITS.maxAttachmentsPerMessage).optional(),
  /** 房主清理了此消息的旧附件，保留消息本身（包括只发了图片的消息）。 */
  attachmentsCleared: z.literal(true).optional(),
  /** 引用的原消息；撤回后清空 */
  quote: messageQuoteSchema.optional(),
  /**
   * 服务端代发的系统消息（回执、定时、权限申请、话题分隔……）的结构化正文：网页按用户语言渲染。
   * content 仍是中文原文，给 Agent 读、给旧客户端显示。
   */
  text: serverTextSchema.optional(),
  /**
   * kind=mail 的结构化内容（发件人、主题、摘要、是否伪造……）：网页画成邮件卡片。
   * content、text 照旧是完整的提醒原文，给 Agent、旧客户端和 IM 读；撤回后清空
   */
  mail: mailNoticeSchema.optional(),
});

export const participantJoinEventSchema = z.object({
  type: z.literal("participant.join"),
  username: z.string().trim().min(1).max(32),
  participantType: participantTypeSchema,
  roomId: z.string().trim().min(1).max(64).default("general"),
  token: z.string().min(1).max(256),
  /** 仅本机拉起的 Bridge 随加入发送。不得回传到成员、快照或日志。 */
  localLaunchId: z.string().uuid().optional(),
  persona: z.string().trim().max(500).optional(),
  provider: agentProviderSchema.optional(),
  /** Agent 运行的代码版本；格式不对时当作没上报，不影响加入 */
  version: agentCodeVersionSchema.optional().catch(undefined),
  /** Agent 在这个房间实际的工作目录；格式不对时当作没上报，不影响加入 */
  workspace: agentWorkspaceSchema.optional().catch(undefined),
  /**
   * Bridge 认得的可选能力（AGENT_FEATURES）；旧版 Bridge 不带，格式不对时当作没上报。
   * Server 只给声明了的 Bridge 推对应的消息，网页据此说清「这个 Agent 的 Bridge 是旧版」
   */
  features: z.array(z.string().max(40)).max(20).optional().catch(undefined),
  /** 本机授权的项目标识。仓库路径、remote 和推送权限由 Bridge 保管。 */
  gitProject: gitProjectSchema.optional(),
  /** Bridge 重连时核对上次已发出、但没收到确认的额度查询。 */
  pendingQuotaRequestId: z.string().uuid().optional().catch(undefined),
  /**
   * 别的 Hive 替你连着的后台连接（见 remote-rooms.ts）：只认人。认这个标记的 Server（能力清单里有
   * presence.background）不把它算进在线和在线人数、不推 presence.changed，也不当成正在看这个房间。
   * 老 Server 收到会直接丢掉这个字段；格式不对时当作没带
   */
  background: z.boolean().optional().catch(undefined),
});

/**
 * Bridge 在 participant.join 里声明的能力：
 * - settings：认 agent.settings（网页上给 hive join 接进来的 Agent 改模型、思考强度，下一轮生效）
 * - models：认 agent.models.request（按需列出它那台电脑上能用的模型，回 agent.models）
 * - newSession：认 agent.new-session（房主给它换新会话：丢掉在这个房间当前的会话，下一轮带完整上下文从新会话开始）
 */
export const AGENT_FEATURES = {
  settings: "settings",
  models: "models",
  newSession: "new-session",
  roomSessions: "room-sessions",
  concurrentSessions: "concurrent-sessions",
  activeTurn: "active-turn",
  quotaRefresh: "quota-refresh",
  quotaPools: "quota-pools",
  mcpToolStats: "mcp-tool-stats",
} as const;

/** room.snapshot 能力：按成员限制 Hive MCP 工具。 */
export const COMPACT_TOOLS_FEATURE = "compact-hive-tools";

/**
 * 网页上给「用 hive join 接进来的房主自己的 Agent」设的模型和思考强度（Server 按 Agent 名字存）。
 * null 表示没在网页上设过，用它启动命令里的 --model、CLI 自己的配置
 */
export const remoteAgentSettingsSchema = z.object({
  model: z.string().trim().min(1).max(200).nullable(),
  effort: reasoningEffortSchema.nullable(),
});

/** Server → Bridge：这个 Agent 现在该用的设置。每次加入房间时推一份，网页上改了再推一份；下一轮起生效 */
export const agentSettingsEventSchema = remoteAgentSettingsSchema.extend({
  type: z.literal("agent.settings"),
});

/** Server → Bridge：网页要看它那台电脑上能用的模型；refresh 时不用 Bridge 的缓存 */
export const agentModelsRequestEventSchema = z.object({
  type: z.literal("agent.models.request"),
  requestId: z.string().uuid(),
  refresh: z.boolean().optional(),
});

/**
 * Bridge → Server：agent.models.request 的回答。list 的格式同 localAgentModelsResponseSchema
 * （它定义在后面，这里先收下，Server 处理时再按它校验）
 */
export const agentModelsEventSchema = z.object({
  type: z.literal("agent.models"),
  requestId: z.string().uuid(),
  list: z.unknown(),
});

/** Server → Bridge：房主给它换新会话（只发给声明了 newSession 的 Bridge）。Bridge 先回 agent.new-session.ack */
export const agentNewSessionRequestEventSchema = z.object({
  type: z.literal("agent.new-session"),
  requestId: z.string().uuid(),
  /** 指定只换这一个房间会话（"main" 或子会话 UUID）；省略时重置整个房间（兼容旧版） */
  sessionId: roomSessionScopeSchema.optional(),
});

/**
 * Bridge → Server：agent.new-session 的回答。queued：它手上有任务在做，做完再换，这期间旧会话还在用；
 * 不排队（已经换好）时服务端据此忘掉旧会话
 */
export const agentNewSessionAckEventSchema = z.object({
  type: z.literal("agent.new-session.ack"),
  requestId: z.string().uuid(),
  queued: z.boolean(),
  sessionId: roomSessionScopeSchema.optional(),
});
/** Bridge → Server：换新会话已生效，旧会话不再使用（排在任务后面的在换好时发；没排队的也发一次） */
export const agentNewSessionAppliedEventSchema = z.object({
  type: z.literal("agent.new-session.applied"),
  sessionId: roomSessionScopeSchema.optional(),
});

export const roomSwitchEventSchema = z.object({
  type: z.literal("room.switch"),
  roomId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/),
});

export const messageSendEventSchema = z.object({
  sessionId: z.string().uuid().optional(),
  type: z.literal("message.send"),
  clientMessageId: z.string().min(1).max(100),
  // 只发附件时正文可以为空；正文与附件都为空由服务端拒绝
  content: z.string().trim().max(LIMITS.maxMessageLength).default(""),
  /** 先经 HTTP 上传得到的附件 ID；WebSocket 只传 ID，不传文件内容 */
  attachmentIds: z.array(z.string().uuid()).max(LIMITS.maxAttachmentsPerMessage).optional(),
  replyToMessageId: z.string().uuid().optional(),
  parentMessageId: z.string().uuid().optional(),
  /** Bridge 代发最终答复时，原消息已撤回或调用在停止就不再写入。 */
  requireActiveParent: z.boolean().optional(),
  /** 自动回复对应的派发轮次，避免旧进程的回复间接结束新一轮。 */
  parentAttempt: z.number().int().positive().optional(),
  /** 引用回复：同房间、未撤回的消息才记下，否则当作没引用，消息照常发出 */
  quotedMessageId: z.string().uuid().optional(),
  /** 发送并引导：@ 到的 Agent 正在执行任务时，把这条用来引导当前任务而不是排队（只对人发的消息有效） */
  steer: z.boolean().optional(),
});

export const heartbeatEventSchema = z.object({ type: z.literal("presence.heartbeat") });
const turnItemSchema = z.object({
  messageId: z.string().uuid(),
  attempt: z.number().int().positive(),
});
export const typingEventSchema = z.object({
  type: z.literal("agent.typing"),
  active: z.boolean(),
  /** 当前实际执行的批次（兼容单会话模式）。等待自动重试时仍显示忙，但 turn 为空。 */
  turn: z.array(turnItemSchema).max(500).optional(),
  /**
   * 按房间会话（"main" 或子会话 UUID）上报当前实际执行的批次。
   * 声明了 concurrent-sessions 的 Bridge 上报此字段；旧版 Server 忽略它。
   */
  turnsBySession: z
    .record(z.string(), z.array(turnItemSchema).max(500))
    .refine(
      (value) =>
        Object.keys(value).length <= 64 &&
        Object.keys(value).every((key) => roomSessionScopeSchema.safeParse(key).success),
    )
    .optional(),
});
export const messageAckEventSchema = z.object({
  type: z.literal("message.ack"),
  seq: z.number().int().nonnegative(),
});
export const messageDeleteEventSchema = z.object({
  type: z.literal("message.delete"),
  messageId: z.string().uuid(),
  /**
   * 撤回时一起停掉这条消息派出、还没结束的任务（排队中的取消，执行中的按「停止」处理）。
   * 不传等于只撤回：已经在做的照常做完，只是不再回复。
   */
  stop: z.boolean().optional(),
});
/**
 * 人点选回答 Agent 的提问：服务端按已存的题目校验所选，生成完整正文后作为对提问的回复发出，
 * 与手打回答走同一条续接路径。clientMessageId 让双击、重试只生效一次。
 */
export const questionAnswerEventSchema = z.object({
  type: z.literal("question.answer"),
  clientMessageId: z.string().min(1).max(100),
  questionMessageId: z.string().uuid(),
  selected: z.array(z.string().regex(/^[A-Z]$/)).max(LIMITS.maxQuestionOptions),
  other: z.string().trim().max(LIMITS.maxQuestionOtherLength).optional(),
});

/** 人开启新话题：服务端插入一条 kind=topic 的分隔消息 */
export const topicStartEventSchema = z.object({
  type: z.literal("topic.start"),
  sessionId: z.string().uuid().optional(),
});

/**
 * 一次 @ 唤醒对应一条 invocation：服务端在派发 agent.mentioned 时创建，
 * Agent 回报开工/进度/结束，人可以重试、停止或为被预算拦下的调用"续命"。
 * timed_out 表示"结果未知"，不等于失败；迟到的结果仍可以把它推进到终态。
 */
export const invocationStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "blocked",
  "timed_out",
  "cancelling",
  "cancelled",
  /**
   * Agent 经 hive_ask_human 提了问题、在等人回答：不计入卡住超时，轮次结束后也保持此状态；
   * 人回复问题消息后转为 completed，并以回答消息重新唤醒该 Agent。
   */
  "waiting_human",
]);
/**
 * hop_limit：旧版的转交深度上限，已取消（rd #6608），只为读得懂历史记录保留；
 * ping_pong：同一对 Agent 不经人互相 @ 来回太多轮，见 LIMITS.maxAgentPingPongMessages。
 * guest_approval：访客（或访客带入的 Agent）@ 了房主的 Agent。房主的 Agent 可能拥有本机完全权限，
 * 不能让远程访客直接驱动，需房主点「批准」（即重试）后才派发；邀请时勾选「允许调度 Agent」可免批准。
 */
export const invocationBlockReasonSchema = z.enum([
  "hop_limit",
  "consecutive_limit",
  "pair_limit",
  "ping_pong",
  "guest_approval",
]);

/** Structured runtime telemetry: deliberately excludes raw errors, tool arguments and model text. */
export const runtimeEventSchema = z
  .object({
    kind: z.enum(["capabilities", "activity", "provider_error", "recovered"]),
    observability: z.enum(["partial", "full", "heartbeat"]).optional(),
    /** capabilities 事件：这个 Runtime 是否会上报每轮用量，用来区分「没采集」和「不支持」 */
    usage: z.boolean().optional(),
    phase: z.enum(["starting", "working", "thinking", "tool_running", "tool_completed"]).optional(),
    tool: z.enum(["read", "write", "search", "command", "collaboration", "other"]).optional(),
    code: z.number().int().min(100).max(599).optional(),
    retryAttempt: z.number().int().min(1).max(1000).optional(),
    retryInMs: z.number().int().min(0).max(86_400_000).optional(),
  })
  .strict();
/**
 * 执行过程的一步（像 CLI 那样实时显示：中途说的话、思考、跑的命令、改的文件）。
 * 只在执行中实时推给房主的页面，服务端只放内存、调用结束即丢弃，不落库、不发 IM、不给访客和 Agent。
 * 同一个 id 再次上报表示更新这一步（例如命令从执行中变为完成）。Bridge 上报前已脱敏、截断。
 */
export const traceStepSchema = z
  .object({
    id: z.string().min(1).max(120),
    kind: z.enum(["text", "thinking", "tool"]),
    tool: z.enum(["read", "write", "search", "command", "collaboration", "other"]).optional(),
    /** 原工具名，例如 Bash、Edit、commandExecution */
    name: z.string().max(64).optional(),
    /** 一行摘要：命令、文件路径、搜索词 */
    summary: z.string().max(LIMITS.maxTraceSummaryLength).optional(),
    /** 中途说的话 */
    text: z.string().max(LIMITS.maxTraceTextLength).optional(),
    status: z.enum(["running", "ok", "error"]).optional(),
    startedAt: z.string().datetime(),
    endedAt: z.string().datetime().optional(),
  })
  .strict();
export const runtimeTimelineEntrySchema = runtimeEventSchema.extend({ at: z.string().datetime() });
export const runtimeObservationSchema = z.object({
  observability: z.enum(["partial", "full", "heartbeat"]),
  /** Runtime 声明会上报用量；未声明时为 undefined（旧版 Bridge 或不支持的 Runtime） */
  usage: z.boolean().optional(),
  lastHeartbeatAt: z.string().datetime(),
  lastRuntimeEventAt: z.string().datetime().optional(),
  lastProgressAt: z.string().datetime().optional(),
  tool: z.enum(["read", "write", "search", "command", "collaboration", "other"]).optional(),
  phase: z.enum(["starting", "working", "thinking", "tool_running", "tool_completed"]).optional(),
  lastError: z
    .object({
      at: z.string().datetime(),
      code: z.number().int().min(100).max(599).optional(),
      retryAttempt: z.number().int().min(1).max(1000).optional(),
      nextRetryAt: z.string().datetime().optional(),
      recoveredAt: z.string().datetime().optional(),
    })
    .optional(),
  history: z.array(runtimeTimelineEntrySchema).max(12),
});
export type RuntimeEvent = z.infer<typeof runtimeEventSchema>;
const tokenCount = z.number().int().min(0).max(1_000_000_000_000);
/**
 * 一次调用（Agent 的一轮）实际消耗的 token，取自 Runtime 返回的真实用量，不做估算。
 * 四个输入桶互斥：inputTokens 是未命中缓存的普通输入，cacheWriteTokens 是写入缓存，
 * cacheReadTokens 是命中缓存读取；命中率 = cacheRead / (input + cacheWrite + cacheRead)。
 */
export const usageBucketsSchema = z.object({
  inputTokens: tokenCount,
  cacheWriteTokens: tokenCount,
  cacheReadTokens: tokenCount,
  outputTokens: tokenCount,
});
export const agentUsageSchema = usageBucketsSchema.extend({
  model: z.string().max(120).optional(),
  /** 这一轮的思考强度：Hive 传给运行时的，或运行时报出的会话当前值（ACP）；都不知道（沿用 CLI 配置）时不填 */
  effort: z.string().max(32).optional(),
  /** 这一轮里 Claude Code 自动压缩了上下文（一轮里可能不止一次） */
  compactions: z.array(contextCompactionSchema).max(20).optional(),
  /** 这一轮传给 Claude Code 的自动压缩阈值；模型上下文比它小时实际按模型上限压缩 */
  compactWindow: z.number().int().min(0).max(100_000_000).optional(),
  /** 这一轮最后一次请求的上下文大小（会话现在有多大；压缩过的话是压缩后的） */
  lastContextTokens: tokenCount.optional(),
  /** 缓存有效期（毫秒）：这一轮观测到的写入类型，没写入时沿用上一轮的；不知道就不填 */
  cacheTtlMs: z.number().int().min(0).max(86_400_000).optional(),
  /** 本轮向模型发出的请求数（工具往返越多越大） */
  requests: z.number().int().min(0).max(100_000),
  /** 本轮第一次请求：决定这一轮是续上缓存还是整段重写 */
  firstRequest: usageBucketsSchema.omit({ outputTokens: true }).optional(),
  /** 单次请求的最大上下文（三个输入桶之和），近似当前会话大小 */
  peakContextTokens: tokenCount,
  /** 单次请求的最大缓存写入；超过阈值时面板提示整段重写 */
  peakCacheWriteTokens: tokenCount,
  contextWindow: tokenCount.optional(),
  /** Runtime 自己按官方价目估的费用（Claude Code 的 total_cost_usd），仅供参考 */
  reportedCostUsd: z.number().min(0).max(1_000_000).optional(),
  /** 其中按 1 小时有效期写入的缓存（其余按 5 分钟）；Runtime 不区分时不填 */
  cacheWrite1hTokens: tokenCount.optional(),
  /** 本轮第一次、最后一次模型请求的时间（Bridge 本机观测） */
  firstRequestAt: z.string().datetime().optional(),
  lastRequestAt: z.string().datetime().optional(),
  /**
   * Bridge 本机计时，都从 Bridge 开始处理这一轮算起（含选任务目录、拼提示、拉起运行时）：
   * firstOutputMs 到运行时交出第一段输出（思考、文字或工具调用），turnMs 到这一轮结束。
   * 没有任何输出就结束的回合不填 firstOutputMs。
   */
  firstOutputMs: z.number().int().min(0).max(604_800_000).optional(),
  turnMs: z.number().int().min(0).max(604_800_000).optional(),
  /** Bridge 补充：这一轮开始时是新会话还是续接旧会话 */
  session: z.enum(["new", "resumed"]).optional(),
  /**
   * 续接会话时距上一次模型请求的间隔。request=上轮最后一次请求到本轮第一次请求（最接近缓存视角）；
   * turn=上轮结束到本轮开始（拿不到请求时间时的退路，会把排队、准备时间算进来）。
   */
  idleMs: z.number().int().min(0).max(31_536_000_000).optional(),
  idleBasis: z.enum(["request", "turn"]).optional(),
  /** 上一轮写入的缓存按什么有效期写的（观测到 1 小时写入就是 1 小时）；未知时不填 */
  previousCacheTtlMs: z.number().int().min(0).max(86_400_000).optional(),
  /** 这一轮怎么结束的；失败、停止、结果未知时用量照样记账 */
  outcome: z.enum(["completed", "failed", "cancelled", "uncertain"]).optional(),
});
export type UsageBuckets = z.infer<typeof usageBucketsSchema>;
export type AgentUsage = z.infer<typeof agentUsageSchema>;

/**
 * 没观测到上一轮缓存写入类型时假定的缓存有效期（Anthropic 默认 5 分钟），网页可改。
 * 只用于推测原因，不是事实：网关的实际有效期、路由都可能不同。
 */
export const DEFAULT_PROMPT_CACHE_TTL_MS = 5 * 60_000;
/** 单次缓存写入超过这个值就在面板上标出来 */
export const DEFAULT_CACHE_WRITE_ALERT_TOKENS = 200_000;
/** 会话大小超过这个值就建议开新话题（不会自动执行） */
export const DEFAULT_SESSION_SIZE_ALERT_TOKENS = 300_000;
/**
 * 大额缓存写入的「可能原因」——是推测，不是结论：
 * new_session=新会话本来就要整段写入（这一条是事实）；
 * idle_beyond_ttl=距上次请求超过了缓存有效期，可能已过期；
 * unknown=间隔在有效期内却仍整段写入，可能是会话压缩、上游换了路由或网关没命中。
 */
export type CacheWriteReason = "new_session" | "idle_beyond_ttl" | "unknown";
export function cacheTtlFor(
  usage: Pick<AgentUsage, "previousCacheTtlMs">,
  fallbackMs: number,
): {
  ttlMs: number;
  observed: boolean;
} {
  return usage.previousCacheTtlMs
    ? { ttlMs: usage.previousCacheTtlMs, observed: true }
    : { ttlMs: fallbackMs, observed: false };
}
export function cacheWriteReason(
  usage: Pick<AgentUsage, "session" | "idleMs" | "previousCacheTtlMs">,
  fallbackTtlMs = DEFAULT_PROMPT_CACHE_TTL_MS,
): CacheWriteReason {
  if (usage.session === "new") return "new_session";
  const { ttlMs } = cacheTtlFor(usage, fallbackTtlMs);
  if (usage.idleMs !== undefined && usage.idleMs >= ttlMs) return "idle_beyond_ttl";
  return "unknown";
}
export function usageInputTokens(usage: UsageBuckets): number {
  return usage.inputTokens + usage.cacheWriteTokens + usage.cacheReadTokens;
}
/** token 加权的缓存命中率；没有输入时为 undefined */
export function cacheHitRate(usage: UsageBuckets): number | undefined {
  const input = usageInputTokens(usage);
  return input > 0 ? usage.cacheReadTokens / input : undefined;
}

export const usageTotalsSchema = usageBucketsSchema.extend({
  /** 记录到的 Agent 回合数 */
  turns: z.number().int().min(0),
  requests: z.number().int().min(0),
  reportedCostUsd: z.number().min(0),
  /** 单次缓存写入超过阈值的回合数 */
  largeCacheWrites: z.number().int().min(0),
});
export const usageRecordSchema = z.object({
  invocationId: z.string().uuid(),
  roomId: z.string(),
  messageId: z.string().uuid(),
  agentId: z.string().uuid(),
  agentName: z.string(),
  createdAt: z.string().datetime(),
  usage: agentUsageSchema,
});
export const usageSummarySchema = z.object({
  roomId: z.string(),
  since: z.string().datetime(),
  cacheWriteAlertTokens: z.number().int().min(1),
  totals: usageTotalsSchema,
  agents: z.array(
    usageTotalsSchema.extend({
      agentId: z.string().uuid(),
      agentName: z.string(),
      models: z.array(z.string()),
      /** 最近一轮：开局请求与会话大小 */
      latest: usageRecordSchema.optional(),
    }),
  ),
  /**
   * 按 Agent × 日期（服务端本地时区）× 模型细分；价格按模型配置在网页端，
   * 网页据此算出各维度的估算费用，不需要逐条明细。
   */
  cells: z.array(
    usageTotalsSchema.extend({ agentId: z.string().uuid(), day: z.string(), model: z.string() }),
  ),
  /** 最近的回合明细（新的在前） */
  recent: z.array(usageRecordSchema),
});
export type UsageTotals = z.infer<typeof usageTotalsSchema>;
export type UsageRecord = z.infer<typeof usageRecordSchema>;
export type UsageSummary = z.infer<typeof usageSummarySchema>;

export type RuntimeObservation = z.infer<typeof runtimeObservationSchema>;

export const invocationSchema = z.object({
  sessionId: z.string().uuid().optional(),
  gitHandoff: gitHandoffSchema.optional(),
  gitHead: gitShaSchema.optional(),
  /** 创建调用时是否交给主 Agent 接话。旧调用可能没有记录。 */
  lead: z.boolean().optional(),
  id: z.string().uuid(),
  roomId: z.string().min(1).max(64),
  messageId: z.string().uuid(),
  agentId: z.string().uuid(),
  agentName: z.string(),
  /** 目标 Agent 显示用的头像图标（服务端按设置或模型算出；老服务端或认不出时没有，网页按 agentProvider 兜底） */
  agentAvatar: agentAvatarSchema.optional().catch(undefined),
  /** 目标 Agent 的运行时（provider），跨房间展示运行图标时兜底；老服务端或认不出时没有 */
  agentProvider: agentProviderSchema.optional().catch(undefined),
  /** 发起方成员 ID；同名成员改名或重建后仍能准确追溯 */
  requesterId: z.string().uuid().optional(),
  requesterName: z.string(),
  requesterType: participantTypeSchema,
  /**
   * 这件活实际替谁做（这个房间里的成员）：人直接派的是那个人；hive_room_post 替房主从别的房间转来的是房主，
   * 发起方虽然记成 Agent，房主在等结果；hive_invoke 委派下去的子任务、Agent 执行中接着 @ 的活沿用上游的。
   * 网页据此判断「等你回答」该提醒谁，不用自己猜。没有人发起的 Agent 对话没有这一项；老服务端也没有，网页退回看发起方
   */
  onBehalfOf: z.object({ id: z.string().uuid(), name: z.string() }).optional(),
  /**
   * 发起这次调用时，发起方 Agent 正在执行的调用（委派或转交的上游）。
   * 人直接发起的调用没有上游；任务概览据此画出真实的委派关系，而不是按名字拼凑。
   */
  parentInvocationId: z.string().uuid().optional(),
  /**
   * 经 hive_invoke 委派的子任务：结束后服务端自动把结果回执给委派方。
   * pending=待回执；delivered=已发出回执消息；consumed=委派方已用 hive_wait 拿到结果；
   * failed=回执无法投递（例如链条已到深度上限）。
   */
  continuation: z.enum(["pending", "delivered", "consumed", "failed"]).optional(),
  /**
   * 这次调用落在 Agent 的哪一道会话：main=房间主对话；别的值是开启这件活的那次委派的调用 ID。
   * Bridge 按它把子任务放进单独的会话；老服务端没有这一项，一律按 main 处理。
   */
  laneKey: z.string().min(1).max(64).optional(),
  status: invocationStatusSchema,
  messageRecalled: z.boolean().optional(),
  blockReason: invocationBlockReasonSchema.optional(),
  detail: z.string().max(500).optional(),
  /** detail 的结构化版本：网页按用户语言渲染；没有时显示 detail 原文 */
  detailText: serverTextSchema.optional(),
  /** 失败原因（上游限流、额度用完、认证失效……）；Bridge 说不清或旧版 Bridge 时没有 */
  failure: failureKindSchema.optional(),
  progress: z.string().max(200).optional(),
  /** progress 的结构化版本（服务端写的进度，例如等你批准） */
  progressText: serverTextSchema.optional(),
  runtime: runtimeObservationSchema.optional(),
  usage: agentUsageSchema.optional(),
  replyMessageId: z.string().uuid().optional(),
  /**
   * 等人回答时 Agent 用 hive_ask_human 发的那条提问：网页「等你回答」的入口据此直接跳过去，
   * 提问没载入也能按 seq 补拉。只在发提问时写入，老服务端或旧数据没有，网页退回按父消息找。
   */
  questionMessageId: z.string().uuid().optional(),
  questionSeq: z.number().int().positive().optional(),
  attempts: z.number().int().min(1),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  receivedAt: z.string().datetime().optional(),
  startedAt: z.string().datetime().optional(),
  finishedAt: z.string().datetime().optional(),
  /**
   * 失败、被拦、结果未知的调用已不再需要人处理：dismissed=人点了「忽略」；
   * superseded=之后同一 Agent 在这个房间正常完成了任务，或开启了新话题，服务端自动收起。
   * 状态本身不变（历史可查），只是不再算作「需要处理」；调用状态再变化时自动清除。
   */
  resolution: z
    .object({
      kind: z.enum(["dismissed", "superseded"]),
      at: z.string().datetime(),
      by: z.string().max(64).optional(),
      note: z.string().max(200).optional(),
      noteText: serverTextSchema.optional(),
    })
    .optional(),
});

export const whiteboardSlotSchema = z.enum(["ready", "in_progress", "blocked", "milestone"]);

export const todoInputSchema = z.object({
  title: z.string().trim().min(1).max(LIMITS.maxTodoTitleLength),
  notes: z.string().trim().max(LIMITS.maxTodoNoteLength).default(""),
  assigneeId: z.string().uuid().nullable().default(null),
  sourceMessageId: z.string().uuid().nullable().default(null),
});
export const todoUpdateSchema = todoInputSchema
  .omit({ sourceMessageId: true })
  .partial()
  .extend({ completed: z.boolean().optional() })
  .refine((input) => Object.keys(input).length > 0);
export const todoSchema = todoInputSchema.extend({
  id: z.string().uuid(),
  roomId: z.string().min(1).max(64),
  creatorId: z.string().uuid(),
  creatorName: z.string(),
  creatorType: z.enum(["human", "agent"]),
  assigneeName: z.string().nullable(),
  sourceMessageSeq: z.number().int().positive().nullable(),
  completed: z.boolean(),
  sortOrder: z.number().int().safe().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable(),
});
export type Todo = z.infer<typeof todoSchema>;
export type TodoInput = z.infer<typeof todoInputSchema>;
export type TodoUpdate = z.infer<typeof todoUpdateSchema>;

export {
  worktreeClaimSchema,
  createWorktreeRequestSchema,
  removeWorktreeRequestSchema,
  managedWorktreeSchema,
  worktreeStatusSchema,
  repairWorktreeRequestSchema,
  worktreeDiscardPreviewSchema,
  discardWorktreeRequestSchema,
  worktreeLeftoversPreviewSchema,
  cleanupWorktreesRequestSchema,
  manualWorktreeSchema,
  manualWorktreeListRequestSchema,
  manualWorktreeContextSchema,
  manualWorktreeListSchema,
  manualWorktreePreviewRequestSchema,
  manualWorktreePreviewSchema,
  manualWorktreePathSchema,
  removeManualWorktreeRequestSchema,
  worktreeDependenciesSchema,
} from "./worktree.js";
export type {
  WorktreeClaim,
  CreateWorktreeRequest,
  ManagedWorktree,
  WorktreeStatus,
  RepairWorktreeRequest,
  WorktreeDiscardPreview,
  WorktreeLeftovers,
  WorktreeLeftoversPreview,
  WorktreeUnmatched,
  CleanupWorktreesRequest,
  ManualWorktree,
  ManualWorktreeListRequest,
  ManualWorktreeContext,
  ManualWorktreeList,
  ManualWorktreePreview,
  WorktreeDependencies,
} from "./worktree.js";

export const whiteboardEntrySchema = z.object({
  id: z.string().uuid(),
  roomId: z.string().min(1).max(64),
  key: z.string().min(1).max(100),
  kind: z.literal("task_directory").optional(),
  slot: whiteboardSlotSchema,
  summary: z.string().min(1).max(500),
  repo: z.string().max(200).optional(),
  branch: z.string().max(200).optional(),
  claim: z
    .object({ repo: z.string().min(1).max(4096), branch: z.string().min(1).max(200) })
    .optional(),
  commit: z.string().max(100).optional(),
  unblocks: z.array(z.string().max(100)).max(20).default([]),
  authorId: z.string().uuid(),
  authorName: z.string(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  archivedAt: z.string().datetime().optional(),
  archiveProtected: z.boolean().optional(),
  /** 最近一次登记时 Agent 正在处理的那条消息：「进展」里点一条跳回聊天里对应的讨论 */
  messageId: z.string().uuid().optional(),
  messageSeq: z.number().int().positive().optional(),
  /** 服务端发现条目对应的分支已合入、自动转成里程碑的时间；Agent 再登记会清掉 */
  mergedAt: z.string().datetime().optional(),
});

export function isTaskDirectoryEntry(entry: {
  key: string;
  kind?: "task_directory" | undefined;
}): boolean {
  return entry.kind === "task_directory" || entry.key.startsWith("worktree:");
}

export const whiteboardArchiveRequestSchema = z.object({
  entries: z
    .array(z.object({ id: z.string().uuid(), updatedAt: z.string().datetime() }))
    .min(1)
    .max(200)
    .refine((entries) => new Set(entries.map((entry) => entry.id)).size === entries.length),
});

export const roomClearRequestSchema = z
  .object({
    username: z.string().trim().min(1),
    /** 打开确认框时看到的房间创建时间。防止旧弹窗清空同 ID 重建的房间，旧客户端可省略。 */
    expectedCreatedAt: z.string().datetime().optional(),
    whiteboard: z.enum(["archive", "keep"]).default("archive"),
    entries: z
      .array(z.object({ id: z.string().uuid(), updatedAt: z.string().datetime() }))
      .refine((entries) => new Set(entries.map((entry) => entry.id)).size === entries.length)
      .optional(),
  })
  .refine((input) => input.whiteboard !== "keep" || input.entries === undefined);

/**
 * 房间的「消息保留」：每天自动删掉超过 days 天的消息（null 是永久保留）。
 * scope=passive 只删飞书群里同步来的（via.passive：群里没 @ 机器人的发言，原消息还在飞书里），
 * all 连网页里的对话、派活消息、Agent 的回复一起删。没手动改过的房间按下面的默认值走。
 */
export const ROOM_RETENTION_DAYS = [180, 90, 30, 7] as const;
export const roomRetentionScopeSchema = z.enum(["passive", "all"]);
export const roomRetentionSchema = z.object({
  days: z.union([z.literal(180), z.literal(90), z.literal(30), z.literal(7)]).nullable(),
  scope: roomRetentionScopeSchema,
});
export type RoomRetentionScope = z.infer<typeof roomRetentionScopeSchema>;
export type RoomRetention = z.infer<typeof roomRetentionSchema>;
/**
 * 没手动改过的房间的默认保留（rd #12675）：只留最近 30 天，网页里的对话、群里同步来的一起删。
 * 已经手动改过的房间不受影响。升级前就有的房间先缓 RETENTION_GRACE_DAYS 天才开始删（见 rooms.retention_from）
 */
export const DEFAULT_ROOM_RETENTION: RoomRetention = { days: 30, scope: "all" };
/** 升级时已经有的房间：按默认值删之前先缓这么多天，房间里先说一声，房主来得及改成永久 */
export const RETENTION_GRACE_DAYS = 7;
/**
 * 不管保留多久，每个房间最近这么多条都留着（不管开没开过新话题）：Agent 下一轮的上下文
 * （hive_room_read 一页 100 条，Bridge 换新会话时的交接摘要也从最近这一段里挑）不会被删空
 */
export const RETENTION_KEEP_RECENT = 100;
/** 手动删除「N 天前的消息」能填的范围 */
export const ROOM_PRUNE_MAX_DAYS = 3650;
/** 手动清理附件「N 小时前」能填的上限（30 天） */
export const ROOM_ATTACHMENT_PRUNE_MAX_HOURS = 720;

/** 打开房间设置时看到的房间创建时间：同 ID 的房间重建过，就不看也不改新房间。旧客户端可省略。 */
export const expectedRoomSchema = z.object({
  expectedCreatedAt: z.string().datetime().optional(),
});

/** PUT /api/local/rooms/:roomId/retention：改保留设置；days、scope 都不给（reset）就回到默认 */
export const updateRoomRetentionRequestSchema = z.union([
  roomRetentionSchema.merge(expectedRoomSchema).strict(),
  expectedRoomSchema.extend({ reset: z.literal(true) }).strict(),
]);

/** 单房间附件上限，按整 MB 设置；null 恢复服务器默认值。 */
export const roomAttachmentQuotaRequestSchema = expectedRoomSchema
  .extend({
    quotaBytes: z
      .number()
      .int()
      .positive()
      .safe()
      .multipleOf(1024 * 1024)
      .nullable(),
  })
  .strict();

export const roomAttachmentRollingRequestSchema = expectedRoomSchema
  .extend({ enabled: z.boolean() })
  .strict();
export const roomAttachmentDismissRequestSchema = expectedRoomSchema
  .extend({ id: z.string().uuid() })
  .strict();

/** 只发给房主页面。提醒按房间去重，从预警升级为存不下时换一个 id。 */
export const roomAttachmentSpaceSchema = z.object({
  roomId: z.string().min(1).max(64),
  attachments: z.number().int().nonnegative(),
  attachmentBytes: z.number().int().nonnegative(),
  attachmentQuotaBytes: z.number().int().nonnegative(),
  attachmentRolling: z.boolean(),
  notice: z.object({ id: z.string().uuid(), level: z.enum(["warning", "full"]) }).optional(),
});
export type RoomAttachmentSpace = z.infer<typeof roomAttachmentSpaceSchema>;

const roomAttachmentDaysScopeSchema = z.object({
  /** 0 表示清理当前时间之前的全部可清理附件（仍保留正文和仍在使用的附件） */
  days: z.number().int().min(0).max(ROOM_PRUNE_MAX_DAYS),
});
const roomAttachmentHoursScopeSchema = z.object({
  hours: z.number().int().min(1).max(ROOM_ATTACHMENT_PRUNE_MAX_HOURS),
});
const roomAttachmentBeforeScopeSchema = z.object({
  before: z.string().datetime(),
});
export const roomAttachmentPruneScopeSchema = z.union([
  roomAttachmentDaysScopeSchema.strict(),
  roomAttachmentHoursScopeSchema.strict(),
  roomAttachmentBeforeScopeSchema.strict(),
]);
export type RoomAttachmentPruneScope = z.infer<typeof roomAttachmentPruneScopeSchema>;

const roomAttachmentPruneMetaSchema = z.object({
  before: z.string().datetime(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
});
const roomAttachmentPreviewCountsSchema = z.object({
  attachments: z.number().int().nonnegative(),
  attachmentBytes: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});

/** 清理按消息发出时间算。预览只计房间额度，磁盘上的同一份文件可能还被别处引用。 */
export const roomAttachmentPreviewRequestSchema = z.union([
  expectedRoomSchema.merge(roomAttachmentDaysScopeSchema).strict(),
  expectedRoomSchema.merge(roomAttachmentHoursScopeSchema).strict(),
  expectedRoomSchema.merge(roomAttachmentBeforeScopeSchema).strict(),
]);
export type RoomAttachmentPreviewRequest = z.infer<typeof roomAttachmentPreviewRequestSchema>;
export const roomAttachmentPruneRequestSchema = z.union([
  expectedRoomSchema
    .merge(roomAttachmentDaysScopeSchema)
    .merge(roomAttachmentPruneMetaSchema)
    .strict(),
  expectedRoomSchema
    .merge(roomAttachmentHoursScopeSchema)
    .merge(roomAttachmentPruneMetaSchema)
    .strict(),
  expectedRoomSchema.merge(roomAttachmentPruneMetaSchema).strict(),
]);
export type RoomAttachmentPruneRequest = z.infer<typeof roomAttachmentPruneRequestSchema>;
export const roomAttachmentPreviewSchema = z.union([
  roomAttachmentDaysScopeSchema
    .merge(roomAttachmentPruneMetaSchema)
    .merge(roomAttachmentPreviewCountsSchema),
  roomAttachmentHoursScopeSchema
    .merge(roomAttachmentPruneMetaSchema)
    .merge(roomAttachmentPreviewCountsSchema),
  roomAttachmentPruneMetaSchema.merge(roomAttachmentPreviewCountsSchema),
]);
export type RoomAttachmentPreview = z.infer<typeof roomAttachmentPreviewSchema>;

/** 手动删除前的预览和删除：删 days 天前的、范围同保留设置 */
export const roomPruneRequestSchema = expectedRoomSchema
  .extend({
    /** 操作的人：要是这个房间里的人类成员（同清空房间），写进房间提示 */
    username: z.string().trim().min(1).max(32),
    days: z.number().int().min(1).max(ROOM_PRUNE_MAX_DAYS),
    scope: roomRetentionScopeSchema,
    /** 删除时带上预览算出来的截止时间：预览之后过了零点也照预览删，不多删 */
    before: z.string().datetime().optional(),
  })
  .strict();

/** 按保留设置或手动删除会删掉多少；skipped 是本来要删、因为还用得着留下的（等回答的提问、没结束的任务、最近一段） */
export const roomPrunePreviewSchema = z.object({
  before: z.string().datetime(),
  messages: z.number().int().nonnegative(),
  attachments: z.number().int().nonnegative(),
  /** 附件占多大（同一个文件别处还用着的不算能腾出来的） */
  attachmentBytes: z.number().int().nonnegative(),
  /** 正文和元数据大约多大（数据库里还有全文索引，实际腾出来的更多一些） */
  textBytes: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});
export type RoomPrunePreview = z.infer<typeof roomPrunePreviewSchema>;
export const roomPruneResultSchema = roomPrunePreviewSchema.extend({
  /** 删完数据库和附件目录一共小了多少 */
  freedBytes: z.number().int().nonnegative(),
});
export type RoomPruneResult = z.infer<typeof roomPruneResultSchema>;

/** 房间设置里的「消息保留」：这个房间占多大、现在按什么保留、上次自动删了多少 */
export const roomStorageSchema = z.object({
  roomId: z.string().min(1).max(64),
  retention: roomRetentionSchema,
  /** 手动改过；没改过时按 defaultRetention 走 */
  custom: z.boolean(),
  defaultRetention: roomRetentionSchema,
  /** 绑了飞书群，或房间里有群里同步来的消息：显示「只删群里同步来的」 */
  groupSync: z.boolean(),
  messages: z.number().int().nonnegative(),
  /** 其中群里同步来的 */
  passiveMessages: z.number().int().nonnegative(),
  /** 正文和元数据大约多大 */
  textBytes: z.number().int().nonnegative(),
  attachments: z.number().int().nonnegative(),
  attachmentBytes: z.number().int().nonnegative(),
  /** 附件上限（满了以后图片存不下） */
  attachmentQuotaBytes: z.number().int().nonnegative(),
  defaultAttachmentQuotaBytes: z.number().int().nonnegative().optional(),
  /** 未开启时不自动清附件。旧服务器不提供此字段。 */
  attachmentRolling: z.boolean().optional(),
  oldestAt: z.string().datetime().optional(),
  /** 最近一次自动删除 */
  lastRun: z
    .object({ at: z.string().datetime(), messages: z.number().int().nonnegative() })
    .optional(),
  /** 升级前就有的房间按默认值走时：从这天起才开始删（之前一条不删）；手动改过或已经到了就没有 */
  startsAt: z.string().datetime().optional(),
  /**
   * 自动删暂停了：unrecognized 是存的设置读不懂（多半是新版本存的），按永久处理；
   * notice 是房间里还没发出过清理提示（没有能代表房主说话的人），发出去之前按默认值一条不删
   */
  hold: z.enum(["unrecognized", "notice"]).optional(),
});
export type RoomStorage = z.infer<typeof roomStorageSchema>;

/** 设置 →「这台电脑」里的数据目录：数据库、附件、日志各多大 */
export const dataUsageSchema = z.object({
  dir: z.string(),
  database: z.object({
    bytes: z.number().int().nonnegative(),
    /** 删掉的数据留下的空闲页：会在后台慢慢还给磁盘 */
    freeBytes: z.number().int().nonnegative(),
    /**
     * 老库还没整理成能把空间还给磁盘的格式（启动时库太大、磁盘不够或上次整理失败就不自动整理）：
     * 房主手动点「整理数据库」。整理期间 Hive 暂停响应
     */
    compact: z
      .object({
        /** 大约要暂停多少秒 */
        seconds: z.number().int().positive(),
        /** 整理时需要多少空余磁盘 */
        requiredBytes: z.number().int().nonnegative(),
        /** 数据库所在磁盘现在空余多少；读不到就没有 */
        availableBytes: z.number().int().nonnegative().optional(),
        /** 上次整理失败的时间和原因；interrupted 是整理到一半 Hive 被关掉了（没有原因） */
        error: z
          .object({
            at: z.string().datetime(),
            message: z.string(),
            interrupted: z.boolean().optional(),
          })
          .optional(),
      })
      .optional(),
  }),
  attachments: z.object({
    bytes: z.number().int().nonnegative(),
    files: z.number().int().nonnegative(),
  }),
  logs: z.object({ bytes: z.number().int().nonnegative() }),
  other: z.object({ bytes: z.number().int().nonnegative() }),
  total: z.number().int().nonnegative(),
  /** 各房间附件、消息条数，大的在前 */
  rooms: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      messages: z.number().int().nonnegative(),
      attachmentBytes: z.number().int().nonnegative(),
    }),
  ),
});
export type DataUsage = z.infer<typeof dataUsageSchema>;

/**
 * 定时任务（hive_schedule_create 创建）。到点后服务端代发起人发一条触发消息 @ 执行的 Agent，
 * 之后的执行状态以 invocationId 对应的调用为准。
 * scheduled 待执行 / paused 已暂停（到点不发、周期不往前走，恢复后接着算）/ firing 正在发出 /
 * fired 已发出 / missed 已错过 / cancelled 已取消 / failed 无法发出
 */
export const scheduleStatusSchema = z.enum([
  "scheduled",
  "paused",
  "firing",
  "fired",
  "missed",
  "cancelled",
  "failed",
]);
export const scheduleSchema = z.object({
  id: z.string().uuid(),
  roomId: z.string().min(1).max(64),
  agentId: z.string().uuid(),
  agentName: z.string(),
  /** 发起人：创建它的那次调用所在委派链源头的人；到点后以其名义发出触发消息 */
  requesterId: z.string().uuid(),
  requesterName: z.string(),
  /** 创建时 Agent 正在处理的消息 */
  originMessageId: z.string().uuid(),
  originSeq: z.number().int().nonnegative(),
  task: z.string().min(1).max(LIMITS.maxScheduleTaskLength),
  runAt: z.string().datetime(),
  /** 显示用的 IANA 时区 */
  timeZone: z.string().min(1).max(64),
  /** 周期任务：每隔多少分钟一次、到什么时候为止；同一个周期的每一次共用 seriesId，occurrence 从 1 开始 */
  everyMinutes: z.number().int().positive().optional(),
  until: z.string().datetime().optional(),
  seriesId: z.string().uuid().optional(),
  occurrence: z.number().int().positive().optional(),
  status: scheduleStatusSchema,
  detail: z.string().max(500).optional(),
  detailText: serverTextSchema.optional(),
  triggerMessageId: z.string().uuid().optional(),
  invocationId: z.string().uuid().optional(),
  firedAt: z.string().datetime().optional(),
  cancelledBy: z.string().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

/** Agent 回报自己对某条 @ 的处理进展；received 只确认送达，不改变 queued 状态 */
/** Agent 执行中遇到运行时的审批请求（命令、改文件、MCP 确认），交给人批 */
export const approvalRequestEventSchema = z.object({
  type: z.literal("approval.request"),
  /** 正在执行的触发消息 */
  messageId: z.string().uuid(),
  requestId: z.string().uuid(),
  tool: z.string().trim().min(1).max(64),
  /** 一行摘要：要跑的命令、要改的文件 */
  summary: z.string().trim().min(1).max(1000),
  /** 补充说明（原因、目录等） */
  detail: z.string().max(4000).optional(),
  /**
   * 不是申请权限，是请人从这几项里选一项（Bee 的扩展调 ctx.ui.select）：2～10 项，太长的显示时截断，
   * 答案按序号交回。服务端在 features 里声明了 ask 才发
   */
  choices: z
    .array(z.string().trim().min(1).max(1000))
    .min(2)
    .max(LIMITS.maxQuestionOptions)
    .optional(),
  /** 不是申请权限，是请人写一段文字（ctx.ui.input、MCP 登录时贴跳转后的地址）；和 choices 只能给一个 */
  text: z.boolean().optional(),
  /** 提问的剩余时间。只能缩短等待，不能延长服务端的审批时限。 */
  timeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
});

/** Agent 不用人再答这条申请或提问了（例如人已经在浏览器里登录完）：服务端关掉它 */
export const approvalCancelEventSchema = z.object({
  type: z.literal("approval.cancel"),
  requestId: z.string().uuid(),
});

/** Agent 在这个房间当前用的 Provider 会话：人可以在终端里 resume 接着同一个会话 */
export const agentSessionEventSchema = z.object({
  type: z.literal("agent.session"),
  // 只收常见的会话 ID 字符，不能以 - 开头：拼进命令时既不能注入 shell，也不能被当成命令行选项
  sessionId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/),
  /** Provider 实际的工作目录：Claude 等按目录存会话，resume 要在同一个目录里 */
  cwd: z.string().min(1).max(4096),
  /** 所属的房间会话（"main" 或子会话 UUID）；省略时视为 "main"（旧版 Bridge 兼容） */
  roomSessionId: roomSessionScopeSchema.optional(),
});

/** Agent 的 Hive 工具（MCP）这一轮连上了没有：Bridge 从运行时的启动信息里得知，状态变了才发 */
export const agentToolsEventSchema = z.object({
  type: z.literal("agent.tools"),
  hive: z.enum(["connected", "unavailable"]),
  detail: z.string().trim().max(500).optional(),
});

export const invocationReportEventSchema = z.object({
  type: z.literal("invocation.report"),
  gitHead: gitShaSchema.optional(),
  messageId: z.string().uuid(),
  /** 派发时的 Invocation.attempts。人点重试后消息 ID 不变，旧轮只能补账。 */
  attempt: z.number().int().positive().optional(),
  status: z.enum(["received", "running", "completed", "failed", "cancelled", "uncertain"]),
  detail: z.string().trim().max(500).optional(),
  /** detail 的结构化版本（Bridge 写的说明，例如上游出错、连续失败），网页按语言渲染 */
  detailText: serverTextSchema.optional(),
  /** 失败原因（见 failure-kind.ts）：自动重试等待中（running）和最终失败时都带上 */
  failure: failureKindSchema.optional(),
  progress: z.string().trim().max(200).optional(),
  runtimeEvent: runtimeEventSchema.optional(),
  /** 本轮真实用量；同一轮合并处理多条消息时只随其中一条上报，避免重复计费 */
  usage: agentUsageSchema.optional(),
  /** 支持 usage-ack 的服务端按回合编号记账，写入成功后仅向上报连接确认。 */
  usageId: z.string().uuid().optional(),
  /** 断线或重启后的用量补报，不改变任务状态。 */
  usageOnly: z.boolean().optional(),
  replyMessageId: z.string().uuid().optional(),
  /** Agent 本轮已读到的公共消息 seq，Hive MCP 据此只附带之后的新消息 */
  contextSeq: z.number().int().nonnegative().optional(),
  /**
   * 收到停止，但这一轮还在处理同轮其它没停的消息、不会马上停下（status 为 running）：
   * 服务端据此把「停止中」改回执行中并写明原因，这一轮结束时这条再落定为已停止
   */
  stopDeferred: z.boolean().optional(),
});
export const invocationRetryEventSchema = z.object({
  type: z.literal("invocation.retry"),
  invocationId: z.string().uuid(),
  /** 「换个模型重试」：这次重试用的模型，只对这一次生效（只有房主能指定） */
  model: z.string().trim().min(1).max(200).optional(),
  /** 「换个模型重试」时一起选的思考强度，只对这一次生效（只有房主能指定） */
  effort: reasoningEffortSchema.optional(),
});
/** 人把不再需要处理的失败、被拦、结果未知的调用标为已处理（可一次多条） */
export const invocationDismissEventSchema = z.object({
  type: z.literal("invocation.dismiss"),
  invocationIds: z.array(z.string().uuid()).min(1).max(500),
});
export const invocationCancelEventSchema = z.object({
  type: z.literal("invocation.cancel"),
  invocationId: z.string().uuid(),
});
/** 人为当前房间的 Agent 互相对话追加 N 轮预算，并恢复被预算拦下的调用 */
export const budgetExtendEventSchema = z.object({
  type: z.literal("budget.extend"),
  turns: z.number().int().min(1).max(50),
});
export const whiteboardRemoveEventSchema = z.object({
  type: z.literal("whiteboard.remove"),
  entryId: z.string().uuid(),
  updatedAt: z.string().datetime().optional(),
});
/** Agent 上报执行过程（只在执行中有意义；服务端转给房主的页面，不落库） */
export const invocationTraceEventSchema = z.object({
  type: z.literal("invocation.trace"),
  messageId: z.string().uuid(),
  steps: z.array(traceStepSchema).min(1).max(LIMITS.maxTraceStepsPerEvent),
});
/** 人把一条排队中的消息插进这个 Agent 正在执行的当前任务 */
export const invocationSteerEventSchema = z.object({
  type: z.literal("invocation.steer"),
  invocationId: z.string().uuid(),
});
/** 人要求停下这个 Agent 正在执行的任务，停下后先做这一条 */
export const invocationPreemptEventSchema = z.object({
  type: z.literal("invocation.preempt"),
  invocationId: z.string().uuid(),
});
/** 人取消一个还没到点的定时任务 */
export const scheduleCancelEventSchema = z.object({
  type: z.literal("schedule.cancel"),
  scheduleId: z.string().uuid(),
});
/** 人暂停一个还没到点的定时任务：到点不发，周期不结束；恢复后周期从恢复时刻按间隔接着算 */
export const schedulePauseEventSchema = z.object({
  type: z.literal("schedule.pause"),
  scheduleId: z.string().uuid(),
});
/** 人恢复一个已暂停的定时任务 */
export const scheduleResumeEventSchema = z.object({
  type: z.literal("schedule.resume"),
  scheduleId: z.string().uuid(),
});

export const clientEventSchema = z.discriminatedUnion("type", [
  pluginCallSchema,
  participantJoinEventSchema,
  roomSwitchEventSchema,
  messageSendEventSchema,
  heartbeatEventSchema,
  typingEventSchema,
  messageAckEventSchema,
  messageDeleteEventSchema,
  topicStartEventSchema,
  questionAnswerEventSchema,
  approvalRequestEventSchema,
  approvalCancelEventSchema,
  agentSessionEventSchema,
  agentToolsEventSchema,
  z.object({ type: z.literal("agent.quota"), quota: agentQuotaSchema }),
  z.object({
    type: z.literal("git.published"),
    requestId: z.string().uuid(),
    handoff: gitHandoffSchema.optional(),
    error: z.string().max(300).optional(),
  }),
  z.object({ type: z.literal("quota.refresh"), agentId: z.string().uuid() }),
  // 未读到额度时只回 requestId，不传账号、原始响应或错误。
  z.object({
    type: z.literal("agent.quota.result"),
    requestId: z.string().uuid(),
    quota: agentQuotaSchema.optional(),
  }),
  agentModelsEventSchema,
  agentNewSessionAckEventSchema,
  agentNewSessionAppliedEventSchema,
  invocationReportEventSchema,
  invocationRetryEventSchema,
  invocationDismissEventSchema,
  invocationCancelEventSchema,
  budgetExtendEventSchema,
  whiteboardRemoveEventSchema,
  scheduleCancelEventSchema,
  schedulePauseEventSchema,
  scheduleResumeEventSchema,
  invocationTraceEventSchema,
  invocationSteerEventSchema,
  invocationPreemptEventSchema,
]);

export const roomSnapshotEventSchema = z.object({
  type: z.literal("room.snapshot"),
  attachmentSpace: roomAttachmentSpaceSchema.optional(),
  /** Agent 重连时的当前主 Agent。null 表示未设置，旧服务端省略。 */
  leadAgent: z.string().max(32).nullable().optional(),
  /** 仅当重连的房主 Agent 给出的请求编号与最后采用的额度相符时回传。 */
  acceptedQuotaRequestId: z.string().uuid().optional(),
  self: participantSchema,
  participants: z.array(participantSchema),
  messages: z.array(chatMessageSchema),
  latestSeq: z.number().int().nonnegative(),
  firstSeq: z.number().int().nonnegative().optional(),
  /** 同 messagesResponseSchema.prunedThrough */
  prunedThrough: z.number().int().nonnegative().optional(),
  invocations: z.array(invocationSchema).default([]),
  whiteboard: z.array(whiteboardEntrySchema).default([]),
  todos: z.array(todoSchema).optional(),
  schedules: z.array(scheduleSchema).default([]),
  /** 还在等人批的权限申请（对应提问消息的 ID） */
  approvals: z.array(z.string().uuid()).default([]),
  /**
   * 服务端支持的可选能力，例如 trace（接收执行过程）。new-session 和 Bridge 在 participant.join 里声明的
   * 同名能力方向相反：这里是服务端说「认 Bridge 主动发来的 agent.new-session.applied」
   */
  features: z.array(z.string()).default([]),
});
/** 权限申请有了结果（或过时）：网页据此关掉选项 */
export const approvalUpdatedEventSchema = z.object({
  type: z.literal("approval.updated"),
  roomId: z.string(),
  messageId: z.string().uuid(),
  state: z.enum(["allowed", "denied", "expired"]),
});
/** 发给申请权限的 Agent：人批了还是拒了 */
export const approvalDecisionEventSchema = z.object({
  type: z.literal("approval.decision"),
  requestId: z.string().uuid(),
  allow: z.boolean(),
  /** 拒绝或过时的原因，交给 Agent 看 */
  reason: z.string().max(500).optional(),
  /** 提问（approval.request 带 choices）的答案：人选的是第几项，从 0 起 */
  choice: z
    .number()
    .int()
    .min(0)
    .max(LIMITS.maxQuestionOptions - 1)
    .optional(),
  /** 提问（approval.request 带 text）的答案：人写的文字 */
  text: z.string().max(LIMITS.maxMessageLength).optional(),
});
export const messageCreatedEventSchema = z.object({
  type: z.literal("message.created"),
  message: chatMessageSchema,
});
// 撤回后广播整条墓碑消息（content 已清空、deletedAt 已设置），客户端按 id 覆盖即可
export const messageDeletedEventSchema = z.object({
  type: z.literal("message.deleted"),
  message: chatMessageSchema,
});
/** 已发出的消息元数据变了（目前只有提问被收回）：广播整条新消息，客户端按 id 覆盖即可 */
export const messageUpdatedEventSchema = z.object({
  type: z.literal("message.updated"),
  message: chatMessageSchema,
});
/** 房主清空了房间：消息和调用记录已删除，message 是清空后插入的话题分隔 */
export const roomClearedEventSchema = z.object({
  type: z.literal("room.cleared"),
  message: chatMessageSchema,
  whiteboardArchived: z.boolean().optional(),
});
/**
 * 按保留设置或房主手动删掉了一批旧消息：客户端按 seq 从已载入的消息里去掉；
 * notice 是删掉的地方留的那一行房间提示（seq 就落在删掉的那段里，不是最新），firstSeq 是删完房间里最早一条
 */
export const messagesPrunedEventSchema = z.object({
  type: z.literal("messages.pruned"),
  roomId: z.string().min(1).max(64),
  seqs: z.array(z.number().int().positive()),
  notice: chatMessageSchema.optional(),
  firstSeq: z.number().int().nonnegative(),
});
/** 只清了附件。原消息、序号、正文与其余元数据都在。 */
export const attachmentsPrunedEventSchema = z.object({
  type: z.literal("attachments.pruned"),
  roomId: z.string().min(1).max(64),
  seqs: z.array(z.number().int().positive()),
});
export const agentMentionedEventSchema = z.object({
  type: z.literal("agent.mentioned"),
  message: chatMessageSchema,
  attempt: z.number().int().positive().optional(),
  latestSeq: z.number().int().nonnegative(),
  /** 人在 UI 中显式重试：Agent 应忽略本地"已处理"记录重新执行 */
  retry: z.boolean().optional(),
  /** 人要求把这条插进正在执行的当前任务（不排队） */
  steer: z.boolean().optional(),
  /** 人要求停下当前任务改做这条：排到队首，下一轮只做它 */
  first: z.boolean().optional(),
  /** 这条消息在派发时交给了你以主 Agent 身份接话 */
  lead: z.boolean().optional(),
  /** 人点「换个模型重试」选的模型：只对这一次生效 */
  model: z.string().trim().min(1).max(200).optional(),
  /** 人点「换个模型重试」选的思考强度：只对这一次生效 */
  effort: reasoningEffortSchema.optional(),
  /** 人对一次中途中断（结果未知、上游出错）点了「继续」：接着原会话核对现状再往下做，不从头重做 */
  resume: z.boolean().optional(),
  /** 这条提及落在 Agent 的哪一道会话（见 Invocation.laneKey）；没有时按 main */
  laneKey: z.string().min(1).max(64).optional(),
});
/** 本机 Hive Server 请它拉起的 Agent 自行退出（Windows 上没有可用的结束信号，信号一律是强制结束） */
export const agentShutdownEventSchema = z.object({
  type: z.literal("agent.shutdown"),
});

export const agentCancelEventSchema = z.object({
  type: z.literal("agent.cancel"),
  messageId: z.string().uuid(),
  /**
   * 同一轮一起停的几条消息（含 messageId 本身）：人停的是整轮，Bridge 收到第一条就把它们一起标为停止，
   * 不会因为几条停止请求先后到达而误以为「同轮还有没停的」。旧版 Bridge 忽略它，逐条处理也能停下
   */
  turn: z.array(z.string().uuid()).max(100).optional(),
});
export const invocationUpdatedEventSchema = z.object({
  type: z.literal("invocation.updated"),
  invocation: invocationSchema,
});
export const usageRecordedEventSchema = z.object({
  type: z.literal("invocation.usage-recorded"),
  usageId: z.string().uuid(),
});
/** 这一轮的终态已处理（含已落定或已被重试取代），不必再发。只回给上报连接。 */
export const reportAckEventSchema = z.object({
  type: z.literal("invocation.report-ack"),
  messageId: z.string().uuid(),
  attempt: z.number().int().positive(),
});
export const whiteboardUpdatedEventSchema = z.object({
  type: z.literal("whiteboard.updated"),
  entry: whiteboardEntrySchema,
});
export const todoUpdatedEventSchema = z.object({
  type: z.literal("todo.updated"),
  todo: todoSchema,
});
export const todoRemovedEventSchema = z.object({
  type: z.literal("todo.removed"),
  roomId: z.string(),
  todoId: z.string().uuid(),
});
export const whiteboardRemovedEventSchema = z.object({
  type: z.literal("whiteboard.removed"),
  roomId: z.string(),
  entryId: z.string().uuid(),
  archivedEntry: whiteboardEntrySchema.optional(),
});
export const scheduleUpdatedEventSchema = z.object({
  type: z.literal("schedule.updated"),
  schedule: scheduleSchema,
});
/** 执行过程的增量（只发给房主的页面）；steps 按 id 合并，ended=true 表示这次调用已结束、可以清掉 */
export const invocationTraceUpdatedEventSchema = z.object({
  type: z.literal("invocation.trace"),
  roomId: z.string(),
  invocationId: z.string().uuid(),
  steps: z.array(traceStepSchema),
  ended: z.boolean().optional(),
});
export const presenceChangedEventSchema = z.object({
  type: z.literal("presence.changed"),
  participant: participantSchema,
});
export const serverErrorEventSchema = z.object({
  type: z.literal("error"),
  code: z.string(),
  message: z.string(),
  /** 发言限流时，距离最早一条消息移出统计窗口的毫秒数。 */
  retryAfterMs: z.number().int().positive().optional(),
  /** message 的结构化版本（见 server-text.ts） */
  text: serverTextSchema.optional(),
  /** 发消息（message.send）被拒时带上那条的 clientMessageId：网页据此把那条先显示的消息标成没发出去 */
  clientMessageId: z.string().optional(),
});

export const roomIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

export const githubRepositorySchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i);
const githubRoom = z.object({ id: roomIdSchema, createdAt: z.string().min(1).max(64) }).strict();
const githubGrant = githubRoom.extend({ grantId: z.string().uuid() });
export const GITHUB_ROOM_LIMIT = 500;
const uniqueRooms = (rooms: { id: string }[]) =>
  new Set(rooms.map((room) => room.id)).size === rooms.length;
const githubRooms = z.array(githubRoom).max(GITHUB_ROOM_LIMIT).refine(uniqueRooms);
export const connectGithubSchema = z
  .object({ repository: githubRepositorySchema, rooms: githubRooms })
  .strict()
  .refine((input) => input.rooms.length > 0);
// 编辑只传本次增删。撤销绑定到看到的那次授权，避免误删同房间的新授权。
export const updateGithubConnectionSchema = z
  .object({
    add: githubRooms,
    remove: z.array(githubGrant).max(GITHUB_ROOM_LIMIT).refine(uniqueRooms),
  })
  .strict()
  .refine(({ add, remove }) => uniqueRooms([...add, ...remove]));
export type GithubRoom = z.infer<typeof githubRoom>;
export type GithubGrant = z.infer<typeof githubGrant>;
export type GithubRoomChanges = z.infer<typeof updateGithubConnectionSchema>;
export type GithubConnection = {
  id: string;
  repositoryId: number;
  repository: string;
  rooms: GithubGrant[];
};

/** 主对话沿用原消息和房间已读键，子会话由房间内的 UUID 区分。 */
export const roomSessionSchema = z.object({
  id: z.union([z.literal("main"), z.string().uuid()]),
  title: z.string().max(80),
  archived: z.boolean(),
  firstSeq: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative(),
  unreadSeq: z.number().int().nonnegative(),
  source: messageQuoteSchema.optional(),
});
export type RoomSession = z.infer<typeof roomSessionSchema>;
export function sessionReadKey(roomId: string, sessionId = "main"): string {
  return sessionId === "main" ? roomId : `${roomId}/${sessionId}`;
}

export const roomSummarySchema = z.object({
  sessions: z.array(roomSessionSchema).optional(),
  id: roomIdSchema,
  name: z.string().min(1).max(64),
  createdAt: z.string().datetime(),
  createdBy: z.string().max(32).optional(),
  archivedAt: z.string().datetime().optional(),
  /**
   * 房间工作区：Server 所在电脑上的目录。本机 Agent 在它允许的根目录内时，在这个房间改用这里作工作目录；
   * 不在允许范围、或 Agent 在别的电脑上时，继续用 Agent 自己的目录。
   */
  workspace: z.string().max(4096).optional(),
  /** 工作区所在 git 仓库的当前分支（分离 HEAD 时是短提交号）；不是仓库就没有 */
  branch: z.string().max(200).optional(),
  /** 主 Agent 的名字：人发的、没有 @ 任何人的消息默认交给它接话和调度；不设就和以前一样没人接 */
  leadAgent: z.string().max(32).optional(),
  /**
   * 主 Agent 是怎么定的：auto=服务端自动设的（第一个加入的 Agent；它被删除或移出时自动顺延给下一个在线的），
   * manual=房主手动设的或手动取消的（自动逻辑不再改它）。没有这个字段且没有 leadAgent 时，下一个加入的 Agent 会自动成为主 Agent
   */
  leadMode: z.enum(["auto", "manual"]).optional(),
  /**
   * 老版本 Server 才有：房主在房间设置里允许访客只读查看工作区文件与 git 变更。
   * 现在按每次邀请设（访客会话上的 showFiles），新 Server 不再发这个字段；网页只在对方 Server 没给 showFiles 时看它
   */
  workspaceFilesGuests: z.boolean().optional(),
  onlineCount: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative(),
  /**
   * 最近一条「算未读」的消息 seq：不含 kind=notice 的系统提示（改名、自动设主 Agent、飞书群绑定这类不 @ 人的提示）。
   * 网页的未读蓝点按它和已读位置比；旧 Server 没有这个字段时网页退回用 latestSeq
   */
  unreadSeq: z.number().int().nonnegative().optional(),
  /** 最近一条消息的时间（同样不含 kind=notice 的系统提示）：侧栏不置顶的房间按它倒序排；还没有消息时没有 */
  lastActivityAt: z.string().datetime().optional(),
  /** 房主把这个房间置顶时，它在置顶区里的位置（从 0 开始）；没置顶就没有 */
  pinned: z.number().int().nonnegative().optional(),
  /** 绑定了几个飞书群（侧栏标记）；没有就没有这个字段 */
  imGroups: z.number().int().positive().optional(),
  /**
   * 房主把这个房间所在的侧栏分组（绑了飞书群的房间归成的「飞书」组）整组置顶时，组在置顶区里的位置；
   * 和 pinned 同一套编号（同一份置顶顺序）。组没置顶、房间不在组里就没有
   */
  groupPinned: z.number().int().nonnegative().optional(),
});

/**
 * 彻底删除已归档的房间（本机房主接口）：要输入房间的显示名称确认，操作人记进删除日志。
 * 只删 Hive 里的记录和附件；工作区目录、仓库和任务线里的代码都不动
 */
export const roomDeleteRequestSchema = z.object({
  username: z.string().trim().min(1).max(64),
  confirmName: z.string().trim().min(1).max(64),
  /** 打开确认框时看到的房间创建时间。防止旧弹窗删掉同 ID 重建的房间，旧客户端可省略。 */
  expectedCreatedAt: roomSummarySchema.shape.createdAt.optional(),
});

/** 删除一个房间会删掉多少条：删除前的预览和删除后的删除日志用同一份 */
export const roomDeletionCountsSchema = z.object({
  messages: z.number().int().nonnegative(),
  attachments: z.number().int().nonnegative(),
  invocations: z.number().int().nonnegative(),
  whiteboard: z.number().int().nonnegative(),
  todos: z.number().int().nonnegative(),
  schedules: z.number().int().nonnegative(),
  members: z.number().int().nonnegative(),
  /** 访客链接和兑换出来的访客会话 */
  invites: z.number().int().nonnegative(),
  /** 绑在这个房间的飞书群：删除时解绑 */
  imGroups: z.number().int().nonnegative(),
});

/** 删除前给房主看的：会删掉什么、正在跑的任务、任务目录登记和 IM 默认房间怎么处理 */
export const roomDeletePreviewSchema = z.object({
  counts: roomDeletionCountsSchema,
  /** 正在跑和排队的调用：删除前先停掉 */
  active: z.number().int().nonnegative(),
  /**
   * 这个房间登记的任务目录（目录、分支和代码都不动）：有同一个仓库的其他房间就把登记转过去（movedTo），
   * 没有就只解除登记，目录留在原处自己清理
   */
  worktrees: z.object({
    moved: z.number().int().nonnegative(),
    released: z.number().int().nonnegative(),
    movedTo: z.object({ id: roomIdSchema, name: z.string() }).optional(),
  }),
  /** 默认发到这个房间的 IM 连接：删除后改发到 movedTo */
  imConnections: z.object({
    count: z.number().int().nonnegative(),
    movedTo: z.object({ id: roomIdSchema, name: z.string() }).optional(),
  }),
  /**
   * 用到这个房间的邮箱连接器：unlinked 个只是不再在这里可用；notifyOff 里的新邮件提醒发在这里，改成不提醒；
   * disconnected 里的只在这个房间可用，会断开并删掉保存的授权码。旧 Server 没有这一项
   */
  mailboxes: z
    .object({
      unlinked: z.number().int().nonnegative(),
      notifyOff: z.array(z.string()),
      disconnected: z.array(z.string()),
    })
    .optional(),
});

export const roomDeleteResponseSchema = z.object({
  deleted: roomDeletionCountsSchema.extend({
    /** 删掉的附件文件（别的房间还引用着的同一个文件不删） */
    files: z.number().int().nonnegative(),
    worktreesMoved: z.number().int().nonnegative(),
    worktreesReleased: z.number().int().nonnegative(),
  }),
});

/** 房间被彻底删除了：网页从列表里拿掉，正在看它的切到 fallbackRoomId；Agent 离开这个房间 */
export const roomDeletedEventSchema = z.object({
  type: z.literal("room.deleted"),
  roomId: roomIdSchema,
  fallbackRoomId: roomIdSchema,
});

/**
 * 访客在某个房间的访问结束了（到期、被房主移出），但这个人还能进别的房间：网页把这个房间从侧栏拿掉，
 * 正在看它的切到 fallbackRoomId。一个房间都进不了时照旧发 SESSION_EXPIRED / SESSION_REVOKED 错误
 */
export const roomAccessEndedEventSchema = z.object({
  type: z.literal("room.access-ended"),
  roomId: roomIdSchema,
  reason: z.enum(["expired", "revoked"]),
  fallbackRoomId: roomIdSchema,
});

/**
 * 侧栏里能整组置顶的分组，在置顶顺序里的写法：现在只有绑了飞书群的房间归成的「飞书」组。
 * 房间 ID 里没有冒号，不会和房间撞上
 */
export const roomGroupPinIdSchema = z.enum(["group:feishu"]);

/**
 * 房主的置顶：按置顶区里的顺序存一份，换设备也一样。roomIds 里是房间 ID，整组置顶的分组写成
 * roomGroupPinIdSchema 里的值，和房间排在同一份顺序里
 */
export const roomPinsRequestSchema = z.object({
  roomIds: z.array(z.union([roomGroupPinIdSchema, roomIdSchema])).max(100),
});

export const roomsChangedEventSchema = z.object({
  type: z.literal("rooms.changed"),
  room: roomSummarySchema,
  /** 仅永久删除成功时给出。旧的房间摘要可能比创建响应晚到，缺项本身不代表删除。 */
  deletedSessionId: z.string().uuid().optional(),
});

/** mention 事件里正文最多带多少个字（按字数截，不切开 emoji） */
export const MENTION_PREVIEW_MAX = 180;

/**
 * 别的房间里有人 @ 了你：只推给被 @ 的人「能进这个房间、但这条连接开着的不是这个房间」的网页，
 * 好让它弹通知（这个房间里的连接照常收 message.created）。只带弹通知要用的几样：房间、消息、发送人、
 * 正文前 MENTION_PREVIEW_MAX 个字和附件数；访客只收他能进的房间的。老网页不认这个事件，忽略
 */
export const mentionEventSchema = z.object({
  type: z.literal("mention"),
  roomId: z.string(),
  messageId: z.string(),
  seq: z.number().int().nonnegative(),
  senderName: z.string(),
  preview: z.string(),
  attachmentCount: z.number().int().nonnegative().optional(),
});
export type MentionEvent = z.infer<typeof mentionEventSchema>;

export const roomActivityEventSchema = z.object({
  sessions: z.array(roomSessionSchema).optional(),
  type: z.literal("room.activity"),
  roomId: z.string(),
  latestSeq: z.number().int().nonnegative(),
  /** 同 roomSummary.unreadSeq：不含系统提示的最近一条消息 seq */
  unreadSeq: z.number().int().nonnegative().optional(),
  onlineCount: z.number().int().nonnegative(),
  lastActivityAt: z.string().datetime().optional(),
});

/**
 * 一个人的已读状态，存在 Server 上，换设备、换客户端都一样：房主不管从哪台设备进来算同一个人，
 * 访客按房间里的访客成员各算各的。
 * - rooms：每个房间读到的最大消息 seq，只进不退
 * - schedulesSeenAt：上次打开「定时任务」面板的时间，之后才失败、错过的才醒目提示
 * - seenInvocations：看过的任务提醒（完成、失败、结果未知），按「调用:类别:第几次执行」记，
 *   网页据此在每台设备上收起同一条提示和「完成未看」。只留最近的一些，见 Server 的上限
 * - unseenClearedAt：房间右键「标为已看」的时间，只进不退：这个房间在这之前做完的都算看过，
 *   哪台设备上记着的「完成未看」都收起（按条记的只认得这台设备知道的那几条）。老服务端没有这一项
 */
export const readStateSchema = z.object({
  rooms: z.record(z.string(), z.number().int().nonnegative()),
  schedulesSeenAt: z.string().datetime().optional(),
  seenInvocations: z.array(z.string()).optional(),
  unseenClearedAt: z.record(z.string(), z.string().datetime()).optional(),
});

/** 写已读状态：只带变了的部分；比 Server 上旧的值会被忽略 */
export const readStateUpdateSchema = z.object({
  rooms: z
    .record(
      z.union([roomIdSchema, z.string().regex(/^[A-Za-z0-9_-]{1,64}\/[a-f0-9-]{36}$/)]),
      z.number().int().nonnegative(),
    )
    .refine((rooms) => Object.keys(rooms).length <= 1000)
    .optional(),
  schedulesSeenAt: z.string().datetime().optional(),
  seenInvocations: z.array(z.string().min(1).max(200)).max(200).optional(),
  unseenClearedAt: z
    .record(roomIdSchema, z.string().datetime())
    .refine((rooms) => Object.keys(rooms).length <= 1000)
    .optional(),
});

/** 已读状态往前走了：推给同一个人的所有网页，只带变了的部分 */
export const readStateChangedEventSchema = readStateSchema.extend({
  type: z.literal("read-state.changed"),
});

/**
 * 房主邮箱里的已读被整批改了（网页的「全部标为已读」、撤销，Agent 的 hive_mail_mark）：
 * 推给房主的网页，房间里已有的这个邮箱的邮件卡片重新查一次已读。只带邮箱地址；老网页不认这个事件，忽略
 */
export const mailFlagsChangedEventSchema = z.object({
  type: z.literal("mail.flags.changed"),
  mailbox: z.string().max(320),
});
export type MailFlagsChangedEvent = z.infer<typeof mailFlagsChangedEventSchema>;

export type ReadState = z.infer<typeof readStateSchema>;
export type ReadStateUpdate = z.infer<typeof readStateUpdateSchema>;
export type ReadStateChangedEvent = z.infer<typeof readStateChangedEventSchema>;

/**
 * Server 上一次超过阈值的慢操作（锁、git 子进程、重查询、HTTP 请求）。只记操作名和耗时，
 * 不记命令参数、请求体或查询串。
 */
export const slowOperationSchema = z.object({
  id: z.string(),
  /** 结束时间 */
  at: z.string().datetime(),
  /** lock=任务目录写锁；git=git 子进程；operation=重查询；request=HTTP 请求；stall=主线程卡住 */
  kind: z.enum(["lock", "git", "operation", "request", "stall"]),
  /**
   * 操作名：git 只到子命令（git status），请求是「方法 路由模板」；
   * stall 是卡住那段时间里跑得最久的事（ws 事件类型、HTTP 路由、定时任务），认不出时是 unknown
   */
  name: z.string(),
  /** stall：同一段时间里还在做的其它事（同样只有名字） */
  during: z.array(z.string()).optional(),
  /** 执行耗时；锁是拿到锁之后持有的时长 */
  durationMs: z.number(),
  /** 排队等锁的时长（只有锁有） */
  waitMs: z.number().optional(),
  /** 调用来源：外层的 HTTP 路由、MCP 工具或操作名 */
  source: z.string().optional(),
  repo: z.string().optional(),
  roomId: z.string().optional(),
  /** HTTP 状态码 */
  status: z.number().optional(),
  /** 以出错或超时结束 */
  failed: z.boolean().optional(),
  /** 特别慢（合计超过 alertMs 或等锁超过 lockWaitAlertMs）：页面弹一次提示 */
  alert: z.boolean().optional(),
});
export const slowOperationsResponseSchema = z.object({
  operations: z.array(slowOperationSchema),
  /** 普通操作和 HTTP 请求的阈值（毫秒） */
  thresholdMs: z.number(),
  requestThresholdMs: z.number(),
  /** 最多保留多少条 */
  capacity: z.number(),
  /** 提醒阈值：合计耗时、等锁时长（毫秒） */
  alertMs: z.number(),
  lockWaitAlertMs: z.number(),
  /** 主线程卡住超过多久记一条、多久标提醒（毫秒）；老 Server 没有 */
  stallThresholdMs: z.number().optional(),
  stallAlertMs: z.number().optional(),
});
/** 这台电脑上的房主页面连上（含重连）时先给一份最近慢操作的全集，之后逐条推 slow-op.recorded */
export const slowOperationSnapshotEventSchema = slowOperationsResponseSchema.extend({
  type: z.literal("slow-op.snapshot"),
});
/** 新记了一条慢操作：只推给这台电脑上的房主页面 */
export const slowOperationRecordedEventSchema = z.object({
  type: z.literal("slow-op.recorded"),
  operation: slowOperationSchema,
});
/**
 * 故障单有变化：只推给这台电脑上的房主页面。attention=升级给人的故障单 + 待批准的规则提议，
 * 页面据此在设置入口上标数字；详情打开面板时再拉 /api/local/incidents。
 */
export const incidentsChangedEventSchema = z.object({
  type: z.literal("incidents.changed"),
  attention: z.number().int().min(0),
});
export type SlowOperation = z.infer<typeof slowOperationSchema>;
export type SlowOperationsResponse = z.infer<typeof slowOperationsResponseSchema>;
export type SlowOperationRecordedEvent = z.infer<typeof slowOperationRecordedEventSchema>;

export const serverEventSchema = z.discriminatedUnion("type", [
  worktreeCleanupEventSchema,
  roomSnapshotEventSchema,
  messageCreatedEventSchema,
  messageDeletedEventSchema,
  messageUpdatedEventSchema,
  roomClearedEventSchema,
  messagesPrunedEventSchema,
  attachmentsPrunedEventSchema,
  z.object({ type: z.literal("attachments.space"), space: roomAttachmentSpaceSchema }),
  agentMentionedEventSchema,
  agentCancelEventSchema,
  agentShutdownEventSchema,
  agentSettingsEventSchema,
  agentModelsRequestEventSchema,
  agentNewSessionRequestEventSchema,
  // 只发回声明了此能力的原 Bridge。一次 Hive MCP tools/list 回包中的工具数和定义数组的 UTF-8 字节数。
  z
    .object({
      type: z.literal("agent.mcp-tool-stats"),
      count: z.number().int().nonnegative().safe(),
      bytes: z.number().int().min(2).safe(),
    })
    .strict(),
  z.object({
    type: z.literal("git.publish"),
    requestId: z.string().uuid(),
    messageId: z.string().uuid(),
    project: gitProjectSchema,
    taskId: z.string().min(1).max(100),
  }),
  z.object({ type: z.literal("agent.quota.refresh"), requestId: z.string().uuid() }),
  // 只确认服务端实际采用的结果，Bridge 据此更新断线后要补报的读数。
  z.object({ type: z.literal("agent.quota.accepted"), requestId: z.string().uuid() }),
  invocationUpdatedEventSchema,
  usageRecordedEventSchema,
  reportAckEventSchema,
  whiteboardUpdatedEventSchema,
  todoUpdatedEventSchema,
  todoRemovedEventSchema,
  whiteboardRemovedEventSchema,
  scheduleUpdatedEventSchema,
  invocationTraceUpdatedEventSchema,
  approvalUpdatedEventSchema,
  approvalDecisionEventSchema,
  presenceChangedEventSchema,
  roomsChangedEventSchema,
  roomDeletedEventSchema,
  roomAccessEndedEventSchema,
  roomActivityEventSchema,
  mentionEventSchema,
  readStateChangedEventSchema,
  mailFlagsChangedEventSchema,
  slowOperationSnapshotEventSchema,
  slowOperationRecordedEventSchema,
  incidentsChangedEventSchema,
  pluginsChangedEventSchema,
  pluginResultSchema,
  pluginRecordsChangedSchema,
  nearbyPeersEventSchema,
  nearbyOffersEventSchema,
  nearbyStateEventSchema,
  nearbyKnocksEventSchema,
  nearbyOutgoingEventSchema,
  guestRoomsChangedEventSchema,
  remoteMentionEventSchema,
  serverErrorEventSchema,
]);

export const messagesResponseSchema = z.object({
  sessionSource: chatMessageSchema.optional(),
  messages: z.array(chatMessageSchema),
  latestSeq: z.number().int().nonnegative(),
  /** 房间现存最早一条的 seq（没有消息为 0）：网页往上翻时据此判断是否已经到最早。旧服务端不带 */
  firstSeq: z.number().int().nonnegative().optional(),
  /**
   * 按保留设置或手动删旧消息删到了哪条（那行提示的 seq）：跳到不在了的消息时，序号不大于它的
   * 写「已按保留设置删除」，而不是「被撤回或房间被清空」。没删过不带
   */
  prunedThrough: z.number().int().nonnegative().optional(),
});

/**
 * GET /api/search：按关键词、房间、发送人（至少给一样）搜能看到的房间里的公共消息，新的在前。
 * hasMore 表示还有更早的：下一页把最后一条的 seq 作 beforeSeq 再查。
 */
export const searchResponseSchema = z.object({
  messages: z.array(chatMessageSchema),
  hasMore: z.boolean(),
});

/** GET /api/search/members：能按发送人筛的成员，即在能看到的房间里发过消息的人和 Agent，最近说过话的在前 */
export const searchMemberSchema = z.object({
  username: z.string().min(1),
  type: participantTypeSchema,
  provider: agentProviderSchema.optional(),
  avatar: agentAvatarSchema.optional().catch(undefined),
});
export const searchMembersResponseSchema = z.object({
  members: z.array(searchMemberSchema),
});

export const whiteboardResponseSchema = z.object({
  entries: z.array(whiteboardEntrySchema),
});

export const invocationsResponseSchema = z.object({
  invocations: z.array(invocationSchema),
});

export const participantsResponseSchema = z.object({
  participants: z.array(participantSchema),
});

export const roomsResponseSchema = z.object({
  rooms: z.array(roomSummarySchema),
});

/** 房间工作区：绝对路径或 ~ 开头；null 表示清除 */
export const roomWorkspaceSchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  // POSIX 绝对路径、~、Windows 盘符路径（C:\ 或 C:/）与 UNC（\\server\share）
  .regex(
    /^(\/|~([\\/]|$)|[A-Za-z]:[\\/]|\\\\[^\\])/,
    "请填写绝对路径（以 /、~ 或盘符如 C:\\ 开头）",
  );

/** all 跟随新房间，except 只排除点名移出的房间；selected 只进入显式选择的房间。 */
export const agentRoomScopeSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("all"), except: z.array(roomIdSchema) }).strict(),
  z.object({ mode: z.literal("selected"), rooms: z.array(roomIdSchema) }).strict(),
]);
export type AgentRoomScope = z.infer<typeof agentRoomScopeSchema>;
export function agentJoinsRoom(scope: AgentRoomScope | undefined, id: string): boolean {
  return !scope || (scope.mode === "all" ? !scope.except.includes(id) : scope.rooms.includes(id));
}
export function withAgentRoom(
  scope: AgentRoomScope | undefined,
  id: string,
  join: boolean,
): AgentRoomScope {
  const selected = scope?.mode === "selected";
  const ids = new Set(selected ? scope.rooms : scope?.except);
  if (join === selected) ids.add(id);
  else ids.delete(id);
  return selected ? { mode: "selected", rooms: [...ids] } : { mode: "all", except: [...ids] };
}
const roomAgentChangesSchema = z
  .array(
    z.object({
      // 托管 Agent 用配置 ID，其他 Agent 用本房间成员 ID，不能由外部传入名字。
      id: z.string().uuid(),
      join: z.boolean(),
    }),
  )
  .max(500);

export const createRoomRequestSchema = z.object({
  agentChanges: roomAgentChangesSchema.optional(),
  id: roomIdSchema,
  name: z.string().trim().min(1).max(64).optional(),
  createdBy: z.string().trim().min(1).max(32).optional(),
  workspace: roomWorkspaceSchema.optional(),
});

export const updateRoomRequestSchema = z.object({
  /** 编辑时看到的房间创建时间。防止旧草稿覆盖同 ID 重建的房间，旧客户端可省略。 */
  expectedCreatedAt: roomSummarySchema.shape.createdAt.optional(),
  agentChanges: roomAgentChangesSchema.optional(),
  name: z.string().trim().min(1).max(64).optional(),
  archived: z.boolean().optional(),
  workspace: roomWorkspaceSchema.nullable().optional(),
  /** 设为 null 取消主 Agent（之后不再自动设）；房主手动设的都记为 manual */
  leadAgent: z.string().trim().min(1).max(32).nullable().optional(),
  /** 改回「自动」：交给服务端挑（在线的本机 Agent 优先），之后被删除或移出时自动顺延；不能和 leadAgent 一起给 */
  leadMode: z.literal("auto").optional(),
});

export const onboardingStateSchema = z.enum(["pending", "done"]);
export type OnboardingState = z.infer<typeof onboardingStateSchema>;

export const metaResponseSchema = z.object({
  name: z.string(),
  roomId: z.string(),
  httpUrl: z.string().url(),
  wsUrl: z.string().url(),
  mcpUrl: z.string().url(),
  feedback: z
    .object({
      version: z.string(),
      commit: z.string().optional(),
      runMode: z.enum(["source", "npm"]),
      /** 怎么装的（npx / 全局 / 源码 / 桌面端自带）；老 Server 没有这一项。客户端按它给准确的升级命令；
       *  以后加了新值，不认识的老网页照常拿到 meta（只少这一项） */
      install: installKindSchema.optional().catch(undefined),
    })
    .optional(),
  /** 只返回给 Server 所在电脑上的房主；远程访问者凭邀请兑换的会话访问 */
  joinToken: z.string().optional(),
  agentCommand: z.string().optional(),
  /** 沙箱预览模式（HIVE_SANDBOX=1）：不连 IM、不起本机 Agent、不跑定时任务，网页顶部标出 */
  sandbox: z.boolean().optional(),
  /** 匿名使用统计在记录：网页只在这时报产物、代码面板第一次打开等事件 */
  telemetry: z.boolean().optional(),
  /**
   * 首次使用引导还要不要出现（只返回给房主）。按 Hive 记、不按浏览器：房主在任意一台设备点过「开始使用」或「跳过」，
   * 或这个 Hive 已经接过 Agent、配过飞书 / 微信连接（没删的，暂停的也算），就是 done，换设备、换浏览器登录不再弹。见 server 的 onboarding.ts
   */
  onboarding: onboardingStateSchema.optional(),
  /**
   * 更新后右下角「已更新到 x · 看看更新了什么」那张卡片（只返回给房主）：这个 Hive 更新到了这一版，
   * 房主还没在哪台设备上看过（点 × 或展开）。第一次用、降级、看过了都没有。按 Hive 记，见 server 的 whats-new.ts；
   * 老 Server 没有
   */
  whatsNew: z.string().min(1).max(64).optional().catch(undefined),
  /**
   * 房主已经看过（看完或跳过）的界面导览（只返回给房主，见 TourId）。按 Hive 记：在任意一台设备上看过，
   * 换设备、换浏览器登录都不再自动出。见 server 的 tours.ts；老 Server 没有，网页退回只按这台设备记
   */
  toursSeen: z.array(z.string()).max(64).optional().catch(undefined),
  /**
   * 两台 Hive 之间用的（见 remote-rooms.ts）：Hive 的版本号（和 /health 的一样）、能力清单谁来问都给；
   * Hive ID（和附近的 SuperHive 在 mDNS 里报的同一个）只给带着有效凭证（房主、访客）来问的。老 Server 都没有；
   * 格式不对时当作没报，不让整份 meta 校验失败
   */
  version: z.string().min(1).max(64).optional().catch(undefined),
  hiveId: hiveIdSchema.optional().catch(undefined),
  federation: federationSchema.optional().catch(undefined),
});

/**
 * GET /api/whats-new：「已更新到 x」卡片展开后的几条改动，和更新前弹窗里的「本版改动」同一套解析（见 release-notes.ts）。
 * 房主、访客都能看这个 Hive 现在这一版的；房主还能带 ?version= 问桌面端自己的版本。
 * notes 是 null：没拿到（离线、被 GitHub 限流），卡片只写版本号和「看完整说明」
 */
export const whatsNewResponseSchema = z.object({
  version: z.string(),
  notes: z.array(z.string()).nullable(),
  releaseUrl: z.string().url(),
});
export type WhatsNewResponse = z.infer<typeof whatsNewResponseSchema>;
/** PUT /api/whats-new（只限房主）：这一版看过了（点 × 或展开），之后换设备、换浏览器也不再出 */
export const whatsNewSeenRequestSchema = z.object({ version: z.string().min(1).max(64) });
export type WhatsNewSeenRequest = z.infer<typeof whatsNewSeenRequestSchema>;

/** 房主关掉首次使用引导时发的（PUT /api/onboarding，只限房主）：「开始使用」和「跳过」都算做完 */
export const updateOnboardingRequestSchema = z.object({ state: z.literal("done") });
export type UpdateOnboardingRequest = z.infer<typeof updateOnboardingRequestSchema>;
export const onboardingResponseSchema = z.object({ onboarding: onboardingStateSchema });
export type OnboardingResponse = z.infer<typeof onboardingResponseSchema>;

/**
 * 界面导览（把界面上的区域圈亮、挨个带着看）的编号。main-v2：主界面那一段（main 是讲的内容换过之前的第一版）；
 * 以后复杂面板第一次打开时各带的几步各用一个编号。内容大换过就换个编号，看过旧版的人再出一次。
 * 只认小写字母、数字和连字符，最长 32
 */
export const tourIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
export type TourId = z.infer<typeof tourIdSchema>;
/** 房主看完或跳过了一段导览（PUT /api/tours，只限房主）：记在 Hive 上，换设备、换浏览器不再自动出 */
export const tourSeenRequestSchema = z.object({ tour: tourIdSchema });
export type TourSeenRequest = z.infer<typeof tourSeenRequestSchema>;
export const tourSeenResponseSchema = z.object({ toursSeen: z.array(tourIdSchema) });
export type TourSeenResponse = z.infer<typeof tourSeenResponseSchema>;

/**
 * 发给别人的链接可以用的地址（GET /api/share-urls，只给房主）：第一项是默认的（同 /api/meta 的 httpUrl）。
 * public：人配置的对外地址；lan：局域网；tailscale：Tailscale（有 MagicDNS 名时是域名）；
 * tailscale-ip：有域名时另给的 Tailscale IP；current：默认地址不在上面几种里（比如从公网 IP 打开）
 */
export const shareUrlKindSchema = z.enum(["public", "lan", "tailscale", "tailscale-ip", "current"]);
export const shareUrlSchema = z.object({ kind: shareUrlKindSchema, url: z.string().url() });
export const shareUrlsResponseSchema = z.object({ urls: z.array(shareUrlSchema) });

/**
 * 反馈弹窗里的诊断（GET /api/feedback/diagnostics）：Server 所在电脑的环境只给房主；
 * 最近失败的调用只列访问者能看到的房间，不带房间、消息正文，只有报错（和调用详情里看到的一样）。
 */
export const feedbackFailureSchema = z.object({
  at: z.string().datetime(),
  agentName: z.string(),
  provider: z.string().optional(),
  model: z.string().max(120).optional(),
  status: invocationStatusSchema,
  attempts: z.number().int().min(1),
  failure: failureKindSchema.optional(),
  detail: z.string().max(500).optional(),
  detailText: serverTextSchema.optional(),
});
export const feedbackDiagnosticsSchema = z.object({
  host: z
    .object({
      /** process.platform */
      platform: z.string(),
      /** process.arch */
      arch: z.string(),
      /** 系统内核版本（os.release） */
      release: z.string(),
      /** Server 用的 Node 版本 */
      node: z.string(),
    })
    .optional(),
  /** 新的在前，最多 5 次 */
  failures: z.array(feedbackFailureSchema).max(20),
});
export type FeedbackFailure = z.infer<typeof feedbackFailureSchema>;
export type FeedbackDiagnostics = z.infer<typeof feedbackDiagnosticsSchema>;

/* ---------- 限时邀请（房主发给其他人类） ---------- */

/** 邀请时长：分钟数；null 表示永久 */
export const inviteDurationSchema = z.number().int().min(1).max(LIMITS.maxInviteMinutes).nullable();

export const inviteSchema = z.object({
  id: z.string().uuid(),
  roomId: z.string(),
  createdAt: z.string().datetime(),
  /** 统一截止时间：链接兑换和兑换后的访问都不能超过它；null 为永久 */
  expiresAt: z.string().datetime().nullable(),
  /** 允许访客直接 @ 房主的 Agent 干活（否则需房主逐次批准） */
  allowAgents: z.boolean(),
  /** 访客能看到 Agent 的执行过程（命令、文件路径、中途说的话）；关掉时只看精简状态 */
  showTrace: z.boolean().default(true),
  /** 凭它进来的人能只读查看工作区文件与 git 变更；老版本 Server 没有（那时按房间设置） */
  showFiles: z.boolean().optional(),
  /** 有效期内不限次数：已凭它加入的人数 */
  uses: z.number().int().nonnegative(),
  revokedAt: z.string().datetime().optional(),
  /** 邀请令牌，只出现在房主的邀请列表里，用来再次复制链接 */
  token: z.string().optional(),
  /** 最多能用几次；没有就是有效期内不限次数。发给附近的人的定向邀请是 1 */
  maxUses: z.number().int().positive().optional(),
  /** 链接要在这之前兑换，过了就不能再用（已加入的人照常按 expiresAt）；定向邀请是发出后 30 分钟 */
  redeemBefore: z.string().datetime().optional(),
  /** 定向邀请发给了附近的哪台 Hive：邀请列表里标「发给 xx」 */
  sentTo: z.object({ id: z.string(), name: z.string() }).optional(),
  /** 批准附近的人申请加入时一次选了好几个房间：兑换时这几个房间也一起加到他的身份上 */
  alsoRoomIds: z.array(z.string()).optional(),
  /** 批准申请时定下的名字：只能用这个名字兑换（房主批准的是「小王」，进来的就得是小王） */
  forUsername: z.string().optional(),
  /**
   * 凭它进来的人能不能再邀请别人（房主发的邀请才可能打开；访客发的一律不能，只往下传一层）。
   * 老版本 Server 没有这一项，按不能算
   */
  allowInvite: z.boolean().optional(),
  /** 访客发的链接：是谁发的（那位在这个房间的访客会话和名字）；房主发的没有 */
  createdBy: z.object({ sessionId: z.string(), name: z.string() }).optional(),
});

/**
 * 房间的 IM 连接：房主扫码把飞书机器人或个人微信接进来，之后在 IM 里发的消息以房主本人身份进入房间，
 * 由此发起的任务结果和需要房主回答的提问再回到原来的 IM 会话。
 */
export const imConnectionStatusSchema = z.enum(["connecting", "connected", "paused", "error"]);
/**
 * 往 IM 推哪些消息：
 * mine=与我相关（个人微信默认）：我的任务的最终结果、问我的问题、真正提到我的消息、我的任务出了问题或等我批准；
 * im=只推从 IM 发起的任务和提到我的消息（早期行为）；
 * agents=在「与我相关」之外，房间里其余给人看的 Agent 发言每 3 分钟合并成一条；
 * all=全部消息（飞书默认）：默认房间的人类消息和给人看的 Agent 回复每 3 分钟合并，其它房间默认仅与我相关。
 */
export const imDeliveryLevelSchema = z.enum(["mine", "im", "agents", "all"]);
/**
 * 私聊没手动选过档位时按哪档推（mac-book #750）：飞书是 all；个人微信还是 mine——它在你最后一次发消息后
 * 只能推 10 条左右，合并推送很快就把这几条用完，之后问你的问题、权限申请都要等你再发一条消息才推得出去。
 * 连接上没存档位的（新连上的、以前一直没选过的）都按它算，选过的照旧；0.9.5 及以前两个渠道都是 mine。
 * 群的档位另算，见 imGroupLevelSchema。
 */
export function defaultImDeliveryLevel(channel: ImChannel): ImDeliveryLevel {
  return channel === "wechat" ? "mine" : "all";
}
export const imDeliveryStatsSchema = z.object({
  /** 最近一次推送尝试：已发出、发送失败（还会重试）或放弃 */
  lastAt: z.string().datetime().optional(),
  lastStatus: z.enum(["sent", "retrying", "failed"]).optional(),
  lastError: z.string().optional(),
  /** 最近一次推送成功的时间 */
  lastSentAt: z.string().datetime().optional(),
  /** 排队待发的条数 */
  pending: z.number().int().nonnegative(),
  /** 按当前档位没有推送的消息条数（自连接起累计） */
  filtered: z.number().int().nonnegative(),
});
/** IM 机器人说话用的语言（卡片、按钮、提示）；用户和 Agent 写的内容不翻译 */
export const imLocaleSchema = z.enum(["zh-CN", "en"]);
/** IM 连接接收哪些房间的推送：all=房主所在的所有房间（默认），current=只收当前房间 */
export const imScopeSchema = z.enum(["all", "current"]);
export const imConnectionSchema = z.object({
  id: z.string().uuid(),
  roomId: z.string(),
  channel: imChannelSchema,
  /** 消息以这个房间成员的身份发进房间（扫码的房主本人） */
  ownerName: z.string(),
  /** 机器人或账号的显示名，如「SuperHive 助手」 */
  label: z.string(),
  status: imConnectionStatusSchema,
  detail: z.string().optional(),
  /** detail 的结构化版本：网页按语言显示（见 server-text.ts） */
  detailText: serverTextSchema.optional(),
  level: imDeliveryLevelSchema,
  locale: imLocaleSchema.optional(),
  scope: imScopeSchema.optional(),
  crossRoomAll: z.boolean().optional(),
  /**
   * 私聊里没写去处（#房间、@Agent）、也没引用推送的消息自动分到对的房间：最近在聊的房间优先，
   * 否则由 Server 调一次本机小模型判断。默认开；旧 Server 没有这个字段
   */
  autoRoute: z.boolean().optional(),
  /** 默认发到的房间名（roomId 对应的显示名） */
  roomName: z.string().optional(),
  /**
   * 需要房主处理的情况：needs_message=个人微信要你先给机器人发一条消息才能继续推送（推送已暂停，收到后补发）；
   * relogin=登录失效，要重新扫码；push_failing=最近推送失败、还在重试
   */
  attention: z.enum(["needs_message", "relogin", "push_failing"]).optional(),
  /** needs_message 从什么时候开始 */
  heldSince: z.string().datetime().optional(),
  /**
   * 现在扫码会开通、这个连接还没开通的能力（如 groupEvents、cardCallbacks）：扫码时还没有这些功能的旧连接，
   * 网页提示「更新授权」。按能力名列出，网页认不出的名字也照样提示
   */
  missingCapabilities: z.array(z.string()).optional(),
  delivery: imDeliveryStatsSchema,
  createdAt: z.string().datetime(),
  /** 最近一次从 IM 收到房主消息的时间 */
  lastInboundAt: z.string().datetime().optional(),
});
export const imLoginStatusSchema = z.enum([
  "starting",
  "waiting_scan",
  "scanned",
  "need_code",
  "connecting",
  "succeeded",
  "failed",
  "cancelled",
]);
export const imLoginViewSchema = z.object({
  id: z.string().uuid(),
  channel: imChannelSchema,
  roomId: z.string(),
  status: imLoginStatusSchema,
  /** 待扫描的二维码（data URL）与它对应的链接 */
  qrDataUrl: z.string().optional(),
  qrUrl: z.string().optional(),
  expiresAt: z.string().datetime().optional(),
  error: z.string().optional(),
  /** error 的结构化版本 */
  errorText: serverTextSchema.optional(),
  connectionId: z.string().uuid().optional(),
});
export const imChannelsInfoSchema = z.object({
  feishu: z.object({ enabled: z.boolean() }),
  /** 个人微信走非官方的 iLink 通道：默认不显示，需房主确认风险后启用；HIVE_IM_WECHAT=0 可整体关闭 */
  wechat: z.object({ enabled: z.boolean() }),
});
/**
 * 房主在网页上改某个 Agent 在这个房间的身份。identity 为空表示清掉，回到它接入时报的角色描述；
 * ownerName 是房主在这个房间里的名字，记成「谁改的」
 */
export const updateAgentIdentityRequestSchema = z.object({
  identity: z.string().trim().max(LIMITS.maxAgentIdentityLength),
  ownerName: z.string().trim().min(1).max(32),
});

export const startImLoginRequestSchema = z.object({
  channel: imChannelSchema,
  /** 房主在这个房间里的名字：IM 里发的消息以它的身份进入房间 */
  ownerName: z.string().trim().min(1).max(32),
  /** 个人微信必须显式确认风险 */
  acceptRisk: z.boolean().optional(),
  /** 机器人的语言，默认跟随房主当前网页的语言 */
  locale: imLocaleSchema.optional(),
  /**
   * 更新授权：给这个已有连接补开新功能（飞书直接更新它的应用）。扫完连接还是原来那条，
   * 默认房间、推送档位、语言都不变；扫的不是这个机器人时报错、不改动
   */
  upgradeId: z.string().uuid().optional(),
});
/**
 * 一个飞书群对应一个房间：群里的消息进绑定的房间（没 @ 机器人的只记下来，@ 机器人的才派活），群里发起的任务回到群里。
 * status：bound=已绑定；pending=别人拉机器人进群，等房主决定；ignored=房主选了忽略；
 * unbound=房主解绑；removed=机器人被移出群或群已解散（自动解绑，房间保留）
 */
export const imGroupStatusSchema = z.enum(["bound", "pending", "ignored", "unbound", "removed"]);
/**
 * 群里推什么（和房主私聊的档位无关）：tasks=群里发起的任务的进度、回复、提问（默认）；
 * quiet=只推群里发起的任务的最终回复和提问；room=再加上房间里其它 Agent 的回复（合并推送）
 */
export const imGroupLevelSchema = z.enum(["tasks", "quiet", "room"]);
/** 群成员（非房主）怎么用：approve=每人第一次发言要房主批准（默认）；open=本群成员直接可用 */
export const imGroupMemberPolicySchema = z.enum(["approve", "open"]);
export const imGroupSchema = z.object({
  connectionId: z.string().uuid(),
  chatId: z.string(),
  name: z.string(),
  roomId: z.string().optional(),
  status: imGroupStatusSchema,
  level: imGroupLevelSchema,
  memberPolicy: imGroupMemberPolicySchema,
  /** 群改名时房间名跟着改；房主手动改过房间名后自动停止 */
  syncName: z.boolean(),
  /** 同步群里全部消息（默认开）：没 @ 机器人的消息也进房间，只记下来、不派活 */
  syncAll: z.boolean(),
  /**
   * 同步全部消息现在为什么还不生效：needs_upgrade=机器人扫码时没申请「获取群组中所有消息」，要更新授权；
   * awaiting_approval=申请了，飞书还没批（敏感权限要企业管理员审批）。没有这个字段表示可用（或开关关着）
   */
  allMessages: z.enum(["needs_upgrade", "awaiting_approval"]).optional(),
  /**
   * 群里别的机器人（智能体）的消息为什么还收不到：needs_upgrade=扫码时没申请「获取群组中用户和机器人发送的消息」，
   * 要更新授权；awaiting_approval=申请了，飞书还没批。没有这个字段表示收得到（Lark 连接不适用，也没有）
   */
  botMessages: z.enum(["needs_upgrade", "awaiting_approval"]).optional(),
  /** 机器人账号的显示名 */
  connectionLabel: z.string(),
  /** 群里已允许的成员数 */
  approvedMembers: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export const imGroupsResponseSchema = z.object({
  groups: z.array(imGroupSchema),
  /** 有飞书连接（没有时网页不显示「飞书群」这一块） */
  feishu: z.boolean(),
  /** 有连接是扫码时没订阅群事件的旧应用：拉进群不会自动建房，要更新授权 */
  needsRescan: z.boolean(),
  /** 要更新授权的那个连接（有几个时取第一个）：网页「更新授权」按钮打开 IM 弹窗并定位到它 */
  rescanConnectionId: z.string().uuid().optional(),
});
export const updateImGroupRequestSchema = z.object({
  level: imGroupLevelSchema.optional(),
  memberPolicy: imGroupMemberPolicySchema.optional(),
  syncName: z.boolean().optional(),
  syncAll: z.boolean().optional(),
});
export const setImDeliveryLevelRequestSchema = z.object({ level: imDeliveryLevelSchema });
export const setImLocaleRequestSchema = z.object({ locale: imLocaleSchema });
export const setImScopeRequestSchema = z.object({ scope: imScopeSchema });
export const setImCrossRoomAllRequestSchema = z.object({ crossRoomAll: z.boolean() });
export const setImAutoRouteRequestSchema = z.object({ autoRoute: z.boolean() });
export const setImRoomRequestSchema = z.object({ roomId: z.string().min(1).max(64) });
export const submitImLoginCodeRequestSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{4,8}$/),
});

/**
 * 发邀请：房主，或者房主允许再邀请别人的访客（只能发自己在的房间）。访客发的有效期不超过他自己的，
 * 他自己没有的权限也给不出去，allowInvite 一律按关算
 */
export const createInviteRequestSchema = z.object({
  expiresInMinutes: inviteDurationSchema,
  allowAgents: z.boolean().default(false),
  showTrace: z.boolean().default(true),
  /** 允许对方只读查看工作区文件与 git 变更（默认开，和邀请弹窗一致） */
  showFiles: z.boolean().default(true),
  /** 允许对方再邀请别人（默认关）：只有房主发的邀请能打开 */
  allowInvite: z.boolean().default(false),
});
export const renewAccessRequestSchema = z.object({ expiresInMinutes: inviteDurationSchema });
export const redeemInviteRequestSchema = z.object({
  token: z.string().min(16).max(200),
  username: z.string().trim().min(1).max(32),
  /**
   * 已经是这个 Hive 的访客时带上现在的访客令牌：名字一样就把这个房间加到这份身份上，令牌不变。
   * 老版本 Server 不认这个字段，照旧新建一份身份
   */
  currentToken: z.string().min(16).max(200).optional(),
});
export const createGuestAgentRequestSchema = z.object({
  username: z.string().trim().min(1).max(32),
  /** 带进哪个房间：访客能进好几个房间时要给；不给是 /api/access 里的那个房间（老客户端） */
  roomId: roomIdSchema.optional(),
});
/** 房主让一个访客也进另一个房间（成员菜单「也让他进…」），期限和权限跟发邀请时一样选 */
export const addGuestRoomRequestSchema = z.object({
  roomId: roomIdSchema,
  expiresInMinutes: inviteDurationSchema,
  allowAgents: z.boolean().default(false),
  showTrace: z.boolean().default(true),
  showFiles: z.boolean().default(true),
  allowInvite: z.boolean().default(false),
});
/**
 * PATCH /api/guests/:sessionId（房主，成员菜单「改权限…」）：改一位凭邀请进来的人在这个房间的权限，
 * 四项和发邀请时一样，每项可选、至少给一项，没给的不变。0.9.6 起只收 showFiles，之后四项都收
 */
export const updateGuestRequestSchema = z
  .object({
    allowAgents: z.boolean().optional(),
    showTrace: z.boolean().optional(),
    showFiles: z.boolean().optional(),
    allowInvite: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.values(value).some((item) => item !== undefined), {
    message: "at least one permission",
  });

/** 访客在一个房间里的访问：期限和权限按房间各管各的 */
export const guestRoomAccessSchema = z.object({
  roomId: z.string(),
  sessionId: z.string().uuid(),
  expiresAt: z.string().datetime().nullable(),
  allowAgents: z.boolean(),
  showTrace: z.boolean().default(true),
  /** 能只读查看这个房间的工作区文件与 git 变更；老版本 Server 没有（那时看房间的 workspaceFilesGuests） */
  showFiles: z.boolean().optional(),
  /** 能在这个房间发邀请链接（房主允许再邀请别人）；老版本 Server 没有，按不能算 */
  allowInvite: z.boolean().optional(),
});

/**
 * GET /api/guests/:sessionId/rooms（房主）：这位访客在各房间的访问，含已结束的；
 * 成员菜单据此决定给不给「移除这个人」，「也让他进…」里不列已经在的房间
 */
export const guestRoomsResponseSchema = z.object({
  username: z.string(),
  /** 凭邀请进来的人（有访客身份）：只有这种能「也让他进…」；访客带的 Agent、飞书群访客、远端 Agent 不是 */
  person: z.boolean(),
  rooms: z.array(
    guestRoomAccessSchema.extend({ state: z.enum(["active", "expired", "revoked", "paused"]) }),
  ),
});

/** 当前访问者的身份：本机房主、凭邀请进入的访客，或尚无访问权 */
export const accessResponseSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("owner"), joinToken: z.string(), ownerToken: z.string() }),
  z.object({
    role: z.literal("guest"),
    kind: z.enum(["human", "agent"]),
    /** 下面这几项是一个房间的：刚加入的那个，或者（/api/access）第一个加入、现在还能进的那个 */
    sessionId: z.string().uuid(),
    roomId: z.string(),
    username: z.string(),
    expiresAt: z.string().datetime().nullable(),
    allowAgents: z.boolean(),
    showTrace: z.boolean().default(true),
    showFiles: z.boolean().optional(),
    allowInvite: z.boolean().optional(),
    /** 现在能进的所有房间（老版本 Server 没有：只能进上面那一个） */
    rooms: z.array(guestRoomAccessSchema).optional(),
  }),
  z.object({
    role: z.literal("none"),
    reason: z.enum(["no_invite", "expired", "revoked"]),
    /** 设了房主密码：页面上给「房主登录」入口 */
    ownerPassword: z.boolean().optional(),
  }),
]);

/* ---------- 本机 Agent（Hive Server 所在电脑上的房主，或房主登录的其他设备） ---------- */

/**
 * 可以由本机一键启动的 Provider；bee 是内置的（随 Hive 带上，不用另装 CLI），picli 是用户自己装的 pi
 * （npm 包 @earendil-works/pi-coding-agent，命令 pi）。provider 名 "pi" 是 Bee 改名前的旧名，各处都认成 bee，不能给它用
 */
export const localAgentProviderSchema = z.enum([
  "codex",
  "claude",
  "copilot",
  "opencode",
  "omp",
  "openclaw",
  "gemini",
  "agy",
  "grok",
  "qoder",
  "qodercn",
  "kimi",
  "dsh",
  "qwen",
  "codebuddy",
  "mcode",
  "hermes",
  "kiro",
  "picli",
  "bee",
]);
/** 这两种运行时有可以跳过 ACP 审批的写入或终端工具。 */
export function supportsReadOnlyAccess(provider: string): boolean {
  return provider !== "mcode" && provider !== "hermes";
}

export const localAgentAccessSchema = z.enum(["read-only", "workspace", "full"]);
export const localAgentStatusSchema = z.enum([
  "starting",
  "running",
  "restarting",
  "stopped",
  "crashed",
]);

/** 成员菜单的确认只对打开时的房间成员、连接和本机进程有效。 */
export const removeAgentMemberRequestSchema = z
  .object({
    scope: z.enum(["room", "all"]),
    roomId: roomIdSchema,
    memberId: z.string().uuid(),
    revision: z.string().uuid(),
    memberStatus: participantStatusSchema,
    status: localAgentStatusSchema,
    pid: z.number().int().nullable(),
    startedAt: z.string().datetime().nullable(),
  })
  .strict();
export type RemoveAgentMemberRequest = z.infer<typeof removeAgentMemberRequestSchema>;

/** 本机 Agent 的名字：接入和改名共用；字母、数字、_ . -，最长 32 */
export const localAgentNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[\p{L}\p{N}_.-]+$/u);

export const googleAgentProviderSchema = z.enum(["agy", "gemini"]);
export type GoogleAgentProvider = z.infer<typeof googleAgentProviderSchema>;
export function isGoogleAgent(provider: unknown): provider is GoogleAgentProvider {
  return provider === "agy" || provider === "gemini";
}
const hiveToolsSchema = z.enum(["full", "compact"]);
/** cli 沿用终端，official 使用已有登录，default 仅 Claude 可以跟随 Hive 默认。 */
export const runtimeProfileIdSchema = z.union([
  z.literal("cli"),
  z.literal("official"),
  z.string().uuid(),
]);
export const agentProfileIdSchema = z.union([z.literal("default"), runtimeProfileIdSchema]);
export const launchModelsRequestSchema = z.object({
  cwd: z.string().trim().min(1).max(4096).optional(),
  /** 预览这个房间的项目配置。房间未绑定工作区或目录失效时按成员自己的 cwd。 */
  roomId: roomIdSchema.optional(),
  provider: localAgentProviderSchema,
  profileId: agentProfileIdSchema.optional(),
  refresh: z.boolean().optional(),
});

export const createLocalAgentRequestSchema = z.object({
  roomScope: agentRoomScopeSchema.optional(),
  provider: localAgentProviderSchema,
  name: localAgentNameSchema,
  hiveTools: hiveToolsSchema.optional(),
  profileId: agentProfileIdSchema.optional(),
  access: localAgentAccessSchema,
  /** 只改发起接入的房间。重新接入时省略即保留，显式空串恢复默认。 */
  roomIdentity: updateAgentIdentityRequestSchema.extend({ roomId: roomIdSchema }).optional(),
  /** workspace / full 必填：本机绝对路径 */
  cwd: z.string().trim().min(1).max(4096).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  /** 从首次启动起生效，省略时跟随运行时配置。 */
  effort: reasoningEffortSchema.optional(),
  /** 使用默认模型并指定强度时，创建前按预览的房间重新核对配置。仅用于校验。 */
  expectedDefaultModel: z.string().trim().min(1).max(200).nullable().optional(),
  previewRoomId: roomIdSchema.optional(),
  /** 接入时就关掉的本机 MCP（仅 Claude Code / Codex），之后可在 Agent 设置里改 */
  mcpDisabled: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
  rejoinParticipantId: z.string().uuid().optional(),
});

export const localAgentSchema = z.object({
  hiveTools: hiveToolsSchema.optional(),
  /** 配置更新后隔离模型列表的版本标记，只有 ID，无凭据。 */
  profileRevision: z.string().optional(),
  profileId: agentProfileIdSchema.optional(),
  resolvedProfileId: runtimeProfileIdSchema.optional(),
  profilePendingRestart: z.boolean().optional(),
  roomScope: agentRoomScopeSchema.optional(),
  id: z.string().uuid(),
  provider: localAgentProviderSchema,
  name: z.string(),
  access: localAgentAccessSchema,
  cwd: z.string().nullable(),
  model: z.string().nullable(),
  /** 这个 Agent 的思考强度；null 表示不传参数，沿用 CLI 自己的配置 */
  effort: z.string().nullable().default(null),
  /** Claude：自动压缩阈值；null 表示没设过，按默认 20 万；"auto" 表示交给 Claude Code 自己定 */
  compactWindow: claudeCompactWindowSchema.nullable().default(null),
  /** Claude：缓存时长；null 表示不传，由 Claude Code 自动选 */
  cacheTtl: claudeCacheTtlSchema.nullable().default(null),
  /** 设置里选的头像；null 表示「自动」（按模型认厂商，认不出用运行时的图标） */
  avatar: agentAvatarSchema.nullable().default(null).catch(null),
  status: localAgentStatusSchema,
  pid: z.number().int().nullable(),
  startedAt: z.string().datetime().nullable(),
  lastExitCode: z.number().int().nullable(),
  /** 最近一次非正常退出的原因（日志尾部），便于界面直接展示 */
  lastError: z.string().nullable(),
  restarts: z.number().int(),
  createdAt: z.string().datetime(),
  /** 在网页上关掉的本机 MCP 名称；空数组表示全部按 Agent CLI 自己的配置加载 */
  mcpDisabled: z.array(z.string()).default([]),
  /** 人发给它的消息在它忙时自动用来引导当前任务（默认关，排队） */
  autoSteer: z.boolean().default(false),
  /** 进程启动时还不支持设置文件（升级前就在运行）：MCP 勾选、模型要重启这个 Agent 一次才生效 */
  settingsPendingRestart: z.boolean().optional(),
  /** 在任一房间有排队、执行中或停止中的调用（提问后本轮还没结束也算） */
  busy: z.boolean().optional(),
  /** 进程上报的代码版本；还没上线或旧版 Bridge 不上报时没有 */
  version: agentCodeVersionSchema.optional(),
  /** 运行的代码比当前的旧（含旧版 Bridge 不上报版本）：重启后才用上新代码 */
  outdated: z.boolean().optional(),
  /** 从什么时候起判为旧版本（当前代码换了就重新计）：忙了很久一直没能重启时，设置里提示人处理 */
  outdatedSince: z.string().datetime().optional(),
  /** 权限或工作目录改过，在跑的进程还是按旧的启动的：重启后才按新的生效 */
  accessPendingRestart: z.boolean().optional(),
  /** 已安排在空闲后重启（手动点了「重启」，或自动更新在等它忙完） */
  restartWhenIdle: z.boolean().optional(),
  /**
   * 这次启动没用配置里的工作目录，退回了主目录：installDir=指向桌面端安装目录（配置已改成 to），
   * missing=目录不存在（配置没改，目录回来后重启即恢复）
   */
  cwdFallback: z
    .object({ reason: z.enum(["installDir", "missing"]), from: z.string(), to: z.string() })
    .optional(),
});

/** 重启本机 Agent：默认等它手上的任务做完再重启；now 立即重启，正在做的任务会中断 */
export const restartLocalAgentRequestSchema = z
  .object({ when: z.enum(["idle", "now"]).default("idle") })
  .default({});

/**
 * 给本机 Agent 改名：手上没有任务时才改（正忙返回 LOCAL_AGENT_BUSY）。成员身份、主 Agent、定时任务、
 * 待办负责人、白板、任务线等按名字关联的都迁到新名字，Agent 用新名字重连，会话保留
 */
export const renameLocalAgentRequestSchema = z.object({ name: localAgentNameSchema });

/**
 * 给本机 Agent 换新会话：它在 roomId 这个房间里丢掉当前的会话，下一轮带完整上下文从新会话开始，聊天记录不动。
 * 它不在线、或还在用不认这条消息的旧版程序时拒绝（见 error.newSession.*）；它手上有任务时做完再换
 */
export const newSessionLocalAgentRequestSchema = z.object({
  roomId: roomIdSchema,
  /** 指定只换这一个房间会话（"main" 或子会话 UUID）；省略时重置整个房间 */
  sessionId: roomSessionScopeSchema.optional(),
});
/** queued：已安排，手上的任务做完再换 */
export const localAgentNewSessionResponseSchema = z.object({
  agent: localAgentSchema,
  queued: z.boolean(),
});

/** 本机 Agent 落后于当前代码时，在空闲后自动重启一次（默认开） */
export const localAgentAutoUpdateSchema = z.object({ enabled: z.boolean() });

export const updateLocalAgentSettingsRequestSchema = z
  .object({
    /** 保存模型时携带选取该模型时的认证版本。 */
    profileRevision: z.string().min(1).max(128).optional(),
    /** 保存模型或强度前核对的成员原模型。null 表示跟随运行时，旧客户端可省略。 */
    expectedModel: z.string().trim().min(1).max(200).nullable().optional(),
    /** 跟随 Codex 默认时，选择档位时读到的项目或全局模型。null 表示未配置模型。 */
    expectedDefaultModel: z.string().trim().min(1).max(200).nullable().optional(),
    /** 只切模型时，保证沿用的仍是客户端校验过的档位。 */
    expectedEffort: reasoningEffortSchema.nullable().optional(),
    hiveTools: hiveToolsSchema.optional(),
    profileId: agentProfileIdSchema.optional(),
    mcpDisabled: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
    autoSteer: z.boolean().optional(),
    /** 这个 Agent 用的模型；null 或空串表示用运行时自己的默认。下一轮生效，不用重启 */
    model: z.string().trim().max(200).nullable().optional(),
    /** 这个 Agent 的思考强度；null 表示沿用 CLI 自己的配置。下一轮生效，不用重启 */
    effort: reasoningEffortSchema.nullable().optional(),
    /** Claude：自动压缩阈值；null 表示恢复默认（20 万）。下一轮生效，不用重启 */
    compactWindow: claudeCompactWindowSchema.nullable().optional(),
    /** Claude：缓存时长；null 表示不传，由 Claude Code 自动选。下一轮生效 */
    cacheTtl: claudeCacheTtlSchema.nullable().optional(),
    /** 权限档位：要换进程才生效，保存后 Agent 空闲时按新权限重启（正忙就等这一轮结束） */
    access: localAgentAccessSchema.optional(),
    /** 工作目录（本机绝对路径或 ~/…）：workspace / full 必须有；和 access 一样重启后生效 */
    cwd: z.string().trim().min(1).max(4096).optional(),
    /** 头像：内置图标之一；null 表示「自动」。只影响显示，立即生效，不用重启 */
    avatar: agentAvatarSchema.nullable().optional(),
  })
  .refine(
    (value) =>
      value.hiveTools !== undefined ||
      value.profileId !== undefined ||
      value.access !== undefined ||
      value.cwd !== undefined ||
      value.mcpDisabled !== undefined ||
      value.autoSteer !== undefined ||
      value.model !== undefined ||
      value.effort !== undefined ||
      value.compactWindow !== undefined ||
      value.cacheTtl !== undefined ||
      value.avatar !== undefined,
  );

/**
 * 连 MCP 失败的原因分类：auth 需要登录（远程服务回 401/403），unreachable 连不上（地址错、网络不通、
 * 服务没响应或回了别的错误），failed 起不来（本机命令找不到、进程启动后退出或没响应）
 */
export const mcpProblemSchema = z.enum(["auth", "unreachable", "failed"]);
export type McpProblem = z.infer<typeof mcpProblemSchema>;

/** Agent CLI 在本机会加载的一个 MCP（hive 自己不在其中，始终加载） */
export const localMcpServerSchema = z.object({
  name: z.string(),
  /** user：全局；local：只对这个项目；project：项目 .mcp.json；plugin：插件自带 */
  scope: z.enum(["user", "local", "project", "plugin"]),
  transport: z.enum(["stdio", "http", "sse"]),
  enabled: z.boolean(),
  /** false：插件提供或 CLI 自己已关闭，不能在 Hive 里开关 */
  configurable: z.boolean(),
  disabledByCli: z.boolean().optional(),
  measurement: z
    .discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), tools: z.number().int(), tokens: z.number().int() }),
      z.object({ ok: z.literal(false), error: z.string(), problem: mcpProblemSchema.optional() }),
    ])
    .optional(),
});

/**
 * models.dev 模型资料库里对上的一条（Server 拉取并缓存，只作兜底：CLI 实际返回的永远优先）。
 * 价格是每百万 token 的美元官方价，界面上标「参考价」。
 */
export const modelCatalogInfoSchema = z.object({
  /** models.dev 的规范 id，例如 anthropic/claude-opus-5-5 */
  id: z.string(),
  name: z.string(),
  /** 模型出自哪家（规范 id 的前缀）：anthropic、openai、zhipuai、moonshotai、deepseek… */
  vendor: z.string(),
  family: z.string().optional(),
  /** 上下文窗口（token） */
  contextWindow: z.number().positive().optional(),
  /** 单次输出上限（token） */
  outputLimit: z.number().positive().optional(),
  price: z
    .object({
      input: z.number().nonnegative(),
      output: z.number().nonnegative(),
      cacheRead: z.number().nonnegative(),
      cacheWrite: z.number().nonnegative(),
    })
    .optional(),
  /** models.dev 列出的思考强度（只作参考，不拿来拦用户） */
  efforts: z.array(z.string()).optional(),
});
export type ModelCatalogInfo = z.infer<typeof modelCatalogInfoSchema>;

/** GET /api/model-catalog?model=…：按模型名查资料库，对不上的不出现在 models 里 */
export const modelCatalogResponseSchema = z.object({
  /** 资料库上次成功拉取的时间；从没拉到过时没有 */
  updatedAt: z.string().optional(),
  models: z.record(z.string(), modelCatalogInfoSchema),
});
export type ModelCatalogResponse = z.infer<typeof modelCatalogResponseSchema>;

/** 运行时能用的模型（网页上选模型、「换个模型重试」用） */
export const localModelSchema = z.object({
  /** 传给运行时的模型名 */
  id: z.string(),
  label: z.string().optional(),
  /** 一句说明（列表里没有对应具体模型的特殊选项，例如 Claude 的 opusplan） */
  description: z.string().optional(),
  /** 运行时自己的默认模型 */
  isDefault: z.boolean().optional(),
  /** 这个模型支持的思考强度（运行时按模型列出时才有，如 Codex、omp） */
  efforts: z.array(z.string()).optional(),
  /** 这个模型默认用的思考强度 */
  defaultEffort: z.string().optional(),
  /** 上下文窗口（token），运行时报了才有（如 omp） */
  contextWindow: z.number().positive().optional(),
  /** models.dev 资料库里对上的信息（兜底：显示名、上下文窗口、参考档位） */
  catalog: modelCatalogInfoSchema.optional(),
});
export const localAgentModelsResponseSchema = z.object({
  /** runtime：从运行时拉到的；preset：运行时没有列模型的命令，给的常用选项（都可以手填） */
  source: z.enum(["runtime", "preset"]),
  models: z.array(localModelSchema),
  /** 运行时接受的全部思考强度；空数组表示不支持按 Agent 切换 */
  efforts: z.array(z.string()).default([]),
  /** 拉取失败的原因 */
  error: z.string().optional(),
  /** 读取期间模型配置持续变化，旧列表及其档位已失效，不能按普通网络错误回退。 */
  configurationChanged: z.boolean().optional(),
  /** 当前配置没有指定模型，目录读取不完整，不能沿用上一次的默认模型。 */
  defaultModelUnknown: z.boolean().optional(),
  /** 接入时房间工作区不可用，改按成员目录读取，不与其他回退目录共享。 */
  roomWorkspaceUnavailable: z.boolean().optional(),
  /** 全局 Codex 列表读完时的 model 字段。null 表示沿用 CLI 默认，和列表中 isDefault 的模型名不同。 */
  configuredModel: z.string().nullable().optional(),
  /**
   * 为什么只给常用选项（不算失败）：oauth=Claude 用账号登录、没有 API key；cloud=走 Bedrock / Vertex 等云平台；
   * login=Copilot 没登录 GitHub
   */
  presetReason: z.enum(["oauth", "cloud", "login"]).optional(),
  /**
   * 不指定思考强度时 CLI 自己会用哪一档的依据（Server 每次现读 CLI 配置，只带跟强度有关的值）；
   * 网页按选的模型用 resolveCliEffort 算。运行时不支持思考强度时没有
   */
  cliEffort: cliEffortConfigSchema.optional(),
});

/**
 * 用 hive join 接进来的房主自己的 Agent（不归这台 Server 的本机 Agent 管）在网页上的设置：
 * 模型、思考强度由 Server 存、推给它的 Bridge，下一轮起生效；Bridge 重连、重启后加入时再推一次。
 */
export const remoteAgentStateSchema = z.object({
  name: z.string(),
  provider: agentProviderSchema.optional(),
  /** 有没有连在线的房间 */
  online: z.boolean(),
  /**
   * 在线的 Bridge 认不认网页下发的设置；不在线时为 null（等它下次接入才知道）。
   * false：Bridge 是旧版，要先在它所在的电脑上更新
   */
  supported: z.boolean().nullable(),
  /** 在线 Bridge 的 superhive 版本 */
  version: z.string().optional(),
  settings: remoteAgentSettingsSchema,
});

/** 网页改 hive join 接进来的 Agent 的设置：只带要改的；null 或空串表示恢复成它启动命令里的 */
export const updateRemoteAgentSettingsRequestSchema = z
  .object({
    model: z.string().trim().max(200).nullable().optional(),
    effort: reasoningEffortSchema.nullable().optional(),
  })
  .refine((value) => value.model !== undefined || value.effort !== undefined);

export const localAgentMcpResponseSchema = z.object({
  /** 不支持按勾选加载的 provider 为 false */
  supported: z.boolean(),
  servers: z.array(localMcpServerSchema),
  /** 不带任何 MCP 时 Agent 开局的大约 token 数（系统提示与内置工具），仅供参考 */
  baselineTokens: z.number().int().nullable(),
});

/**
 * 能不能在网页上管理 Server 所在电脑：
 * - local：页面就开在这台电脑上，下发进程房主凭证（X-Hive-Owner），全部功能可用；
 * - device：房主凭房主凭据（房主密码、接入令牌、本机扫码、飞书卡片）在其他设备上登录，
 *   凭自己的设备令牌（Authorization）使用，不下发进程凭证。和本机同等：启动 Agent、改设置、
 *   运行时配置都直接可用，不用另外申请；只有要在那台电脑屏幕上弹窗口的（开终端、在访达中显示）只限 local。
 */
export const localSessionResponseSchema = z.union([
  z.object({
    enabled: z.literal(true),
    mode: z.literal("local"),
    ownerToken: z.string(),
    hostLabel: z.string(),
    /** Server 所在电脑（本机 Agent 跑在这里）的平台，即 Node 的 process.platform；旧版 Server 不给 */
    hostPlatform: z.string().optional(),
  }),
  z.object({
    enabled: z.literal(true),
    mode: z.literal("device"),
    deviceId: z.string(),
    hostLabel: z.string(),
    hostPlatform: z.string().optional(),
  }),
  z.object({
    enabled: z.literal(false),
    reason: z.string(),
    reasonText: serverTextSchema.optional(),
    /**
     * 本机 Agent 关着（--no-local-agents）但请求方是房主：不用本机 Agent 的房主操作（消息保留、手动清理、
     * 数据占用、在其他设备登录、房主密码、对外访问地址）照样能用。local 带房主令牌，device 用设备令牌
     */
    owner: z
      .object({
        mode: z.enum(["local", "device"]),
        ownerToken: z.string().optional(),
        deviceId: z.string().optional(),
        hostLabel: z.string(),
      })
      .optional(),
  }),
]);

export const localProviderInfoSchema = z.object({
  provider: localAgentProviderSchema,
  command: z.string(),
  /** 找到了命令、`--version` 也跑得通（Bee：随包带着、Node 够新）；版本太旧时也为 true，但带 tooOld、不能选 */
  installed: z.boolean(),
  version: z.string().nullable(),
  /** 只有内置的 Bee 会带：跑 Agent 的 Node 太旧，用不了（installed 为 false）；没带又用不了就是包里缺了它 */
  nodeGap: z.object({ required: z.string(), current: z.string() }).optional(),
  /** 找到的命令（绝对路径），拉起 Agent 时用的就是它；没找到、或者探测给不出路径时不带 */
  path: z.string().optional(),
  /**
   * 找到了命令，但 `--version` 跑不起来（退出码不是 0、超时、没有执行权限……）：输出的末几行或原因。
   * 带它时 installed 为 false，和「没装」分开显示
   */
  error: z.string().optional(),
  /**
   * 只有 Claude Code 会带：本机 Agent 继承的环境里有这个变量（ANTHROPIC_API_KEY），运行时配置里又没自己填 key，
   * Hive 拉起的 Claude Code（非交互模式）会按它计费，不走订阅
   */
  apiKeyEnv: z.string().optional(),
  /** 装了，但版本低于 Hive 能接的最低版本（AGENT_CLI_MIN_VERSIONS）：installed 照样为 true，先升级才能选 */
  tooOld: z.object({ required: z.string(), current: z.string() }).optional(),
});

export const localProvidersResponseSchema = z.object({
  providers: z.array(localProviderInfoSchema),
});
export const localDirectoryListingSchema = z.object({
  path: z.string(),
  /** 已在文件系统根目录时为 null */
  parent: z.string().nullable(),
  entries: z.array(z.object({ name: z.string(), path: z.string() })),
  /** 子目录过多时只返回前若干条 */
  truncated: z.boolean(),
  defaults: z.object({
    /** 启动 Hive 服务时所在的目录 */
    launch: z.string(),
    home: z.string(),
  }),
  /** Windows 的「此电脑」：entries 是这台电脑上的盘（C:\、D:\…），path 为空，不能选它当目录 */
  drives: z.boolean().optional(),
  /** Windows 上已在某个盘的根目录（parent 为 null）：再往上一级是「此电脑」，可以换到别的盘 */
  drivesAbove: z.boolean().optional(),
  /** 选择器顶上的快捷位置：这台电脑上找得到的桌面、文档、下载（找不到的不给） */
  places: z
    .object({
      desktop: z.string().optional(),
      documents: z.string().optional(),
      downloads: z.string().optional(),
    })
    .optional(),
});

export const removedLocalAgentSchema = z.object({
  name: z.string(),
  provider: localAgentProviderSchema,
  cwd: z.string().nullable(),
});
export type RemovedLocalAgent = z.infer<typeof removedLocalAgentSchema>;

export const localAgentsResponseSchema = z.object({
  agents: z.array(localAgentSchema),
  removedAgents: z.array(removedLocalAgentSchema).optional(),
  /** 自动更新开关；旧版 Server 不返回 */
  autoUpdate: z.boolean().optional(),
  /** 本机 Agent 用的这份代码当前的版本；判断不出来时没有 */
  currentVersion: agentCodeVersionSchema.optional(),
});
export const localAgentResponseSchema = z.object({ agent: localAgentSchema });
export const localAgentLogsResponseSchema = z.object({ lines: z.array(z.string()) });

export type ParticipantType = z.infer<typeof participantTypeSchema>;
export type ParticipantStatus = z.infer<typeof participantStatusSchema>;
export type AgentProvider = z.infer<typeof agentProviderSchema>;
export type Participant = z.infer<typeof participantSchema>;
export type ImChannel = z.infer<typeof imChannelSchema>;
export type ImConnection = z.infer<typeof imConnectionSchema>;
export type ImDeliveryLevel = z.infer<typeof imDeliveryLevelSchema>;
export type ImLocale = z.infer<typeof imLocaleSchema>;
export type ImScope = z.infer<typeof imScopeSchema>;
export type ImGroupStatus = z.infer<typeof imGroupStatusSchema>;
export type ImGroupLevel = z.infer<typeof imGroupLevelSchema>;
export type ImGroupMemberPolicy = z.infer<typeof imGroupMemberPolicySchema>;
export type ImGroup = z.infer<typeof imGroupSchema>;
export type ImGroupsResponse = z.infer<typeof imGroupsResponseSchema>;
export type ImLoginView = z.infer<typeof imLoginViewSchema>;
export type ImChannelsInfo = z.infer<typeof imChannelsInfoSchema>;
export type ChatMessage = z.infer<typeof chatMessageSchema>;
export type Attachment = z.infer<typeof attachmentSchema>;
export type AttachmentKind = z.infer<typeof attachmentKindSchema>;
export type UploadedAttachment = z.infer<typeof uploadedAttachmentSchema>;
export type QuestionSpec = z.infer<typeof questionSpecSchema>;
export type QuestionAnswer = z.infer<typeof questionAnswerSchema>;
export type QuestionWithdrawal = z.infer<typeof questionWithdrawalSchema>;
export type ApprovalRef = z.infer<typeof approvalRefSchema>;
export type RoomSummary = z.infer<typeof roomSummarySchema>;
/** 整组置顶的侧栏分组在置顶顺序里的写法（见 roomGroupPinIdSchema） */
export type RoomGroupPinId = z.infer<typeof roomGroupPinIdSchema>;
export type ClientEvent = z.infer<typeof clientEventSchema>;
export type ServerEvent = z.infer<typeof serverEventSchema>;
export type MessagesResponse = z.infer<typeof messagesResponseSchema>;
export type SearchResponse = z.infer<typeof searchResponseSchema>;
export type SearchMember = z.infer<typeof searchMemberSchema>;
export type SearchMembersResponse = z.infer<typeof searchMembersResponseSchema>;
export type RoomsResponse = z.infer<typeof roomsResponseSchema>;
export type MetaResponse = z.infer<typeof metaResponseSchema>;
export type ShareUrlKind = z.infer<typeof shareUrlKindSchema>;
export type ShareUrl = z.infer<typeof shareUrlSchema>;
export type ShareUrlsResponse = z.infer<typeof shareUrlsResponseSchema>;
export type ParticipantAccess = z.infer<typeof participantAccessSchema>;
export type Invite = z.infer<typeof inviteSchema>;
export type AccessResponse = z.infer<typeof accessResponseSchema>;
export type GuestRoomAccess = z.infer<typeof guestRoomAccessSchema>;
export type GuestRoomsResponse = z.infer<typeof guestRoomsResponseSchema>;
export type UpdateGuestRequest = z.infer<typeof updateGuestRequestSchema>;
export type RoomAccessEndedEvent = z.infer<typeof roomAccessEndedEventSchema>;
export type InvocationStatus = z.infer<typeof invocationStatusSchema>;
export type InvocationBlockReason = z.infer<typeof invocationBlockReasonSchema>;
export type Invocation = z.infer<typeof invocationSchema>;
export type Schedule = z.infer<typeof scheduleSchema>;
export type TraceStep = z.infer<typeof traceStepSchema>;
export type ScheduleStatus = z.infer<typeof scheduleStatusSchema>;
export type WhiteboardSlot = z.infer<typeof whiteboardSlotSchema>;
export type WhiteboardEntry = z.infer<typeof whiteboardEntrySchema>;
export type RoomClearOptions = Omit<z.infer<typeof roomClearRequestSchema>, "username">;
export type RoomDeleteRequest = z.infer<typeof roomDeleteRequestSchema>;
export type RoomDeletionCounts = z.infer<typeof roomDeletionCountsSchema>;
export type RoomDeletePreview = z.infer<typeof roomDeletePreviewSchema>;
export type RoomDeleteResponse = z.infer<typeof roomDeleteResponseSchema>;
export type LocalAgentProvider = z.infer<typeof localAgentProviderSchema>;
export type LocalAgentAccess = z.infer<typeof localAgentAccessSchema>;
export type LocalAgentStatus = z.infer<typeof localAgentStatusSchema>;
export type CreateLocalAgentRequest = z.infer<typeof createLocalAgentRequestSchema>;
export type UpdateLocalAgentSettingsRequest = z.infer<typeof updateLocalAgentSettingsRequestSchema>;
export type RenameLocalAgentRequest = z.infer<typeof renameLocalAgentRequestSchema>;
export type UpdateAgentIdentityRequest = z.infer<typeof updateAgentIdentityRequestSchema>;
export type LocalMcpServer = z.infer<typeof localMcpServerSchema>;
export type LocalAgentMcpResponse = z.infer<typeof localAgentMcpResponseSchema>;
export type LocalModel = z.infer<typeof localModelSchema>;
export type LocalAgentModelsResponse = z.infer<typeof localAgentModelsResponseSchema>;
export type RemoteAgentSettings = z.infer<typeof remoteAgentSettingsSchema>;
export type RemoteAgentState = z.infer<typeof remoteAgentStateSchema>;
export type UpdateRemoteAgentSettingsRequest = z.infer<
  typeof updateRemoteAgentSettingsRequestSchema
>;
export type AgentSettingsEvent = z.infer<typeof agentSettingsEventSchema>;
export type AgentModelsRequestEvent = z.infer<typeof agentModelsRequestEventSchema>;
export type AgentNewSessionRequestEvent = z.infer<typeof agentNewSessionRequestEventSchema>;
export type AgentNewSessionAckEvent = z.infer<typeof agentNewSessionAckEventSchema>;
export type LocalAgent = z.infer<typeof localAgentSchema>;
export type LocalAgentsResponse = z.infer<typeof localAgentsResponseSchema>;
export type RestartLocalAgentRequest = z.infer<typeof restartLocalAgentRequestSchema>;
export type NewSessionLocalAgentRequest = z.infer<typeof newSessionLocalAgentRequestSchema>;
export type LocalAgentNewSessionResponse = z.infer<typeof localAgentNewSessionResponseSchema>;
export type LocalSessionResponse = z.infer<typeof localSessionResponseSchema>;

/**
 * 熄屏后保持在线：只阻止系统空闲睡眠，屏幕照常熄灭。设置存在服务端、对这台电脑生效。
 * whenIm=有启用中的 IM 连接时保持（默认开）；whenTasks=有 Agent 任务在跑时保持（默认关）；
 * onBattery=用电池时也保持（默认关）。
 */
/**
 * 运行时接口地址与密钥（只限本机房主）：直接读写对应 CLI 的全局配置，终端里的 CLI 也一起变。
 * 列表只给打码后的值；完整值要单独确认后取，不进聊天、数据库和日志。
 */
export const runtimeCredentialProviderSchema = z.enum([
  "claude",
  "codex",
  "opencode",
  "omp",
  "openclaw",
  "copilot",
  "bee",
]);
export const runtimeCredentialFieldSchema = z.enum(["baseUrl", "apiKey"]);
export const runtimeCredentialFieldInfoSchema = z.object({
  set: z.boolean(),
  /** 打码后的值；没有设置时为 null */
  masked: z.string().nullable(),
  /** 能不能在网页上改（配置写法不认识、由环境变量或账号登录提供时不能） */
  editable: z.boolean(),
  /** 值写在哪里，例如 settings.json 的 env.ANTHROPIC_BASE_URL */
  location: z.string(),
  /** 不能改时的原因（中文；noteText 供网页按语言渲染） */
  note: z.string().optional(),
  noteText: serverTextSchema.optional(),
  /** 改文件不生效：被这里的值覆盖（环境变量名或优先级更高的配置文件） */
  shadowedBy: z.string().optional(),
});
/**
 * 改完怎么生效：nextTurn=不用重启，Agent 下一轮就用新值（每轮新起进程，或常驻进程发现凭据变了会换新）；restart=常驻进程，要重启 Agent；
 * gateway=Agent 每轮新起进程，但经 OpenClaw gateway 执行，gateway 要重新加载配置
 */
export const runtimeCredentialEffectSchema = z.enum(["nextTurn", "restart", "gateway"]);
export const runtimeCredentialsSchema = z.object({
  provider: runtimeCredentialProviderSchema,
  /** 全局配置文件（家目录写成 ~） */
  files: z.array(z.string()),
  /** false：没装或没配置自定义接口（note 里说明原因），两项都只读 */
  configured: z.boolean(),
  note: z.string().optional(),
  noteText: serverTextSchema.optional(),
  /** 当前用的 provider 条目名（opencode、omp、OpenClaw、Copilot、Codex 自定义 provider） */
  providerId: z.string().optional(),
  effect: runtimeCredentialEffectSchema,
  baseUrl: runtimeCredentialFieldInfoSchema,
  apiKey: runtimeCredentialFieldInfoSchema,
});
const runtimeBaseUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .regex(/^https?:\/\/[^\s]+$/);
const runtimeApiKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .regex(/^[\x21-\x7e]+$/);
export const updateRuntimeCredentialsRequestSchema = z
  .object({
    baseUrl: runtimeBaseUrlSchema.optional(),
    apiKey: runtimeApiKeySchema.optional(),
  })
  .refine((value) => value.baseUrl !== undefined || value.apiKey !== undefined);
export type RuntimeCredentialProvider = z.infer<typeof runtimeCredentialProviderSchema>;
export type RuntimeCredentialField = z.infer<typeof runtimeCredentialFieldSchema>;
export type RuntimeCredentialFieldInfo = z.infer<typeof runtimeCredentialFieldInfoSchema>;
export type RuntimeCredentials = z.infer<typeof runtimeCredentialsSchema>;
export type RuntimeCredentialEffect = z.infer<typeof runtimeCredentialEffectSchema>;
export type UpdateRuntimeCredentialsRequest = z.infer<typeof updateRuntimeCredentialsRequestSchema>;

/**
 * 运行时的供应商（只限本机房主）：每个运行时可以存多套「接口地址 + key」，外加一档「官方订阅」
 * （Claude Code、Codex 用账号登录，不配地址和 key），一键切换。存的 key 在 Server 数据库里加密，
 * 列表只给打码后的值；切换时只改 CLI 自己的配置（先备份、原子替换），生效规则同运行时地址与密钥。
 */
const claudeAuthSchema = z.enum(["auto", "api-key", "bearer"]);
export const runtimeProfileSchema = z.object({
  revision: z.string().optional(),
  claudeAuth: claudeAuthSchema.optional(),
  id: z.string(),
  name: z.string(),
  baseUrl: z.string().nullable(),
  /** 打码后的 key */
  apiKey: z.string().nullable(),
  /** 地址和 key 跟 CLI 现在的配置一致 */
  active: z.boolean(),
  /** 从哪来：hive=在这里添加，current=切换前自动存下的原配置，cc-switch=从 cc-switch 导入 */
  source: z.enum(["hive", "current", "cc-switch"]),
  /** Codex：切到这套时用的 [model_providers.<id>] */
  providerId: z.string().optional(),
  updatedAt: z.string(),
});
/** cc-switch（另一个切换工具）里存的供应商：只读列出，可以导入 */
export const ccSwitchProviderSchema = z.object({
  id: z.string(),
  name: z.string(),
  baseUrl: z.string().nullable(),
  apiKey: z.string().nullable(),
  /** cc-switch 认为当前在用的那一套 */
  current: z.boolean(),
  /** 地址和 key 已经存在这里了 */
  imported: z.boolean(),
});
// agy、Gemini 只管理 Hive 的 API 配置，绝不进入改写终端配置的路由。
export const runtimeProfileProviderSchema = z.union([
  runtimeCredentialProviderSchema,
  googleAgentProviderSchema,
]);
export type RuntimeProfileProvider = z.infer<typeof runtimeProfileProviderSchema>;
export const runtimeProfilesSchema = z.object({
  hiveDefault: runtimeProfileIdSchema.optional(),
  provider: runtimeProfileProviderSchema,
  profiles: z.array(runtimeProfileSchema),
  /** 官方订阅（账号登录）：只有 Claude Code、Codex 有 */
  official: z
    .object({
      active: z.boolean(),
      /** 登录了没有；unknown=看不出来（例如凭据在系统钥匙串的非默认位置） */
      login: z.enum(["yes", "no", "unknown"]),
      /** 在终端里登录用的命令 */
      loginCommand: z.string(),
      /** 切到官方后仍会生效、可能不认的设置（例如 ANTHROPIC_MODEL） */
      leftover: z.array(z.string()),
    })
    .nullable(),
  /** 当前配置不属于任何一套（也不是官方）：切换前会先自动存成一套 */
  unsaved: z.boolean(),
  /** 不能切换的原因（配置读不懂、地址或 key 由环境变量提供等） */
  note: z.string().optional(),
  noteText: serverTextSchema.optional(),
  /** cc-switch 也在管这个运行时：切换后 cc-switch 显示的当前供应商不会跟着变 */
  ccSwitch: z
    .object({
      /** cc-switch 认为当前在用的那一套的名字 */
      current: z.string().nullable(),
      /** 这里存的、和 cc-switch 当前那一套地址和 key 相同的那一套的名字（要切回去的就是它） */
      currentProfile: z.string().nullable(),
      providers: z.array(ccSwitchProviderSchema),
    })
    .nullable(),
});
const profileNameSchema = z.string().trim().min(1).max(60);
export const createRuntimeProfileRequestSchema = z.union([
  z.object({
    name: profileNameSchema,
    claudeAuth: claudeAuthSchema.optional(),
    baseUrl: runtimeBaseUrlSchema,
    apiKey: runtimeApiKeySchema,
  }),
  /** 把 CLI 现在的地址和 key 存成一套 */
  z.object({ name: profileNameSchema, fromCurrent: z.literal(true) }),
]);
export const updateRuntimeProfileRequestSchema = z
  .object({
    name: profileNameSchema.optional(),
    claudeAuth: claudeAuthSchema.optional(),
    baseUrl: runtimeBaseUrlSchema.optional(),
    apiKey: runtimeApiKeySchema.optional(),
  })
  .refine((value) => Object.values(value).some((item) => item !== undefined));
export const switchRuntimeProfileRequestSchema = z.union([
  z.object({ official: z.literal(true) }),
  z.object({ profileId: z.string().min(1).max(100) }),
]);
export const importCcSwitchProvidersRequestSchema = z.object({
  ids: z.array(z.string().min(1).max(200)).min(1).max(50),
});
export const runtimeLoginStateSchema = z.enum([
  "idle",
  "pending",
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
]);
/** 调用失败后的本机复检，配置与凭据本身不进入房间。 */
export const runtimeLoginRecoverySchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("configuration") }),
  z.object({ mode: z.literal("official"), login: z.enum(["yes", "no", "unknown"]) }),
]);
export type RuntimeLoginRecovery = z.infer<typeof runtimeLoginRecoverySchema>;
export const startRuntimeLoginRequestSchema = z.object({
  /** 认证失败后，已有的登录记录也可能过期。 */
  reauthenticate: z.boolean().optional(),
  reopen: z.boolean().optional(),
});
export const runtimeLoginSessionSchema = z.object({
  provider: runtimeCredentialProviderSchema,
  state: runtimeLoginStateSchema,
  id: z.string().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  error: z.string().optional(),
  errorText: serverTextSchema.optional(),
});
export const runtimeLoginResponseSchema = z.object({
  session: runtimeLoginSessionSchema,
  profiles: runtimeProfilesSchema.optional(),
});
export type RuntimeProfile = z.infer<typeof runtimeProfileSchema>;
export type CcSwitchProvider = z.infer<typeof ccSwitchProviderSchema>;
export type RuntimeProfiles = z.infer<typeof runtimeProfilesSchema>;
export type CreateRuntimeProfileRequest = z.infer<typeof createRuntimeProfileRequestSchema>;
export type UpdateRuntimeProfileRequest = z.infer<typeof updateRuntimeProfileRequestSchema>;
export type SwitchRuntimeProfileRequest = z.infer<typeof switchRuntimeProfileRequestSchema>;
export type RuntimeLoginState = z.infer<typeof runtimeLoginStateSchema>;
export type RuntimeLoginSession = z.infer<typeof runtimeLoginSessionSchema>;
export type RuntimeLoginResponse = z.infer<typeof runtimeLoginResponseSchema>;

/**
 * Agent CLI 的配置面板（只限本机房主）：在接入地址与密钥之外，补上模型等附加项、常用行为设置、
 * 全局 MCP 服务器、全局提示词文件和原始配置文件。读写的都是 CLI 自己的全局配置。
 */
export const runtimeConfigFieldSchema = z.object({
  id: z.string(),
  group: z.enum(["access", "behavior"]),
  /**
   * text：自由文本；select：只能选 options 之一；boolean：开关；
   * model：模型名，网页给模型下拉（列表从 /api/local/runtime-config/:provider/models 拉），也能手填
   */
  kind: z.enum(["text", "select", "boolean", "model"]),
  options: z.array(z.string()).optional(),
  /** 当前值；没设置时为 null（CLI 用自己的默认） */
  value: z.union([z.string(), z.boolean()]).nullable(),
  editable: z.boolean(),
  /** 值写在哪里 */
  location: z.string(),
  note: z.string().optional(),
  noteText: serverTextSchema.optional(),
  shadowedBy: z.string().optional(),
});
export const runtimeMcpServerSchema = z.object({
  name: z.string(),
  transport: z.enum(["stdio", "http", "sse"]),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  url: z.string().optional(),
  /** 只给变量名，不给值（值里常有密钥） */
  envKeys: z.array(z.string()),
  enabled: z.boolean(),
});
/**
 * 「检查连接」的结果（内置的 Bee）：connected 连上了，tools 是工具数；needs-auth 要在浏览器里登录
 * （Bee 下一轮会在房间里发登录链接）；failed 连不上，error 是原因；disabled 停用了；reserved 名字是 hive，Bee 不加载。
 * errors 是配置文件里运行时认不了的写法，原文照抄
 */
export const runtimeMcpStatusSchema = z.object({
  checkedAt: z.number(),
  servers: z.array(
    z.object({
      name: z.string(),
      state: z.enum(["connected", "needs-auth", "failed", "disabled", "reserved"]),
      tools: z.number().int().nonnegative(),
      error: z.string().optional(),
    }),
  ),
  errors: z.array(z.string()),
});
export type RuntimeMcpStatus = z.infer<typeof runtimeMcpStatusSchema>;
export const runtimeConfigFileSchema = z.object({
  id: z.string(),
  path: z.string(),
  format: z.enum(["json", "jsonc", "toml", "yaml", "markdown"]),
  exists: z.boolean(),
});
export const runtimeConfigSchema = z.object({
  provider: runtimeCredentialProviderSchema,
  credentials: runtimeCredentialsSchema,
  fields: z.array(runtimeConfigFieldSchema),
  mcp: z.object({
    /** 不支持时 note 说明原因 */
    supported: z.boolean(),
    file: z.string(),
    /** 能不能单独停用某个 MCP（Claude Code 的全局配置没有停用开关） */
    canToggle: z.boolean(),
    /** 能不能「检查连接」：按这个运行时自己的连接代码逐个连一遍（目前只有内置的 Bee，跑 pi 自己的 mcp list） */
    canCheck: z.boolean().optional(),
    servers: z.array(runtimeMcpServerSchema),
    note: z.string().optional(),
    noteText: serverTextSchema.optional(),
  }),
  /** 全局提示词文件（CLAUDE.md、AGENTS.md…）；不支持时为 null */
  prompt: runtimeConfigFileSchema.nullable(),
  /** 可以查看、编辑原文的配置文件 */
  rawFiles: z.array(runtimeConfigFileSchema),
});
const mcpNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_.-]+$/);
/** MCP 名字：字母、数字和 _ . - */
export const runtimeMcpNameSchema = mcpNameSchema;
export const runtimeMcpServerInputSchema = z
  .object({
    transport: z.enum(["stdio", "http", "sse"]),
    command: z.string().trim().min(1).max(4096).optional(),
    args: z.array(z.string().max(4096)).max(100).optional(),
    url: z
      .string()
      .trim()
      .max(2048)
      .regex(/^https?:\/\/\S+$/)
      .optional(),
    /** null 表示保留原来的值（列表里只给了变量名） */
    env: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(8192).nullable())
      .optional(),
    enabled: z.boolean().optional(),
  })
  .refine((value) => (value.transport === "stdio" ? Boolean(value.command) : Boolean(value.url)));
export const putRuntimeMcpServerRequestSchema = z.object({
  name: mcpNameSchema,
  /** 改名时原来的名字 */
  previousName: mcpNameSchema.optional(),
  server: runtimeMcpServerInputSchema,
});
export const updateRuntimeConfigFieldsRequestSchema = z.object({
  /** 修改 Codex 思考强度时核对的全局模型。null 表示已确认未指定模型，旧客户端省略。 */
  expectedModel: z.string().max(4096).nullable().optional(),
  /** null 表示删掉这一项、回到 CLI 默认 */
  values: z.record(z.string(), z.union([z.string().max(4096), z.boolean()]).nullable()),
});
export const updateRuntimeConfigFileRequestSchema = z.object({
  content: z.string().max(2 * 1024 * 1024),
  /** 打开时那份内容的哈希：期间被别人改过就拒绝，免得覆盖 */
  baseHash: z.string().nullable(),
});
export type RuntimeConfigField = z.infer<typeof runtimeConfigFieldSchema>;
export type RuntimeMcpServer = z.infer<typeof runtimeMcpServerSchema>;
export type RuntimeMcpServerInput = z.infer<typeof runtimeMcpServerInputSchema>;
export type RuntimeConfigFile = z.infer<typeof runtimeConfigFileSchema>;
export type RuntimeConfig = z.infer<typeof runtimeConfigSchema>;

/**
 * 全局 skills（只限本机房主）：按运行时列出它会读取的全局 skills 目录里的 SKILL.md，
 * 按各运行时原生的开关启停（Claude Code 的 skillOverrides、Codex 的 [[skills.config]]…），
 * 删除是把目录挪进同级的 .superhive-skill-backups/，可以手动还原。
 */
export const runtimeSkillSourceSchema = z.enum(["user", "shared", "plugin", "system", "superhive"]);
export const runtimeSkillSchema = z.object({
  /** 在这个运行时里唯一：<目录来源>/<目录名> */
  id: z.string(),
  name: z.string(),
  description: z.string(),
  /** user：运行时自己的目录；shared：几个运行时共用的目录；plugin：插件带的；system：CLI 自带；superhive：Hive 装的 */
  source: runtimeSkillSourceSchema,
  plugin: z.string().optional(),
  /** skill 目录（家目录写成 ~） */
  path: z.string(),
  /** 目录是软链时指向哪里 */
  linkTarget: z.string().optional(),
  enabled: z.boolean(),
  canToggle: z.boolean(),
  canDelete: z.boolean(),
  canSync: z.boolean(),
  /** 这个目录还会被哪些运行时读到（删除时一起受影响） */
  sharedWith: z.array(runtimeCredentialProviderSchema),
  note: z.string().optional(),
  noteText: serverTextSchema.optional(),
});
export const runtimeSkillsSchema = z.object({
  provider: runtimeCredentialProviderSchema,
  /** 启停写在哪里；不能在这里启停时为空，note 说明原因 */
  toggleLocation: z.string().optional(),
  dirs: z.array(
    z.object({ path: z.string(), exists: z.boolean(), source: runtimeSkillSourceSchema }),
  ),
  skills: z.array(runtimeSkillSchema),
  note: z.string().optional(),
  noteText: serverTextSchema.optional(),
});
/**
 * 测一个 MCP 能不能用：照 CLI 配置里写的连上去读一遍工具列表。ok 时带工具数和估算的开局 token；
 * 不行时 problem 分类、reason 一句原因（不含密钥）
 */
export const mcpHealthSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    tools: z.number().int(),
    tokens: z.number().int(),
    checkedAt: z.number(),
  }),
  z.object({
    ok: z.literal(false),
    problem: mcpProblemSchema,
    reason: z.string(),
    checkedAt: z.number(),
  }),
]);
export type McpHealth = z.infer<typeof mcpHealthSchema>;
/** 测一个已经写进 CLI 配置的 MCP；provider 不给时取第一个装了它的 CLI */
export const verifyRuntimeMcpRequestSchema = z.object({
  name: mcpNameSchema,
  provider: runtimeCredentialProviderSchema.optional(),
});
export type VerifyRuntimeMcpRequest = z.infer<typeof verifyRuntimeMcpRequestSchema>;
export const verifyRuntimeMcpResultSchema = z.object({
  health: mcpHealthSchema,
  /** 要在浏览器里登录的远程 MCP：Hive 自己连是 401，再去问装了它的每个 CLI 登录了没有 */
  signIn: mcpSignInSchema.optional(),
});
export type VerifyRuntimeMcpResult = z.infer<typeof verifyRuntimeMcpResultSchema>;

export const runtimeOverviewSchema = z.object({
  /** 这台电脑上有配置目录的运行时 */
  providers: z.array(
    z.object({
      provider: runtimeCredentialProviderSchema,
      mcpSupported: z.boolean(),
      mcpCanToggle: z.boolean(),
      /** 不支持 MCP 时的原因 */
      mcpNote: z.string().optional(),
      mcpNoteText: serverTextSchema.optional(),
    }),
  ),
  mcp: z.array(
    z.object({
      name: z.string(),
      entries: z.array(
        z.object({
          provider: runtimeCredentialProviderSchema,
          enabled: z.boolean(),
          transport: z.enum(["stdio", "http", "sse"]),
        }),
      ),
      /** 最近一次测试的结果；配置在那之后改过（对不上）就不带 */
      health: mcpHealthSchema.optional(),
      /** 要在浏览器里登录的：各 CLI 自己的登录状态（只列现在还装着、启用的 CLI）；有它时以它为准，health 的 401 是预料之中的 */
      signIn: mcpSignInSchema.optional(),
    }),
  ),
  skills: z.array(
    z.object({
      name: z.string(),
      entries: z.array(
        z.object({
          provider: runtimeCredentialProviderSchema,
          id: z.string(),
          enabled: z.boolean(),
          source: runtimeSkillSourceSchema,
          canToggle: z.boolean(),
          canSync: z.boolean(),
          /** 不能在这里启停的原因 */
          note: z.string().optional(),
          noteText: serverTextSchema.optional(),
        }),
      ),
    }),
  ),
});
/** 统一管理里新增一个 MCP，一次写进多个运行时 */
export const addRuntimeMcpRequestSchema = z.object({
  name: mcpNameSchema,
  server: runtimeMcpServerInputSchema,
  targets: z.array(runtimeCredentialProviderSchema).min(1).max(7),
});
export const toggleRuntimeSkillRequestSchema = z.object({ enabled: z.boolean() });
export const syncRuntimeItemRequestSchema = z.object({
  targets: z.array(runtimeCredentialProviderSchema).min(1).max(7),
});
/**
 * MCP 快速安装（只限本机房主）：仓库里维护的精选清单只描述「配方」（固定版本的启动命令或远程地址、
 * 要填的参数），不存密钥，也不是另一份 MCP 主列表——装完照旧从各 CLI 自己的配置文件读回来。
 * 流程：选配方、填参数 → 预览冻结的计划（预览不写文件）→ 确认后按同一份计划写；计划过期、
 * 参数或目标文件变了就拒绝，要重新预览。
 */
const localizedTextSchema = z.object({ zh: z.string(), en: z.string() });
export const mcpCatalogParamSchema = z.object({
  id: z.string().regex(/^[a-z][a-zA-Z0-9]*$/),
  label: localizedTextSchema,
  help: localizedTextSchema.optional(),
  /** secret 只能出现在 env / 请求头里，绝不进命令行参数；paths 一行一个绝对路径 */
  kind: z.enum(["text", "path", "paths", "secret"]),
  required: z.boolean(),
  placeholder: z.string().optional(),
  /** 去哪拿这个密钥：发布者申请页面的具体地址（网页上显示成「去哪拿这个密钥」） */
  getUrl: z.string().url().optional(),
});
/** 商店里的分类 */
export const mcpCatalogCategorySchema = z.enum([
  "browser",
  "code",
  "docs",
  "work",
  "cloud",
  "design",
  "other",
]);
/** 模板里的 {参数 id} 换成填的值；可选参数没填时，含它的那一项（参数 / 环境变量 / 请求头）整项去掉 */
export const mcpCatalogEntrySchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  /** 写进 CLI 配置时默认用的 MCP 名字 */
  name: z.string(),
  title: z.string(),
  publisher: z.string(),
  description: localizedTextSchema,
  /** 卡片上的一句话：它能帮 Agent 干什么（不写术语） */
  tagline: localizedTextSchema.optional(),
  category: mcpCatalogCategorySchema.optional(),
  /** 卡片上额外的标签，例如「需要 Figma 桌面版」 */
  badge: localizedTextSchema.optional(),
  /** 发布者的文档 */
  docs: z.string().url(),
  transport: z.enum(["stdio", "http", "sse"]),
  /** stdio：固定版本的启动命令，逐项 argv */
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  /** 远程：地址和写死值的请求头 */
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  params: z.array(mcpCatalogParamSchema),
  /** 能装进哪些 CLI */
  runtimes: z.array(runtimeCredentialProviderSchema),
  /** 装之前要知道的：需要 Node / uv、要先开 Figma 桌面版等 */
  requires: localizedTextSchema.optional(),
  /**
   * browser：要在浏览器里登录账号（OAuth）。Hive 只写配置，登录在各 CLI 里由人完成、token 由 CLI 自己存，
   * 装完再问各 CLI 登录了没有（见 mcp-signin.ts）。不写就是不用登录（或者用上面 params 里的密钥）
   */
  signIn: z.literal("browser").optional(),
});
export const mcpCatalogSchema = z.object({
  /** 清单版本：改了任何配方都要升 */
  version: z.string(),
  entries: z.array(mcpCatalogEntrySchema),
});
export const runtimeInstallRequestSchema = z.object({
  recipeId: z.string().max(64),
  name: mcpNameSchema,
  /** 参数值（含密钥）只在请求里，不进日志、审计和响应 */
  params: z.record(z.string().max(64), z.string().max(8192)),
  targets: z.array(runtimeCredentialProviderSchema).min(1).max(7),
});
export const runtimeInstallApplyRequestSchema = runtimeInstallRequestSchema.extend({
  planId: z.string().max(64),
});
const planValueSchema = z.object({
  key: z.string(),
  /** 含密钥的值打码成 •••••• */
  value: z.string(),
  secret: z.boolean(),
});
export const runtimeInstallPlanSchema = z.object({
  id: z.string(),
  /** 毫秒时间戳；过了就要重新预览 */
  expiresAt: z.number(),
  recipeId: z.string(),
  catalogVersion: z.string(),
  name: z.string(),
  transport: z.enum(["stdio", "http", "sse"]),
  /** 以后 CLI 启动这个 MCP 时会执行的命令，逐项 argv（这一步不执行） */
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  url: z.string().optional(),
  env: z.array(planValueSchema),
  headers: z.array(planValueSchema),
  targets: z.array(
    z.object({
      provider: runtimeCredentialProviderSchema,
      /** 会改的配置文件（家目录写成 ~） */
      file: z.string(),
      /** 用这个 CLI 的本机 Agent：要重启才会加载 */
      agents: z.array(z.object({ id: z.string(), name: z.string(), status: z.string() })),
    }),
  ),
});
export const runtimeInstallResultSchema = z.object({
  results: z.array(
    z.object({
      provider: runtimeCredentialProviderSchema,
      ok: z.boolean(),
      file: z.string().optional(),
      error: z.string().optional(),
      /** error 的结构化文案，网页按语言渲染 */
      text: serverTextSchema.optional(),
    }),
  ),
  overview: runtimeOverviewSchema,
});
/**
 * 从网上装 skill（只限本机房主）：搜索见 skill-market.ts。预览时 Server 把这个 skill 的文件下载到内存，
 * 给人看 SKILL.md 和文件清单（预览不写文件、不执行任何东西）；确认后按同一份下载好的内容写进勾选的运行时，
 * 同名已存在的不覆盖。装完照旧从各运行时的 skills 目录扫描读回来。
 */
export const skillInstallPreviewRequestSchema = z.object({
  source: z.string().regex(SKILL_SOURCE_PATTERN),
  skillId: z.string().regex(SKILL_ID_PATTERN),
});
export const skillInstallFileSchema = z.object({
  /** 相对 skill 目录，/ 分隔 */
  path: z.string(),
  size: z.number(),
  /** script：脚本（按扩展名、#! 开头或可执行位认）；binary：二进制；doc：Markdown / 文本；other：其它 */
  kind: z.enum(["doc", "script", "binary", "other"]),
  executable: z.boolean(),
});
export const skillInstallTargetSchema = z.object({
  provider: runtimeCredentialProviderSchema,
  /** 会写到的目录（家目录写成 ~） */
  path: z.string(),
  /** 这个运行时里已经有同名的：不会覆盖 */
  exists: z.boolean(),
  /** 别的运行时也会读这个目录，装进去它们也能用上 */
  sharedWith: z.array(runtimeCredentialProviderSchema),
});
export const skillInstallPreviewSchema = z.object({
  id: z.string(),
  expiresAt: z.number(),
  source: z.string(),
  skillId: z.string(),
  name: z.string(),
  description: z.string(),
  /** 仓库里 skill 目录的位置，例如 skills/pdf；仓库根目录是空字符串 */
  repoPath: z.string(),
  /** 固定的提交号；退回 skills.sh 快照时没有 */
  commit: z.string().optional(),
  /** true：从 GitHub 按提交号下载、逐个文件核对过 blob sha；false：GitHub 暂时用不了，用的 skills.sh 快照 */
  verified: z.boolean(),
  /** 在 GitHub 上看这个 skill */
  url: z.string(),
  /** SKILL.md 原文，只当文本显示 */
  skillMd: z.string(),
  files: z.array(skillInstallFileSchema),
  /** 没下载的：软链、子模块、太大的 */
  skipped: z.array(
    z.object({ path: z.string(), reason: z.enum(["symlink", "submodule", "excluded"]) }),
  ),
  totalBytes: z.number(),
  targets: z.array(skillInstallTargetSchema),
});
export const skillInstallApplyRequestSchema = z.object({
  planId: z.string().max(64),
  targets: z.array(runtimeCredentialProviderSchema).min(1).max(7),
});
export const skillInstallResultSchema = z.object({
  results: z.array(
    z.object({
      provider: runtimeCredentialProviderSchema,
      /** installed：装好了；exists：已有同名、没覆盖；shared：通过同批装进的另一个目录已经能用；failed：没装上 */
      status: z.enum(["installed", "exists", "shared", "failed"]),
      path: z.string().optional(),
      error: z.string().optional(),
      text: serverTextSchema.optional(),
    }),
  ),
  overview: runtimeOverviewSchema,
});
export type SkillInstallPreviewRequest = z.infer<typeof skillInstallPreviewRequestSchema>;
export type SkillInstallFile = z.infer<typeof skillInstallFileSchema>;
export type SkillInstallTarget = z.infer<typeof skillInstallTargetSchema>;
export type SkillInstallPreview = z.infer<typeof skillInstallPreviewSchema>;
export type SkillInstallApplyRequest = z.infer<typeof skillInstallApplyRequestSchema>;
export type SkillInstallResult = z.infer<typeof skillInstallResultSchema>;
export type McpCatalogParam = z.infer<typeof mcpCatalogParamSchema>;
export type McpCatalogCategory = z.infer<typeof mcpCatalogCategorySchema>;
export type McpCatalogEntry = z.infer<typeof mcpCatalogEntrySchema>;
export type McpCatalog = z.infer<typeof mcpCatalogSchema>;
export type RuntimeInstallRequest = z.infer<typeof runtimeInstallRequestSchema>;
export type RuntimeInstallPlan = z.infer<typeof runtimeInstallPlanSchema>;
export type RuntimeInstallResult = z.infer<typeof runtimeInstallResultSchema>;
export type RuntimeSkillSource = z.infer<typeof runtimeSkillSourceSchema>;
export type RuntimeSkill = z.infer<typeof runtimeSkillSchema>;
export type RuntimeSkills = z.infer<typeof runtimeSkillsSchema>;
export type RuntimeOverview = z.infer<typeof runtimeOverviewSchema>;

export const keepAwakeSettingsSchema = z.object({
  whenIm: z.boolean(),
  whenTasks: z.boolean(),
  onBattery: z.boolean(),
});
export const keepAwakeStateSchema = keepAwakeSettingsSchema.extend({
  /** 这个系统能不能做（目前只有 macOS） */
  supported: z.boolean(),
  /** 实际状态：active=正在阻止睡眠；idle=不需要；battery=用电池中已暂停；disabled=都关了；unsupported；failed */
  status: z.enum(["active", "idle", "battery", "disabled", "unsupported", "failed"]),
  power: z.enum(["ac", "battery", "unknown"]),
  /** 给人看的原因，例如「有 1 个 IM 连接在线」 */
  reasons: z.array(z.string()),
  detail: z.string().optional(),
  since: z.string().datetime().optional(),
  lastWakeAt: z.string().datetime().optional(),
});
export type KeepAwakeSettings = z.infer<typeof keepAwakeSettingsSchema>;
export type KeepAwakeState = z.infer<typeof keepAwakeStateSchema>;

export type LocalProviderInfo = z.infer<typeof localProviderInfoSchema>;
export type LocalDirectoryListing = z.infer<typeof localDirectoryListingSchema>;

/**
 * 把 Markdown 代码（``` / ~~~ 代码块、行内 `code`）替换成等长空白：代码里写的 @名字 是示例，不算提及。
 * 等长替换保留其余文字的位置。未闭合的反引号按普通文字处理（与 CommonMark 一致）；未闭合的代码块延续到结尾。
 */
export function maskMarkdownCode(content: string): string {
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  const fenced = content.replace(
    /^([ \t]{0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]{0,3}\2[`~]*[ \t]*$|(?![\s\S]))/gm,
    blank,
  );
  return fenced.replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, blank);
}

/** 成对的中文 / 弯引号：括起来的是举例或转述的原话 */
const quotePairs: Readonly<Record<string, string>> = { "「": "」", "『": "』", "“": "”", "‘": "’" };
const quoteOpeners = new Map(Object.entries(quotePairs).map(([open, close]) => [close, open]));

/**
 * 把「」『』“”‘’ 成对括起来的片段（含引号本身）替换成等长空白。
 * 引号只在同一段里配对（不跨空行）；没闭合的按普通文字处理，与反引号一致；嵌套的以最外层为准。
 * 多出来的右引号（如 it’s 的撇号）不影响配对。
 */
export function maskQuotePairs(content: string): string {
  const masked = content.split("");
  let open: Array<{ char: string; index: number }> = [];
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index]!;
    if (char === "\n") {
      const next = content.indexOf("\n", index + 1);
      if (!content.slice(index + 1, next < 0 ? undefined : next).trim()) open = [];
    } else if (char in quotePairs) {
      open.push({ char, index });
    } else {
      const opener = quoteOpeners.get(char);
      let at = opener ? open.length - 1 : -1;
      while (at >= 0 && open[at]!.char !== opener) at -= 1;
      if (at < 0) continue;
      for (let cursor = open[at]!.index; cursor <= index; cursor += 1) {
        if (masked[cursor] !== "\n") masked[cursor] = " ";
      }
      open = open.slice(0, at);
    }
  }
  return masked.join("");
}

/**
 * 把不算提及的部分替换成等长空白：Markdown 引用行（行首 >，是在转述别人的话）和成对引号里的片段。
 * 引用行先遮，里面的引号不会和外面的配对。
 */
export function maskQuotedText(content: string): string {
  return maskQuotePairs(content.replace(/^[ \t]{0,3}>[^\n]*/gm, (line) => " ".repeat(line.length)));
}

/** 代码、引号、引用行里写的 @名字 是举例或转述，都不算提及 */
export function maskNonMentionText(content: string): string {
  return maskQuotedText(maskMarkdownCode(content));
}

/** @ 前紧贴 ASCII 字母数字或点时是邮箱等，不算提及；中文后直接 @ 算 */
const mentionPattern = /(?<![A-Za-z0-9_.])@([\p{L}\p{N}_.-]{1,32})/gu;

export function parseMentions(content: string): string[] {
  const mentions = new Map<string, string>();
  for (const match of maskNonMentionText(content).matchAll(mentionPattern)) {
    const username = match[1];
    if (username && !mentions.has(username.toLocaleLowerCase())) {
      mentions.set(username.toLocaleLowerCase(), username);
    }
  }
  return [...mentions.values()];
}

export function isMentioned(content: string, username: string): boolean {
  const normalized = username.toLocaleLowerCase();
  return parseMentions(content).some((mention) => mention.toLocaleLowerCase() === normalized);
}

/**
 * 去掉可能扰乱终端、Prompt 边界或文本方向的不可见字符：C0/C1 控制符（保留换行与制表）、
 * bidi 覆盖/隔离符和行/段分隔符。零宽连接符（emoji 组合需要）保留。
 */
export function stripUnsafeCharacters(value: string): string {
  return (
    value
      .replace(/\r\n?/g, "\n")
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
      .replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g, "")
      .replace(/[\u2028\u2029]/g, "\n")
  );
}

/**
 * 房间「产物」：房间里随消息发出、没撤回的附件（人上传的、Agent 用 hive-attachments 发的）。
 * 同一个人发的同名文件（不分大小写）算同一个产物的不同版本，列表只显示最新版，旧版本放在 versions 里。
 */

/** 细分类型：按服务端嗅探出的 kind / MIME 和扩展名归类，网页筛选和图标都用它 */
export const artifactCategorySchema = z.enum([
  "image",
  "document",
  "code",
  "data",
  "archive",
  "media",
  "other",
]);
export type ArtifactCategory = z.infer<typeof artifactCategorySchema>;

/** 筛选：all 全部，file 除图片以外的全部，其余是单个细分类型 */
export const artifactFilterSchema = z.union([z.enum(["all", "file"]), artifactCategorySchema]);
export type ArtifactFilter = z.infer<typeof artifactFilterSchema>;

const EXTENSION_CATEGORY: Record<string, ArtifactCategory> = {};
for (const [category, extensions] of [
  ["document", "pdf md markdown mdx txt rtf doc docx odt ppt pptx odp key pages html htm epub"],
  ["data", "json jsonl ndjson csv tsv xls xlsx ods numbers yaml yml toml xml sql db sqlite log"],
  [
    "code",
    "ts tsx js jsx mjs cjs py rb go rs java kt kts swift c h cc cpp hpp cs php sh bash zsh fish ps1 css scss less vue svelte astro lua dart scala r m mm pl ex exs erl hs clj zig nim patch diff svg ini conf env lock gradle mk cmake dockerfile",
  ],
  ["archive", "zip tar gz tgz bz2 xz 7z rar zst br lz4 jar war dmg iso"],
  ["media", "mp4 m4v mov webm mkv avi mp3 m4a aac wav ogg oga opus flac"],
] as const) {
  for (const extension of extensions.split(" ")) EXTENSION_CATEGORY[extension] = category;
}

export function artifactCategory(
  attachment: Pick<Attachment, "kind" | "mime" | "name">,
): ArtifactCategory {
  if (attachment.kind === "image") return "image";
  if (attachment.mime.startsWith("video/") || attachment.mime.startsWith("audio/")) return "media";
  if (attachment.mime === "application/pdf") return "document";
  const extension = /\.([a-z0-9]{1,10})$/i.exec(attachment.name)?.[1]?.toLowerCase() ?? "";
  // 没有扩展名的 Dockerfile、Makefile 之类按文件名认
  const byName = /^(dockerfile|makefile|rakefile|gemfile|procfile)$/i.test(attachment.name)
    ? "code"
    : undefined;
  return (
    EXTENSION_CATEGORY[extension] ?? byName ?? (attachment.kind === "text" ? "document" : "other")
  );
}

export function matchesArtifactFilter(category: ArtifactCategory, filter: ArtifactFilter): boolean {
  if (filter === "all") return true;
  if (filter === "file") return category !== "image";
  return category === filter;
}

/** 同一产物的分组键：发送者 + 文件名（不分大小写） */
export function artifactGroupKey(senderId: string, name: string): string {
  return `${senderId}\u0000${name.normalize("NFKC").toLocaleLowerCase()}`;
}

export const artifactItemSchema = attachmentSchema.extend({
  category: artifactCategorySchema,
  messageId: z.string().uuid(),
  messageSeq: z.number().int().positive(),
  senderId: z.string().uuid(),
  senderName: z.string(),
  senderType: participantTypeSchema,
  createdAt: z.string().datetime(),
});
export type ArtifactItem = z.infer<typeof artifactItemSchema>;

export const artifactSchema = artifactItemSchema.extend({
  /** 同一产物更早的版本，新的在前；只有一个版本时省略 */
  versions: z.array(artifactItemSchema).optional(),
});
export type Artifact = z.infer<typeof artifactSchema>;

export const artifactCountsSchema = z.record(artifactFilterSchema, z.number().int().min(0));
export type ArtifactCounts = Partial<Record<ArtifactFilter, number>>;

export const artifactsQuerySchema = z.object({
  type: artifactFilterSchema.default("all"),
  q: z.string().trim().max(200).default(""),
  /** 只看某个发送者（参与者 ID）的产物 */
  sender: z.string().uuid().optional(),
  /** 只看这个时间之后发出的产物（按最新版的时间） */
  since: z.string().datetime({ offset: true }).optional(),
  /** 上一页最后一项的游标（服务端给的 nextCursor，原样带回） */
  cursor: z
    .string()
    .regex(/^\d{1,15}\.[0-9a-f-]{36}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(60),
});
export type ArtifactsQuery = z.infer<typeof artifactsQuerySchema>;

/** 房间里发过产物的人，给「发送者」筛选用 */
export const artifactSenderSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  type: participantTypeSchema,
  /** 这个人发的产物数（同名文件的多个版本算一个） */
  count: z.number().int().min(0),
});
export type ArtifactSender = z.infer<typeof artifactSenderSchema>;

export const artifactsResponseSchema = z.object({
  artifacts: z.array(artifactSchema),
  /** 还有下一页时给出；不带它就是到底了 */
  nextCursor: z.string().optional(),
  /** 不计搜索词和类型的各类型产物数（每个产物只算一次），按发送者、时间筛过；给筛选按钮和入口角标用 */
  counts: artifactCountsSchema,
  /** 发过产物的人，按产物数从多到少；不受任何筛选影响 */
  senders: z.array(artifactSenderSchema).optional(),
});
export type ArtifactsResponse = z.infer<typeof artifactsResponseSchema>;

export * from "./invocation-state.js";
export * from "./agent-session.js";
export * from "./plural.js";
export * from "./participant-order.js";
export * from "./invocation-decision.js";
export * from "./failure-kind.js";
export * from "./agent-clis.js";
export * from "./cli-min-versions.js";
export * from "./reasoning-effort.js";
export * from "./cli-effort.js";
export * from "./agent-avatar.js";
export * from "./claude-context.js";
export * from "./workspace-files.js";
export * from "./voice.js";
export * from "./attachment-open.js";
export * from "./server-text.js";
export * from "./mail.js";
export * from "./agent-version.js";
export * from "./install-kind.js";
export * from "./incidents.js";
export * from "./docs-links.js";
export * from "./network-proxy.js";
export * from "./public-url.js";
export * from "./remote-join.js";
export * from "./guest-rooms.js";
export * from "./remote-rooms.js";
export * from "./agent-tunnel.js";
export * from "./plugin-manifest.js";
export * from "./plugin-market.js";
export * from "./skill-market.js";
export * from "./telemetry.js";
export * from "./mcp-signin.js";
export * from "./nearby.js";
export type {
  NpmUpdateInfo,
  NpmUpdateCheckResponse,
  NpmUpdateBlocker,
  NpmUpdateChoice,
  NpmUpdateJob,
} from "./npm-update.js";
export * from "./release-notes.js";
export * from "./plugin-sdk.js";
