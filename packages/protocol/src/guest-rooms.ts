import { z } from "zod";
import { remoteKeySchema, remoteTierSchema } from "./remote-rooms.js";

/**
 * 我以访客身份加入的别人的房间（网页版侧栏「房间列表」里那几行）。
 *
 * 本机 Hive 在数据目录的 guest-rooms.json 里按对方服务器（origin）各记一条：对方地址、我在那边的名字、
 * 访客凭证（只在服务端，不经接口给页面）、上次从对方拿到的房间。接口都在 /api/local/guest-rooms*，只给房主。
 * 桌面端也读写这一份：启动时、加入以后把自己分区里的访客身份同步过来（见 apps/desktop/src/guest-rooms-sync.ts）。
 *
 * 点开房间时本机 Hive 拿访客凭证向对方要一个交接码（对方的 POST /api/guest-handoff），新标签页打开
 * `对方/#房间?handoff=码`，对方页面用码换回身份存进自己的 localStorage，不用再填名字。
 */

const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_ID = /^(?:main|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const TOKEN = /^[A-Za-z0-9_-]{8,256}$/;

/** 别人房间里的一个子会话摘要（侧栏折叠树显示用，名字是纯文本） */
export const guestRoomSessionSchema = z.object({
  id: z.string().regex(SESSION_ID),
  /** 子会话标题，去掉了控制字符；主对话是空串 */
  title: z.string().max(80),
  archived: z.boolean(),
  firstSeq: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative(),
  /** 这个会话有没有未读消息（按我在那边的已读位置算） */
  unread: z.boolean(),
});
export type GuestRoomSession = z.infer<typeof guestRoomSessionSchema>;

/** 列表里一台对方服务器上的一个房间：只有显示要用的几项，名字是纯文本 */
export const guestRoomEntrySchema = z.object({
  id: z.string().regex(ROOM_ID),
  /** 对方给的房间名，去掉了控制字符；空的就是「# id」 */
  name: z.string().min(1).max(256),
  /** 有未读消息（按我在那边的已读位置算） */
  unread: z.boolean(),
  /** 最近一条消息的时间（还没有消息的是创建时间）；对方是旧版本没给时没有 */
  lastActivityAt: z.string().datetime().optional(),
  /** 房间开启了子会话时才有（主对话 + 子会话摘要）；对方旧版本或没有子会话时没有 */
  sessions: z.array(guestRoomSessionSchema).max(50).optional(),
});
export type GuestRoomEntry = z.infer<typeof guestRoomEntrySchema>;

/**
 * 这台服务器现在的情况：
 * - ok：上次向对方刷新成功
 * - pending：刚记下，还没刷新过
 * - unreachable：上次连不上（对方没开、换了地址、本机连不过去）
 * - ended：我在那边的访客身份到期了、被移出了
 * - legacy：对方是老版本，换不了交接码：只记下了房间，点开由对方页面自己认人（第一次要在那边填名字）
 */
export const guestServerStatusSchema = z.enum(["ok", "pending", "unreachable", "ended", "legacy"]);
export type GuestServerStatus = z.infer<typeof guestServerStatusSchema>;

export const guestServerSchema = z.object({
  origin: z.string().min(1).max(2048),
  /** 这台的编号：origin 的 SHA-256 前 12 位十六进制，本机转接的地址是 /remote/编号/…（见 remote-rooms.ts） */
  key: remoteKeySchema,
  host: z.string().min(1).max(2048),
  /** 对方 Hive 的名字；没起过名字（默认的 SuperHive）、没拿到时没有 */
  name: z.string().min(1).max(256).optional(),
  /** 我在那边的名字 */
  username: z.string().min(1).max(64).optional(),
  /** 我在那边的期限：null 是永久，不知道时没有 */
  expiresAt: z.string().datetime().nullable().optional(),
  rooms: z.array(guestRoomEntrySchema),
  /** 上次从对方拿到房间的时间；侧栏标「显示的是几点的」 */
  refreshedAt: z.string().datetime().optional(),
  status: guestServerStatusSchema,
  addedAt: z.string().datetime(),
  /** 本机怎么对待这台（按对方 /api/meta 定）；还没问过时没有 */
  tier: remoteTierSchema.optional(),
  /** 还没看的 @ 你的条数（后台连接记的，只在内存里）；没连过时没有 */
  mentions: z.number().int().nonnegative().optional(),
  /**
   * 还没看的 @ 你在哪几个房间（和 mentions 一起算：按你在那边各房间的已读位置）：侧栏照它标 @。
   * 旧版本本机 Hive 没有，网页按条数和摘要估
   */
  mentionRooms: z.array(z.string().regex(ROOM_ID)).max(500).optional(),
  /** 这台的人 @ 你时推不推到你的飞书私聊：默认开，在设置里按服务器关 */
  pushMentions: z.boolean(),
});
export type GuestServer = z.infer<typeof guestServerSchema>;

export type GuestServersResponse = { servers: GuestServer[] };

/**
 * 一台对方服务器的房间、未读、@、状态变了（后台连接收到的）：本机 Hive 只推给本机房主页面，带这一台的全量。
 * 忘掉服务器照旧走 GET /api/local/guest-rooms，不发这个事件
 */
export const guestRoomsChangedEventSchema = z.object({
  type: z.literal("guest-rooms.changed"),
  server: guestServerSchema,
});
export type GuestRoomsChangedEvent = z.infer<typeof guestRoomsChangedEventSchema>;

/** 这台的人 @ 你时推不推到飞书私聊（PUT /api/local/guest-rooms/push-mentions，只给房主） */
export const guestRoomsPushMentionsRequestSchema = z.object({
  key: remoteKeySchema,
  enabled: z.boolean(),
});
export type GuestRoomsPushMentionsRequest = z.infer<typeof guestRoomsPushMentionsRequestSchema>;

/** 「加入别人的房间」面板粘贴链接后查一下：会把你带到哪儿（回 JoinInspectView，和桌面端的一样） */
export const guestRoomsInspectRequestSchema = z.object({ url: z.string().min(1).max(4096) });

/** 面板里点了「加入」 */
export const guestRoomsJoinRequestSchema = z.object({
  url: z.string().min(1).max(4096),
  username: z.string().max(64).optional(),
  agentName: z.string().max(64).optional(),
  exactRoom: z.boolean().optional(),
});
export type GuestRoomsJoinRequest = z.infer<typeof guestRoomsJoinRequestSchema>;

/** 对方是老版本、连不上：面板照原来的方式打开链接，同时把房间记进侧栏 */
export const guestRoomsRememberRequestSchema = z.object({ url: z.string().min(1).max(4096) });

/** 点开一个房间：要一个带交接码的地址（可选定位到某个子会话或打开全部/新建会话） */
export const guestRoomsOpenRequestSchema = z.object({
  origin: z.string().min(1).max(2048),
  roomId: z.string().regex(ROOM_ID),
  sessionId: z.string().regex(SESSION_ID).optional(),
  sessionAction: z.enum(["all", "create"]).optional(),
});
export type GuestRoomsOpenRequest = z.infer<typeof guestRoomsOpenRequestSchema>;

/**
 * 点开房间要打开的地址。handoff=true 时地址里带着交接码（60 秒内、只能用一次），对方页面换回身份后自己从地址里去掉；
 * false 是对方老版本、身份到期、连不上：照原来的地址打开，由对方页面自己认人
 */
export type GuestRoomsOpenResponse = { url: string; handoff: boolean };

/** 忘掉一台服务器：本机记的身份和房间都删掉，记一条已忘掉，桌面端同步时不再补回来 */
export const guestRoomsForgetRequestSchema = z.object({ origin: z.string().min(1).max(2048) });

/**
 * 桌面端把自己分区里的访客身份同步过来：
 * - fill：启动时补，本机 Hive 没有的（或记着的已经失效的）才补上，忘掉过的不补；
 * - joined：刚在桌面端加入：照桌面端的覆盖，忘掉的记录也去掉
 */
export const guestRoomsSyncRequestSchema = z.object({
  mode: z.enum(["fill", "joined"]),
  servers: z
    .array(
      z.object({
        origin: z.string().min(1).max(2048),
        token: z.string().regex(TOKEN),
        username: z.string().max(64).optional(),
      }),
    )
    .max(30),
});
export type GuestRoomsSyncRequest = z.infer<typeof guestRoomsSyncRequestSchema>;

/**
 * 同步完：本机 Hive 上忘掉过的服务器和忘掉的时间（桌面端在那之后没再打开过的也跟着忘掉）、
 * 现在记着访客身份的服务器（桌面端不用再读分区补给它）
 */
export type GuestRoomsSyncResponse = {
  forgotten: { origin: string; at: string }[];
  known: string[];
};

/* ---------- 对方那边：交接码 ---------- */

/** 访客凭访客令牌换一个一次性交接码（POST /api/guest-handoff） */
export type GuestHandoffResponse = { code: string; expiresAt: string };

/** 用交接码换回访客身份（POST /api/guest-handoff/redeem）；回的和兑换邀请一样是访客会话加 token */
export const guestHandoffRedeemRequestSchema = z.object({
  code: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
});
