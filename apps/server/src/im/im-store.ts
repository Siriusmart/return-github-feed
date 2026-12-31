import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  defaultImDeliveryLevel,
  type ImChannel,
  type ImConnection,
  type ImDeliveryLevel,
  type ImGroupLevel,
  type ImGroupMemberPolicy,
  type ImGroupStatus,
} from "@superhive/protocol";
import type { SecretBox } from "./secret-box.js";
import { USER_TARGET, type ImRich } from "./types.js";

/** 渠道私有的非机密配置，如飞书 appId、区域；机密部分加密后单独存放 */
export type ImConfig = Record<string, string>;

export type StoredConnection = Omit<ImConnection, "delivery"> & {
  /** 扫码人在 IM 平台上的 ID：只有这个人的消息会以房主身份进入房间 */
  ownerActorId: string;
  config: ImConfig;
  /** 房主最近发消息的会话：不是由 IM 发起、但 @ 房主的消息推到这里 */
  lastChatId?: string;
};

type ConnectionRow = {
  id: string;
  room_id: string;
  channel: ImChannel;
  owner_name: string;
  owner_actor_id: string;
  label: string;
  status: ImConnection["status"];
  detail: string | null;
  config: string;
  secret: string | null;
  created_at: string;
  last_inbound_at: string | null;
  last_chat_id: string | null;
  level: ImDeliveryLevel | null;
  filtered_count: number | null;
};

/**
 * 发送前复核：排队期间情况变了（问题已被回答、任务已恢复）就不再发过时的提醒。
 * question=这条提问仍在等人回答；invocation=调用仍是入队时的状态与执行次数。
 */
export type OutboxCheck =
  | { kind: "question"; messageId: string }
  | { kind: "invocation"; id: string; status: string; attempts: number };

type DeliveryRow = {
  id: string;
  connection_id: string;
  event_key: string;
  message_id: string | null;
  chat_id: string;
  reply_to_external_id: string | null;
  text: string;
  rich_json: string | null;
  attempts: number;
  batch: number;
  check_json: string | null;
  created_at: string;
  status: string;
  external_id: string | null;
  room_id: string | null;
  error: string | null;
  copy_of: string | null;
  sent_seq: number | null;
};

export type OutboxItem = {
  id: string;
  connectionId: string;
  /** 去重键：同一事件（同一条消息、同一调用的同一次状态）只推一次 */
  eventKey: string;
  /** 推送对应的房间消息；回复引用和「在 IM 里回答提问」靠它对上 */
  messageId?: string;
  /** 目标会话；以 user: 开头时表示发到这个人的私聊 */
  chatId: string;
  replyToExternalId?: string;
  /** 纯文本版本：不支持富消息的渠道、或卡片发送失败时用 */
  text: string;
  /** 富消息版本（飞书卡片） */
  rich?: ImRich;
  attempts: number;
  /** 合并推送：攒一段时间后与同一会话的其它合并项一起发 */
  batch?: boolean;
  check?: OutboxCheck;
  /**
   * 这条推送属于哪个房间（没有 messageId 的卡片用，如自动分配的提示）：
   * 引用回复它时消息进这个房间
   */
  roomId?: string;
  /**
   * 这是哪条推送的副本：等人处理的卡片被后面的消息冲上去了，人点「放到下面」时原样再发一张，
   * 记着原来那条（root）。副本和原卡片对应同一条提问 / 同一次调用，按钮、引用回复都认
   */
  copyOf?: string;
  createdAt?: string;
};

export type SentDelivery = OutboxItem & {
  status: string;
  externalId?: string;
  error?: string;
  /** 这个连接上第几次发出（发出时才有；比时间可靠：同一毫秒发出的也分得出先后） */
  sentSeq?: number;
};

/** 已发出的一条（只要排先后、数条数时用） */
export type SentMark = { chatId: string; externalId: string; sentSeq?: number; createdAt: string };

/** 消息与 IM 会话的对应关系：入站消息是「源头」，出站消息记下 IM 侧的消息 ID 供回复引用 */
export type ImLink = {
  messageId: string;
  connectionId: string;
  chatId: string;
  externalId?: string;
  /** in：发进房间、要派活的；out：推到 IM 的；passive：群里同步进房间、不派活的（只用来找回引用） */
  direction: "in" | "out" | "passive";
};

/** 一个群与房间的对应关系（每个连接的每个群一行） */
export type StoredGroup = {
  connectionId: string;
  chatId: string;
  name: string;
  roomId?: string;
  status: ImGroupStatus;
  level: ImGroupLevel;
  memberPolicy: ImGroupMemberPolicy;
  /** 群改名时同步房间名；syncedName 是上次同步写进房间的名字，房间名和它不一样了说明房主手动改过 */
  syncName: boolean;
  syncedName?: string;
  /** 同步群里全部消息（默认开）：没 @ 机器人的消息也记进房间 */
  syncAll: boolean;
  addedBy?: string;
  createdAt: string;
  updatedAt: string;
};

type GroupRow = {
  connection_id: string;
  chat_id: string;
  name: string;
  room_id: string | null;
  status: ImGroupStatus;
  level: ImGroupLevel;
  member_policy: ImGroupMemberPolicy;
  sync_name: number;
  synced_name: string | null;
  sync_all: number;
  added_by: string | null;
  created_at: string;
  updated_at: string;
};

function mapGroup(row: GroupRow): StoredGroup {
  return {
    connectionId: row.connection_id,
    chatId: row.chat_id,
    name: row.name,
    ...(row.room_id && row.status === "bound" ? { roomId: row.room_id } : {}),
    status: row.status,
    level: row.level,
    memberPolicy: row.member_policy,
    syncName: row.sync_name === 1,
    ...(row.synced_name ? { syncedName: row.synced_name } : {}),
    syncAll: row.sync_all !== 0,
    ...(row.added_by ? { addedBy: row.added_by } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type GroupMemberStatus = "pending" | "approved" | "denied";

export type ImAuditEntry = {
  id: string;
  connectionId: string;
  chatId?: string;
  actorId?: string;
  action: string;
  detail?: Record<string, string>;
  createdAt: string;
};

function mapConnection(row: ConnectionRow): StoredConnection {
  return {
    id: row.id,
    roomId: row.room_id,
    channel: row.channel,
    ownerName: row.owner_name,
    ownerActorId: row.owner_actor_id,
    label: row.label,
    status: row.status,
    ...(row.detail ? { detail: row.detail } : {}),
    // 没手动选过档位的按这个渠道的默认档算（0.9.5 及以前都是 mine，现在飞书是 all、个人微信还是 mine）
    level: row.level ?? defaultImDeliveryLevel(row.channel),
    createdAt: row.created_at,
    ...(row.last_inbound_at ? { lastInboundAt: row.last_inbound_at } : {}),
    ...(row.last_chat_id ? { lastChatId: row.last_chat_id } : {}),
    config: JSON.parse(row.config) as ImConfig,
  };
}

export function publicConnection(
  connection: StoredConnection,
  delivery: ImConnection["delivery"],
): ImConnection {
  return {
    level: connection.level,
    locale: connection.config.locale === "en" ? "en" : "zh-CN",
    // 没设过的（包括以前的连接）都是「所有房间」
    scope: connection.config.scope === "current" ? "current" : "all",
    crossRoomAll: connection.config.crossRoomAll === "true",
    // 没设过的（包括以前的连接）都是开
    autoRoute: connection.config.autoRoute !== "off",
    delivery,
    id: connection.id,
    roomId: connection.roomId,
    channel: connection.channel,
    ownerName: connection.ownerName,
    label: connection.label,
    status: connection.status,
    ...(connection.detail ? { detail: connection.detail } : {}),
    createdAt: connection.createdAt,
    ...(connection.lastInboundAt ? { lastInboundAt: connection.lastInboundAt } : {}),
  };
}

/**
 * 只为发一次留在库里的推送：别人房间里 @ 你的（ImHub.notifyOwnerRemoteMention）。正文是别人 Hive 上的聊天内容，
 * 本机不留：一离开待发（发出、跳过、放弃、丢弃）就清掉 text 和 rich_json，只留 event_key 去重；
 * 待发超过 TRANSIENT_PENDING_MAX_MS 的（飞书一直断着）不再补发，整行删掉（expireTransient）
 */
export const TRANSIENT_EVENT_PREFIX = "remote-mention:";
export const TRANSIENT_PENDING_MAX_MS = 60 * 60_000;
const TRANSIENT_ROW = `event_key GLOB '${TRANSIENT_EVENT_PREFIX}*'`;
const SCRUB_TRANSIENT = `text = CASE WHEN ${TRANSIENT_ROW} THEN '' ELSE text END, rich_json = CASE WHEN ${TRANSIENT_ROW} THEN NULL ELSE rich_json END`;

/** 每个连接 sent_seq 最大的那条推送（nextSentSeq 从它往上数，清理老记录时留着） */
const LATEST_SENT_SQL = `SELECT id FROM im_deliveries latest
  WHERE latest.sent_seq IS NOT NULL AND latest.sent_seq = (
    SELECT MAX(other.sent_seq) FROM im_deliveries other WHERE other.connection_id = latest.connection_id)`;

// d 为出站链接或投递。飞书私聊可以用用户 ID 或聊天 ID；群在入库前已登记，解绑后仍有记录。
const FEISHU_PRIVATE_SQL = `EXISTS (
    SELECT 1 FROM im_connections c WHERE c.id = d.connection_id AND c.channel = 'feishu')
  AND NOT EXISTS (
    SELECT 1 FROM im_groups g WHERE g.connection_id = d.connection_id AND g.chat_id = d.chat_id)`;

export class ImStore {
  constructor(
    private readonly db: Database.Database,
    private readonly box: SecretBox,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS im_connections (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        owner_actor_id TEXT NOT NULL,
        label TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        config TEXT NOT NULL,
        secret TEXT,
        created_at TEXT NOT NULL,
        last_inbound_at TEXT,
        last_chat_id TEXT
      );
      CREATE TABLE IF NOT EXISTS im_inbound (
        connection_id TEXT NOT NULL,
        external_id TEXT NOT NULL,
        received_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, external_id)
      );
      CREATE TABLE IF NOT EXISTS im_links (
        message_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        external_id TEXT,
        direction TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (message_id, connection_id)
      );
      CREATE INDEX IF NOT EXISTS im_links_external ON im_links(connection_id, external_id);
      CREATE TABLE IF NOT EXISTS im_outbox (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        reply_to_external_id TEXT,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (connection_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS im_deliveries (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        event_key TEXT NOT NULL,
        message_id TEXT,
        chat_id TEXT NOT NULL,
        reply_to_external_id TEXT,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at TEXT NOT NULL,
        batch INTEGER NOT NULL DEFAULT 0,
        check_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (connection_id, event_key)
      );
      CREATE INDEX IF NOT EXISTS im_deliveries_due ON im_deliveries(status, next_at);
      CREATE TABLE IF NOT EXISTS im_groups (
        connection_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        name TEXT NOT NULL,
        room_id TEXT,
        status TEXT NOT NULL,
        level TEXT NOT NULL DEFAULT 'tasks',
        member_policy TEXT NOT NULL DEFAULT 'approve',
        sync_name INTEGER NOT NULL DEFAULT 1,
        synced_name TEXT,
        sync_all INTEGER NOT NULL DEFAULT 1,
        added_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, chat_id)
      );
      CREATE INDEX IF NOT EXISTS im_groups_room ON im_groups(room_id, status);
      CREATE TABLE IF NOT EXISTS im_group_members (
        connection_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        open_id TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, chat_id, open_id)
      );
      CREATE TABLE IF NOT EXISTS im_guests (
        connection_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        open_id TEXT NOT NULL,
        username TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, room_id, open_id)
      );
      CREATE TABLE IF NOT EXISTS im_audit (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        chat_id TEXT,
        actor_id TEXT,
        action TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS im_audit_chat ON im_audit(connection_id, chat_id, created_at);
      CREATE TABLE IF NOT EXISTS im_kv (
        connection_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (connection_id, key)
      );
      CREATE TABLE IF NOT EXISTS im_external_rooms (
        connection_id TEXT NOT NULL,
        external_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, external_id)
      );
      CREATE INDEX IF NOT EXISTS im_external_rooms_age ON im_external_rooms(created_at);
    `);
    const inboundColumns = db.pragma("table_info(im_inbound)") as Array<{ name: string }>;
    if (!inboundColumns.some((column) => column.name === "merged_into"))
      db.exec("ALTER TABLE im_inbound ADD COLUMN merged_into TEXT");
    const externalColumns = db.pragma("table_info(im_external_rooms)") as Array<{ name: string }>;
    if (!externalColumns.some((column) => column.name === "session_id"))
      db.exec("ALTER TABLE im_external_rooms ADD COLUMN session_id TEXT");
    if (!externalColumns.some((column) => column.name === "input_id"))
      db.exec("ALTER TABLE im_external_rooms ADD COLUMN input_id TEXT");
    if (!externalColumns.some((column) => column.name === "message_id"))
      db.exec("ALTER TABLE im_external_rooms ADD COLUMN message_id TEXT");
    if (!externalColumns.some((column) => column.name === "source_kind"))
      db.exec("ALTER TABLE im_external_rooms ADD COLUMN source_kind TEXT");
    const deliveryColumns = db.pragma("table_info(im_deliveries)") as Array<{ name: string }>;
    if (!deliveryColumns.some((column) => column.name === "rich_json")) {
      db.exec("ALTER TABLE im_deliveries ADD COLUMN rich_json TEXT");
    }
    if (!deliveryColumns.some((column) => column.name === "room_id")) {
      // 没有 messageId 的卡片属于哪个房间：引用回复它时进那个房间
      db.exec("ALTER TABLE im_deliveries ADD COLUMN room_id TEXT");
    }
    if (!deliveryColumns.some((column) => column.name === "external_id")) {
      // 发出后平台给的消息 ID：卡片回调、原地更新卡片都靠它找回这条推送
      db.exec("ALTER TABLE im_deliveries ADD COLUMN external_id TEXT");
      db.exec(
        "CREATE INDEX IF NOT EXISTS im_deliveries_external ON im_deliveries(connection_id, external_id)",
      );
    }
    if (!deliveryColumns.some((column) => column.name === "copy_of")) {
      // 被冲上去的等人卡片重新发到下面：副本记着原来那条
      db.exec("ALTER TABLE im_deliveries ADD COLUMN copy_of TEXT");
    }
    if (!deliveryColumns.some((column) => column.name === "sent_seq")) {
      // 这个连接上第几次发出：判断一张卡片之后又发了几条。老数据没有，按入队时间排在新数据前面
      db.exec("ALTER TABLE im_deliveries ADD COLUMN sent_seq INTEGER");
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS im_deliveries_sent ON im_deliveries(connection_id, status, created_at);
      CREATE INDEX IF NOT EXISTS im_deliveries_seq ON im_deliveries(connection_id, sent_seq);
      CREATE INDEX IF NOT EXISTS im_deliveries_copy ON im_deliveries(connection_id, copy_of);
      -- 按保留设置删消息时找推这些消息的记录（forgetMessages），不用每批扫一遍整张表
      CREATE INDEX IF NOT EXISTS im_deliveries_message ON im_deliveries(message_id);
      CREATE INDEX IF NOT EXISTS im_deliveries_input ON im_deliveries(connection_id, reply_to_external_id)
        WHERE message_id IS NULL AND reply_to_external_id IS NOT NULL;
    `);
    const groupColumns = db.pragma("table_info(im_groups)") as Array<{ name: string }>;
    if (!groupColumns.some((column) => column.name === "sync_all")) {
      // 同步群里全部消息：默认开，老的群也一样（没申请到权限时照旧只收 @ 机器人的）
      db.exec("ALTER TABLE im_groups ADD COLUMN sync_all INTEGER NOT NULL DEFAULT 1");
    }
    const columns = db.pragma("table_info(im_connections)") as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "level")) {
      db.exec("ALTER TABLE im_connections ADD COLUMN level TEXT");
      db.exec("ALTER TABLE im_connections ADD COLUMN filtered_count INTEGER NOT NULL DEFAULT 0");
    }
    // 旧版发送队列（每条消息只能推一次）里还没发出的，迁到按事件去重的新队列
    db.exec(`
      INSERT OR IGNORE INTO im_deliveries(id, connection_id, event_key, message_id, chat_id, reply_to_external_id, text, status, attempts, next_at, created_at, updated_at)
      SELECT id, connection_id, 'msg:' || message_id, message_id, chat_id, reply_to_external_id, text, status, attempts, next_at, created_at, created_at
      FROM im_outbox WHERE status = 'pending';
      DELETE FROM im_outbox WHERE status = 'pending';
    `);
  }

  /* ---------- 连接 ---------- */

  createConnection(input: {
    roomId: string;
    channel: ImChannel;
    ownerName: string;
    ownerActorId: string;
    label: string;
    config: ImConfig;
    secret: string;
    id?: string;
  }): StoredConnection {
    const id = input.id ?? randomUUID();
    this.db
      .prepare(
        `INSERT INTO im_connections(id, room_id, channel, owner_name, owner_actor_id, label, status, config, secret, created_at)
         VALUES(?, ?, ?, ?, ?, ?, 'connecting', ?, ?, ?)`,
      )
      .run(
        id,
        input.roomId,
        input.channel,
        input.ownerName,
        input.ownerActorId,
        input.label,
        JSON.stringify(input.config),
        this.box.seal(input.secret),
        new Date().toISOString(),
      );
    return this.getConnection(id)!;
  }

  getConnection(id: string): StoredConnection | undefined {
    const row = this.db.prepare("SELECT * FROM im_connections WHERE id = ?").get(id) as
      ConnectionRow | undefined;
    return row ? mapConnection(row) : undefined;
  }

  listConnections(roomId?: string): StoredConnection[] {
    const rows = (
      roomId
        ? this.db
            .prepare("SELECT * FROM im_connections WHERE room_id = ? ORDER BY created_at")
            .all(roomId)
        : this.db.prepare("SELECT * FROM im_connections ORDER BY created_at").all()
    ) as ConnectionRow[];
    return rows.map(mapConnection);
  }

  /** 同一个飞书应用 / 微信账号只保留一条连接：平台每条事件只投给一个长连接客户端 */
  findByIdentity(channel: ImChannel, key: string, value: string): StoredConnection | undefined {
    return this.listConnections().find(
      (connection) => connection.channel === channel && connection.config[key] === value,
    );
  }

  secretOf(id: string): string | undefined {
    const row = this.db.prepare("SELECT secret FROM im_connections WHERE id = ?").get(id) as
      { secret: string | null } | undefined;
    return row?.secret ? this.box.open(row.secret) : undefined;
  }

  updateSecret(id: string, secret: string): void {
    this.db
      .prepare("UPDATE im_connections SET secret = ? WHERE id = ?")
      .run(this.box.seal(secret), id);
  }

  setStatus(
    id: string,
    status: ImConnection["status"],
    detail?: string,
  ): StoredConnection | undefined {
    this.db
      .prepare("UPDATE im_connections SET status = ?, detail = ? WHERE id = ?")
      .run(status, detail ?? null, id);
    return this.getConnection(id);
  }

  update(
    id: string,
    patch: { roomId?: string; label?: string; ownerName?: string; config?: ImConfig },
  ): StoredConnection | undefined {
    const current = this.getConnection(id);
    if (!current) return undefined;
    this.db
      .prepare(
        "UPDATE im_connections SET room_id = ?, label = ?, owner_name = ?, config = ? WHERE id = ?",
      )
      .run(
        patch.roomId ?? current.roomId,
        patch.label ?? current.label,
        patch.ownerName ?? current.ownerName,
        JSON.stringify(patch.config ?? current.config),
        id,
      );
    return this.getConnection(id);
  }

  touchInbound(id: string, chatId: string): void {
    this.db
      .prepare("UPDATE im_connections SET last_inbound_at = ?, last_chat_id = ? WHERE id = ?")
      .run(new Date().toISOString(), chatId, id);
  }

  /** 断开：删除连接、凭据及其 SDK 状态；已经发进房间的消息保留 */
  deleteConnection(id: string): void {
    const run = this.db.transaction(() => {
      this.db.prepare("DELETE FROM im_connections WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM im_kv WHERE connection_id = ?").run(id);
      this.db.prepare("DELETE FROM im_outbox WHERE connection_id = ?").run(id);
      this.db.prepare("DELETE FROM im_deliveries WHERE connection_id = ?").run(id);
      this.db.prepare("DELETE FROM im_inbound WHERE connection_id = ?").run(id);
      this.db.prepare("DELETE FROM im_external_rooms WHERE connection_id = ?").run(id);
      // 群绑定跟着连接走：断开就不再有入口；房间、消息、访客成员保留
      this.db.prepare("DELETE FROM im_groups WHERE connection_id = ?").run(id);
      this.db.prepare("DELETE FROM im_group_members WHERE connection_id = ?").run(id);
    });
    run();
  }

  /* ---------- 入站去重 ---------- */

  /** 第一次见到这条 IM 消息时返回 true；平台重推的同一条消息返回 false */
  claimInbound(connectionId: string, externalId: string, mergedInto?: string): boolean {
    const result = this.db
      .prepare(
        "INSERT OR IGNORE INTO im_inbound(connection_id, external_id, received_at, merged_into) VALUES(?, ?, ?, ?)",
      )
      .run(connectionId, externalId, new Date().toISOString(), mergedInto ?? null);
    return result.changes === 1;
  }

  /** 入站去重已经登记，但尚未选定去处、附件仍在下载或投递失败时，不一定有 im_links。 */
  inboundId(connectionId: string, externalId: string): string | undefined {
    return this.db
      .prepare(
        "SELECT COALESCE(merged_into,external_id) FROM im_inbound WHERE connection_id = ? AND external_id = ?",
      )
      .pluck()
      .get(connectionId, externalId) as string | undefined;
  }

  /* ---------- 消息与会话的对应 ---------- */

  link(link: ImLink): void {
    this.db
      .prepare(
        `INSERT INTO im_links(message_id, connection_id, chat_id, external_id, direction, created_at)
         VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(message_id, connection_id) DO UPDATE SET external_id = COALESCE(excluded.external_id, im_links.external_id)`,
      )
      .run(
        link.messageId,
        link.connectionId,
        link.chatId,
        link.externalId ?? null,
        link.direction,
        new Date().toISOString(),
      );
  }

  linksOf(messageId: string): ImLink[] {
    const rows = this.db
      .prepare("SELECT * FROM im_links WHERE message_id = ?")
      .all(messageId) as Array<{
      message_id: string;
      connection_id: string;
      chat_id: string;
      external_id: string | null;
      direction: ImLink["direction"];
    }>;
    return rows.map((row) => ({
      messageId: row.message_id,
      connectionId: row.connection_id,
      chatId: row.chat_id,
      ...(row.external_id ? { externalId: row.external_id } : {}),
      direction: row.direction,
    }));
  }

  /** 私聊原件、转发附言及回执要属于同一聊天。主动推送也可以使用房主的用户 ID。 */
  belongsToOtherChat(connection: StoredConnection, externalId: string, chatId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM im_links
           WHERE connection_id = @connectionId AND chat_id != @chatId
             AND (direction != 'out' OR chat_id != @owner)
             AND external_id IN (@externalId,
               (SELECT merged_into FROM im_inbound WHERE connection_id = @connectionId AND external_id = @externalId),
               (SELECT input_id FROM im_external_rooms WHERE connection_id = @connectionId AND external_id = @externalId))
           UNION ALL
           SELECT 1 FROM im_deliveries
           WHERE connection_id = @connectionId AND external_id = @externalId AND chat_id NOT IN (@chatId, @owner)
           LIMIT 1`,
        )
        .get({
          connectionId: connection.id,
          externalId,
          chatId,
          owner: USER_TARGET + connection.ownerActorId,
        }),
    );
  }

  /** 推出去的、发进来要派活的那条（不含被动同步进来的群消息：回复它们不算冲着机器人） */
  messageForExternal(connectionId: string, externalId: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT message_id FROM im_links WHERE connection_id = ? AND external_id = ? AND direction != 'passive'",
      )
      .get(connectionId, externalId) as { message_id: string } | undefined;
    return row?.message_id ?? this.copyMessage(connectionId, externalId);
  }

  /** 这条 IM 消息在房间里对应哪条，被动同步进来的也算（回复它时引用房间里那条） */
  roomMessageForExternal(connectionId: string, externalId: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT message_id FROM im_links WHERE connection_id = ? AND external_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(connectionId, externalId) as { message_id: string } | undefined;
    return row?.message_id ?? this.copyMessage(connectionId, externalId);
  }

  /**
   * 重新发到下面的副本对应哪条房间消息：im_links 一条消息只记一个平台 ID（原卡片的），
   * 副本的在推送记录里，按钮、引用回复副本都要找得回那条提问
   */
  private copyMessage(connectionId: string, externalId: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT message_id FROM im_deliveries WHERE connection_id = ? AND external_id = ? AND copy_of IS NOT NULL AND message_id IS NOT NULL LIMIT 1",
      )
      .get(connectionId, externalId) as { message_id: string } | undefined;
    return row?.message_id;
  }

  /**
   * 提问卡片又发了一张到下面：这个会话里「最近一条提问」改认它（没引用、只回字母时按最近的那条作答）。
   * 平台 ID 仍是原卡片的，副本的由推送记录找回
   */
  touchLink(messageId: string, connectionId: string): void {
    this.db
      .prepare(
        "UPDATE im_links SET created_at = ? WHERE message_id = ? AND connection_id = ? AND direction = 'out'",
      )
      .run(new Date().toISOString(), messageId, connectionId);
  }

  /** 这个会话最近收到的、仍可能在等回答的提问（按推送时间倒序） */
  recentOutboundMessages(connectionId: string, chatId: string, limit: number): string[] {
    const rows = this.db
      .prepare(
        "SELECT message_id FROM im_links WHERE connection_id = ? AND chat_id = ? AND direction = 'out' ORDER BY created_at DESC LIMIT ?",
      )
      .all(connectionId, chatId, limit) as Array<{ message_id: string }>;
    return rows.map((row) => row.message_id);
  }

  /** 回复路由不再认这条：消息改投到了别的房间，IM 里那条以后对应新房间里的消息 */
  unlink(messageId: string, connectionId: string): void {
    this.db
      .prepare("DELETE FROM im_links WHERE message_id = ? AND connection_id = ?")
      .run(messageId, connectionId);
  }

  /**
   * 记录文字回执、随卡转发的文件和没有消息链接的推送。只有回执可以单凭房间和会话定位。
   * 一般保留 30 天。合并卡还有原件时保留缺段标记，避免把剩下的段落误认成整张卡。
   */
  noteExternalRoom(
    connectionId: string,
    externalId: string,
    roomId: string,
    sessionId?: string,
    source?: { inputId: string } | { messageId: string } | { delivery: true },
  ): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO im_external_rooms(connection_id, external_id, room_id, session_id, input_id, message_id, source_kind, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(connection_id, external_id) DO UPDATE SET room_id = excluded.room_id, session_id = excluded.session_id, input_id = excluded.input_id, message_id = excluded.message_id, source_kind = excluded.source_kind, created_at = excluded.created_at`,
      )
      .run(
        connectionId,
        externalId,
        roomId,
        sessionId ?? null,
        source && "inputId" in source ? source.inputId : null,
        source && "messageId" in source ? source.messageId : null,
        source && "delivery" in source ? "delivery" : "receipt",
        new Date(now).toISOString(),
      );
    this.db
      .prepare(
        `DELETE FROM im_external_rooms WHERE created_at < ? AND (
           source_kind IN ('receipt', 'delivery') OR NOT EXISTS (
             SELECT 1 FROM im_links l WHERE l.connection_id = im_external_rooms.connection_id
               AND l.external_id = im_external_rooms.external_id AND l.direction = 'out'))`,
      )
      .run(new Date(now - 30 * 24 * 60 * 60_000).toISOString());
  }

  externalRoom(connectionId: string, externalId: string): string | undefined {
    return this.externalRoute(connectionId, externalId)?.roomId;
  }

  externalRoute(connectionId: string, externalId: string) {
    const row = this.db
      .prepare(
        "SELECT room_id, session_id, input_id, message_id, source_kind FROM im_external_rooms WHERE connection_id = ? AND external_id = ?",
      )
      .get(connectionId, externalId) as
      | {
          room_id: string;
          session_id: string | null;
          input_id: string | null;
          message_id: string | null;
          source_kind: string | null;
        }
      | undefined;
    return (
      row && {
        roomId: row.room_id,
        sessionId: row.session_id ?? "main",
        ...(row.input_id ? { inputId: row.input_id } : {}),
        ...(row.message_id ? { messageId: row.message_id } : {}),
        ...(row.source_kind === "pruned" ? { pruned: true } : {}),
        // 旧版清理后的子会话记录也只剩去处，无法和旧切换回执区分。需要投递记录佐证。
        ...(row.source_kind === "delivery" ||
        (!row.source_kind && row.session_id && !row.input_id && !row.message_id)
          ? { needsDelivery: true }
          : {}),
      }
    );
  }

  /** 一张合并卡可能横跨多条会话。旧库清理过部分链接时，末次投递仍可能留有缺失的段落。 */
  linkedMessageIds(connectionId: string, externalId: string): string[] {
    return this.db
      .prepare(
        `SELECT message_id FROM im_links WHERE connection_id = ? AND external_id = ? AND direction != 'passive'
         UNION
         SELECT message_id FROM im_deliveries WHERE connection_id = ? AND external_id = ? AND message_id IS NOT NULL`,
      )
      .pluck()
      .all(connectionId, externalId, connectionId, externalId) as string[];
  }

  /** 最近发到这些会话的推送（新的在前）：智能分配看「接着哪条推送在说」 */
  recentSent(
    connectionId: string,
    chatIds: string[],
    since: number,
    limit: number,
  ): SentDelivery[] {
    if (!chatIds.length) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM im_deliveries WHERE connection_id = ? AND status = 'sent' AND updated_at >= ?
           AND chat_id IN (${chatIds.map(() => "?").join(", ")})
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(connectionId, new Date(since).toISOString(), ...chatIds, limit) as DeliveryRow[];
    return rows.map((row) => this.mapDelivery(row));
  }

  /* ---------- 出站队列 ---------- */

  setLevel(id: string, level: ImDeliveryLevel): void {
    this.db.prepare("UPDATE im_connections SET level = ? WHERE id = ?").run(level, id);
  }

  countFiltered(id: string): void {
    this.db
      .prepare(
        "UPDATE im_connections SET filtered_count = COALESCE(filtered_count, 0) + 1 WHERE id = ?",
      )
      .run(id);
  }

  /** 入队；同一事件已经入过队（不论是否发出）返回 false */
  enqueue(item: Omit<OutboxItem, "id" | "attempts" | "createdAt">): boolean {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO im_deliveries(id, connection_id, event_key, message_id, chat_id, reply_to_external_id, text, rich_json, status, attempts, next_at, batch, check_json, room_id, copy_of, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        item.connectionId,
        item.eventKey,
        item.messageId ?? null,
        item.chatId,
        item.replyToExternalId ?? null,
        item.text,
        item.rich ? JSON.stringify(item.rich) : null,
        now,
        item.batch ? 1 : 0,
        item.check ? JSON.stringify(item.check) : null,
        item.roomId ?? null,
        item.copyOf ?? null,
        now,
        now,
      );
    return result.changes === 1;
  }

  duePending(now: number, limit = 50): OutboxItem[] {
    return this.pendingRows(
      "SELECT * FROM im_deliveries WHERE status = 'pending' AND next_at <= ? ORDER BY created_at, rowid LIMIT ?",
      new Date(now).toISOString(),
      limit,
    );
  }

  /** 一个连接所有待发的推送（不看到点时间）：暂停推送后补发用 */
  pendingFor(connectionId: string): OutboxItem[] {
    return this.pendingRows(
      "SELECT * FROM im_deliveries WHERE status = 'pending' AND connection_id = ? ORDER BY created_at, rowid",
      connectionId,
    );
  }

  /** 把一个连接待发的推送推迟到 until（暂停推送期间不占发送队列） */
  postponePending(connectionId: string, until: number): void {
    this.db
      .prepare(
        "UPDATE im_deliveries SET next_at = ? WHERE connection_id = ? AND status = 'pending'",
      )
      .run(new Date(until).toISOString(), connectionId);
  }

  private pendingRows(sql: string, ...params: Array<string | number>): OutboxItem[] {
    const rows = this.db.prepare(sql).all(...params) as Array<{
      id: string;
      connection_id: string;
      event_key: string;
      message_id: string | null;
      chat_id: string;
      reply_to_external_id: string | null;
      text: string;
      rich_json: string | null;
      attempts: number;
      batch: number;
      check_json: string | null;
      room_id: string | null;
      copy_of: string | null;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      connectionId: row.connection_id,
      eventKey: row.event_key,
      ...(row.message_id ? { messageId: row.message_id } : {}),
      chatId: row.chat_id,
      ...(row.reply_to_external_id ? { replyToExternalId: row.reply_to_external_id } : {}),
      text: row.text,
      ...(row.rich_json ? { rich: JSON.parse(row.rich_json) as ImRich } : {}),
      attempts: row.attempts,
      ...(row.batch ? { batch: true } : {}),
      ...(row.check_json ? { check: JSON.parse(row.check_json) as OutboxCheck } : {}),
      ...(row.room_id ? { roomId: row.room_id } : {}),
      ...(row.copy_of ? { copyOf: row.copy_of } : {}),
      createdAt: row.created_at,
    }));
  }

  /** sentSeq：这一次发出排第几（nextSentSeq 取的；同一张合并卡片里的几条用同一个） */
  markSent(id: string, externalId?: string, sentSeq?: number): void {
    this.db
      .prepare(
        `UPDATE im_deliveries SET status = 'sent', error = NULL, external_id = COALESCE(?, external_id), sent_seq = COALESCE(?, sent_seq), updated_at = ?, ${SCRUB_TRANSIENT} WHERE id = ?`,
      )
      .run(externalId ?? null, sentSeq ?? null, new Date().toISOString(), id);
  }

  /** 这个连接下一次发出的序号 */
  nextSentSeq(connectionId: string): number {
    const row = this.db
      .prepare("SELECT MAX(sent_seq) AS seq FROM im_deliveries WHERE connection_id = ?")
      .get(connectionId) as { seq: number | null };
    return (row.seq ?? 0) + 1;
  }

  private mapDelivery(row: DeliveryRow): SentDelivery {
    return {
      id: row.id,
      connectionId: row.connection_id,
      eventKey: row.event_key,
      ...(row.message_id ? { messageId: row.message_id } : {}),
      chatId: row.chat_id,
      ...(row.reply_to_external_id ? { replyToExternalId: row.reply_to_external_id } : {}),
      text: row.text,
      ...(row.rich_json ? { rich: JSON.parse(row.rich_json) as ImRich } : {}),
      attempts: row.attempts,
      ...(row.batch ? { batch: true } : {}),
      ...(row.check_json ? { check: JSON.parse(row.check_json) as OutboxCheck } : {}),
      ...(row.room_id ? { roomId: row.room_id } : {}),
      ...(row.copy_of ? { copyOf: row.copy_of } : {}),
      createdAt: row.created_at,
      status: row.status,
      ...(row.external_id ? { externalId: row.external_id } : {}),
      ...(row.error ? { error: row.error } : {}),
      ...(row.sent_seq != null ? { sentSeq: row.sent_seq } : {}),
    };
  }

  deliveryById(id: string): SentDelivery | undefined {
    const row = this.db.prepare("SELECT * FROM im_deliveries WHERE id = ?").get(id) as
      DeliveryRow | undefined;
    return row ? this.mapDelivery(row) : undefined;
  }

  /**
   * 带复核条件的卡片（提问、调用提醒）：已发出的，和还没发出的副本。since 之前入队的不看。
   * 中枢据此找出还停着等人、又被后面的消息冲上去的卡片
   */
  waitingCards(connectionId: string, since: string): SentDelivery[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM im_deliveries WHERE connection_id = ? AND status IN ('sent', 'pending') AND created_at >= ?
           AND check_json IS NOT NULL
           AND ((status = 'sent' AND external_id IS NOT NULL) OR (status = 'pending' AND copy_of IS NOT NULL))
         ORDER BY created_at DESC, rowid DESC LIMIT 500`,
      )
      .all(connectionId, since) as DeliveryRow[];
    return rows.reverse().map((row) => this.mapDelivery(row));
  }

  /** since 之后入队、已经发出的（只取会话、平台 ID 和先后）：数一张卡片之后又发了几条 */
  sentMarks(connectionId: string, since: string): SentMark[] {
    const rows = this.db
      .prepare(
        `SELECT chat_id, external_id, sent_seq, created_at FROM im_deliveries
         WHERE connection_id = ? AND status = 'sent' AND created_at >= ? AND external_id IS NOT NULL`,
      )
      .all(connectionId, since) as Array<{
      chat_id: string;
      external_id: string;
      sent_seq: number | null;
      created_at: string;
    }>;
    return rows.map((row) => ({
      chatId: row.chat_id,
      externalId: row.external_id,
      ...(row.sent_seq != null ? { sentSeq: row.sent_seq } : {}),
      createdAt: row.created_at,
    }));
  }

  /** 一张卡片和它重新发到下面的副本里已经发出的（root 是原来那条推送的 ID） */
  sentCopies(connectionId: string, rootId: string): SentDelivery[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM im_deliveries WHERE connection_id = ? AND (id = ? OR copy_of = ?)
           AND status = 'sent' AND external_id IS NOT NULL`,
      )
      .all(connectionId, rootId, rootId) as DeliveryRow[];
    return rows.map((row) => this.mapDelivery(row));
  }

  /** 推这条房间消息的、已经发出的卡片（原卡片、副本，群里的也在内） */
  sentForMessage(connectionId: string, messageId: string): SentDelivery[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM im_deliveries WHERE connection_id = ? AND message_id = ?
           AND status = 'sent' AND external_id IS NOT NULL AND rich_json IS NOT NULL`,
      )
      .all(connectionId, messageId) as DeliveryRow[];
    return rows.map((row) => this.mapDelivery(row));
  }

  /** 这张卡片上不止一条推送（合并推送）：不能把整张卡片换成其中一条 */
  sharedExternal(connectionId: string, externalId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM im_deliveries WHERE connection_id = ? AND external_id = ?",
      )
      .get(connectionId, externalId) as { count: number };
    return row.count > 1;
  }

  /** 按平台消息 ID 找回推送（卡片回调时用） */
  deliveryByExternal(connectionId: string, externalId: string): SentDelivery | undefined {
    const row = this.db
      .prepare("SELECT * FROM im_deliveries WHERE connection_id = ? AND external_id = ?")
      .get(connectionId, externalId) as DeliveryRow | undefined;
    return row ? this.mapDelivery(row) : undefined;
  }

  deliveryByKey(connectionId: string, eventKey: string): SentDelivery | undefined {
    const row = this.db
      .prepare("SELECT * FROM im_deliveries WHERE connection_id = ? AND event_key = ?")
      .get(connectionId, eventKey) as DeliveryRow | undefined;
    return row ? this.mapDelivery(row) : undefined;
  }

  /** 已发出、带卡片的调用提醒（调用状态再变时把卡片改成已处理） */
  sentInvocationNotices(connectionId: string, invocationId: string): SentDelivery[] {
    // 前缀用区间查：LIKE 带参数用不上 (connection_id, event_key) 的唯一索引，会把这个连接推过的几千条
    // 整行扫一遍，每次调用状态变化都在主线程上卡几十到几百毫秒。「;」是「:」的下一个字符
    const rows = this.db
      .prepare(
        `SELECT * FROM im_deliveries WHERE connection_id = ? AND event_key >= ? AND event_key < ?
           AND status = 'sent' AND external_id IS NOT NULL AND rich_json IS NOT NULL`,
      )
      .all(connectionId, `inv:${invocationId}:`, `inv:${invocationId};`) as DeliveryRow[];
    return rows.map((row) => this.mapDelivery(row));
  }

  /** 换掉一条推送的卡片内容（还没发出的发新内容；已发出的由调用方原地更新） */
  setRich(id: string, rich: ImRich, text?: string): void {
    this.db
      .prepare(
        "UPDATE im_deliveries SET rich_json = ?, text = COALESCE(?, text), updated_at = ? WHERE id = ?",
      )
      .run(JSON.stringify(rich), text ?? null, new Date().toISOString(), id);
  }

  /** 找出与同一条私聊输入有关的旧进度卡、自动分房提示和已处理的选择卡。 */
  cardsForInput(connectionId: string, inputId: string): SentDelivery[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM im_deliveries WHERE connection_id = ? AND reply_to_external_id = ? AND message_id IS NULL AND status IN ('pending', 'sent')",
      )
      .all(connectionId, inputId) as DeliveryRow[];
    return rows.map((row) => this.mapDelivery(row));
  }

  /** 改投后卡片、原输入共用同一条入站关联。同步替换老卡的短期去向，不能留下旧房间。 */
  setRouteResult(card: SentDelivery, inputId: string, rich: ImRich): void {
    this.db
      .prepare(
        "UPDATE im_deliveries SET reply_to_external_id = ?, room_id = ?, rich_json = ?, text = ?, updated_at = ? WHERE id = ?",
      )
      .run(
        inputId,
        rich.source?.roomId ?? null,
        JSON.stringify(rich),
        rich.summary,
        new Date().toISOString(),
        card.id,
      );
    if (card.externalId) {
      this.db
        .prepare("DELETE FROM im_external_rooms WHERE connection_id = ? AND external_id = ?")
        .run(card.connectionId, card.externalId);
    }
  }

  /** 还没发出的合并项改为立即发送（它其实是交给房主的最终结果） */
  promote(connectionId: string, eventKey: string): void {
    this.db
      .prepare(
        "UPDATE im_deliveries SET batch = 0 WHERE connection_id = ? AND event_key = ? AND status = 'pending'",
      )
      .run(connectionId, eventKey);
  }

  /**
   * 马上发一次：不合并、不等退避，次数从头算；没发出、失败、被跳过的都重新排上。
   * Agent 照房主要求发进群（hive_message_send toImGroup）时用，已经发出的不动
   */
  sendNow(id: string, now: number): void {
    this.db
      .prepare(
        `UPDATE im_deliveries SET status = 'pending', batch = 0, attempts = 0, next_at = ?, error = NULL, updated_at = ?
         WHERE id = ? AND status <> 'sent'`,
      )
      .run(new Date(now).toISOString(), new Date().toISOString(), id);
  }

  /** 发送前复核发现已经过时：不发，也不算失败 */
  markSkipped(id: string): void {
    this.db
      .prepare(
        `UPDATE im_deliveries SET status = 'skipped', updated_at = ?, ${SCRUB_TRANSIENT} WHERE id = ?`,
      )
      .run(new Date().toISOString(), id);
  }

  markRetry(id: string, attempts: number, nextAt: number, error: string, giveUp: boolean): void {
    this.db
      .prepare(
        `UPDATE im_deliveries SET status = ?, attempts = ?, next_at = ?, error = ?, updated_at = ?${giveUp ? `, ${SCRUB_TRANSIENT}` : ""} WHERE id = ?`,
      )
      .run(
        giveUp ? "failed" : "pending",
        attempts,
        new Date(nextAt).toISOString(),
        error.slice(0, 500),
        new Date().toISOString(),
        id,
      );
  }

  /** 暂停时丢弃还没发出的：恢复后不补发暂停期间攒下的旧消息 */
  dropPending(connectionId: string): void {
    this.db
      .prepare(
        `UPDATE im_deliveries SET status = 'dropped', updated_at = ?, ${SCRUB_TRANSIENT} WHERE connection_id = ? AND status = 'pending'`,
      )
      .run(new Date().toISOString(), connectionId);
  }

  /**
   * 只为发一次的推送里，event_key 以 prefix 开头、还在待发的（某台别人的 Hive 忘掉了、身份结束了）：
   * 整行删掉，不再发出去。返回删了几条
   */
  dropTransient(prefix: string): number {
    if (!prefix.startsWith(TRANSIENT_EVENT_PREFIX)) return 0;
    return this.db
      .prepare(`DELETE FROM im_deliveries WHERE status = 'pending' AND substr(event_key, 1, ?) = ?`)
      .run(prefix.length, prefix).changes;
  }

  /** 只为发一次的推送（见 TRANSIENT_EVENT_PREFIX）待发太久的：不再补发，整行删掉。返回删了几条 */
  expireTransient(now: number): number {
    return this.db
      .prepare(
        `DELETE FROM im_deliveries WHERE status = 'pending' AND ${TRANSIENT_ROW} AND created_at < ?`,
      )
      .run(new Date(now - TRANSIENT_PENDING_MAX_MS).toISOString()).changes;
  }

  deliveryStats(connectionId: string): ImConnection["delivery"] {
    const last = this.db
      .prepare(
        `SELECT status, attempts, error, updated_at FROM im_deliveries
         WHERE connection_id = ? AND (status IN ('sent', 'failed') OR (status = 'pending' AND attempts > 0))
         ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
      )
      .get(connectionId) as
      { status: string; attempts: number; error: string | null; updated_at: string } | undefined;
    const pending = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM im_deliveries WHERE connection_id = ? AND status = 'pending'",
      )
      .get(connectionId) as { count: number };
    const filtered = this.db
      .prepare("SELECT COALESCE(filtered_count, 0) AS count FROM im_connections WHERE id = ?")
      .get(connectionId) as { count: number } | undefined;
    const sent = this.db
      .prepare(
        "SELECT MAX(updated_at) AS at FROM im_deliveries WHERE connection_id = ? AND status = 'sent'",
      )
      .get(connectionId) as { at: string | null };
    return {
      ...(sent.at ? { lastSentAt: sent.at } : {}),
      ...(last
        ? {
            lastAt: last.updated_at,
            lastStatus:
              last.status === "sent" ? "sent" : last.status === "failed" ? "failed" : "retrying",
            ...(last.status !== "sent" && last.error ? { lastError: last.error } : {}),
          }
        : {}),
      pending: pending.count,
      filtered: filtered?.count ?? 0,
    } as ImConnection["delivery"];
  }

  /* ---------- 群与房间 ---------- */

  getGroup(connectionId: string, chatId: string): StoredGroup | undefined {
    const row = this.db
      .prepare("SELECT * FROM im_groups WHERE connection_id = ? AND chat_id = ?")
      .get(connectionId, chatId) as GroupRow | undefined;
    return row ? mapGroup(row) : undefined;
  }

  /** 登记一个群（已有就只更新群名、状态和拉人者）；返回最新记录 */
  upsertGroup(input: {
    connectionId: string;
    chatId: string;
    name: string;
    status: ImGroupStatus;
    roomId?: string | null;
    addedBy?: string;
    syncedName?: string;
  }): StoredGroup {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO im_groups(connection_id, chat_id, name, room_id, status, added_by, synced_name, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(connection_id, chat_id) DO UPDATE SET
           name = excluded.name,
           status = excluded.status,
           room_id = CASE WHEN ? THEN excluded.room_id ELSE im_groups.room_id END,
           added_by = COALESCE(excluded.added_by, im_groups.added_by),
           synced_name = COALESCE(excluded.synced_name, im_groups.synced_name),
           updated_at = excluded.updated_at`,
      )
      .run(
        input.connectionId,
        input.chatId,
        input.name,
        input.roomId ?? null,
        input.status,
        input.addedBy ?? null,
        input.syncedName ?? null,
        now,
        now,
        input.roomId !== undefined ? 1 : 0,
      );
    return this.getGroup(input.connectionId, input.chatId)!;
  }

  updateGroup(
    connectionId: string,
    chatId: string,
    patch: {
      name?: string;
      level?: ImGroupLevel;
      memberPolicy?: ImGroupMemberPolicy;
      syncName?: boolean;
      syncedName?: string;
      syncAll?: boolean;
    },
  ): StoredGroup | undefined {
    const current = this.getGroup(connectionId, chatId);
    if (!current) return undefined;
    this.db
      .prepare(
        `UPDATE im_groups SET name = ?, level = ?, member_policy = ?, sync_name = ?, synced_name = ?, sync_all = ?, updated_at = ?
         WHERE connection_id = ? AND chat_id = ?`,
      )
      .run(
        patch.name ?? current.name,
        patch.level ?? current.level,
        patch.memberPolicy ?? current.memberPolicy,
        (patch.syncName ?? current.syncName) ? 1 : 0,
        patch.syncedName ?? current.syncedName ?? null,
        (patch.syncAll ?? current.syncAll) ? 1 : 0,
        new Date().toISOString(),
        connectionId,
        chatId,
      );
    return this.getGroup(connectionId, chatId);
  }

  /**
   * 删除房间：IM 里指向这个房间的记录一起删——推送队列和推送记录（引用回复旧卡片不会再进这个房间）、
   * 房间消息和 IM 消息的对应、不经推送队列发出的消息属于哪个房间、IM 访客身份；群还指着它的清掉房间
   * （绑定着的改成已解绑）。放在删除房间的事务里、删消息之前调
   */
  deleteRoom(roomId: string): void {
    const inRoom = "SELECT id FROM messages WHERE room_id = ?";
    this.db.prepare(`DELETE FROM im_links WHERE message_id IN (${inRoom})`).run(roomId);
    this.db.prepare(`DELETE FROM im_outbox WHERE message_id IN (${inRoom})`).run(roomId);
    this.db
      .prepare(`DELETE FROM im_deliveries WHERE room_id = ? OR message_id IN (${inRoom})`)
      .run(roomId, roomId);
    this.db.prepare("DELETE FROM im_external_rooms WHERE room_id = ?").run(roomId);
    this.db.prepare("DELETE FROM im_guests WHERE room_id = ?").run(roomId);
    this.db
      .prepare(
        `UPDATE im_groups SET room_id = NULL, updated_at = ?,
           status = CASE WHEN status = 'bound' THEN 'unbound' ELSE status END
         WHERE room_id = ?`,
      )
      .run(new Date().toISOString(), roomId);
  }

  /**
   * 按保留设置删了这些房间消息：IM 里对应它们的记录一起删——消息和 IM 消息的对应、推这些消息的老推送记录
   * （还没发出的留着，每个连接序号最大的那条也留着，见 pruneDeliveries）。放在删消息的事务里调
   */
  forgetMessages(messageIds: string[]): void {
    if (!messageIds.length) return;
    const list = messageIds.map(() => "?").join(", ");
    // 清理整卡或其中一段都要标记。只写失效状态和去处，不保存原文、作者或已删段落的 ID。
    // 最后一段清理时重新计算保留时间。飞书私聊的主对话也可能有合并卡。
    for (const table of ["im_links", "im_deliveries"]) {
      this.db
        .prepare(
          `INSERT INTO im_external_rooms(connection_id, external_id, room_id, session_id, source_kind, created_at)
         SELECT d.connection_id, d.external_id, m.room_id, m.session_id, 'pruned', ?
           FROM messages m JOIN ${table} d ON d.message_id = m.id
          WHERE m.id IN (${list}) AND d.external_id IS NOT NULL
            AND (m.session_id IS NOT NULL OR (${FEISHU_PRIVATE_SQL}))
         ON CONFLICT(connection_id, external_id) DO UPDATE SET source_kind = 'pruned', created_at = excluded.created_at`,
        )
        .run(new Date().toISOString(), ...messageIds);
    }
    this.db.prepare(`DELETE FROM im_links WHERE message_id IN (${list})`).run(...messageIds);
    this.db.prepare(`DELETE FROM im_outbox WHERE message_id IN (${list})`).run(...messageIds);
    // 每个连接序号最大的那条留着：还有比它序号大的才删（按 (connection_id, sent_seq) 索引查，不扫整张表）
    this.db
      .prepare(
        `DELETE FROM im_deliveries WHERE message_id IN (${list}) AND status <> 'pending'
           AND (sent_seq IS NULL OR EXISTS (
             SELECT 1 FROM im_deliveries later
              WHERE later.connection_id = im_deliveries.connection_id
                AND later.sent_seq > im_deliveries.sent_seq))`,
      )
      .run(...messageIds);
  }

  /**
   * 删掉用不着的老推送记录，一次最多 limit 条（调用方分批、两批之间让出主线程），返回删了几条。
   * 删的是已经有结果（发出、跳过、丢弃、失败）、最后一次变化在 before 之前的。留着的：
   * - 还没发出的（pending）：发送队列本身；
   * - 每个连接 sent_seq 最大的那条：nextSentSeq 从它往上数，删了序号会从头再来，「之后又发了几条」就数错；
   * - 卡片上还能点、还要原地更新的：推的那条消息还有没结束的调用（进度卡片、「处理中」），
   *   复核条件指着的调用还没结束、提问还在等回答（等人卡片和它放到下面的副本）。
   * 其余的只在这些地方用到，都是最近的：卡片回调和引用回复找回推送（30 天前的卡片点了提示已过期，
   * 引用它当普通消息发进来）、智能分配只看最近半小时的推送、等人卡片和「之后又发了几条」只看最近 7 天
   * （RESURFACE_WINDOW_MS）。调用方按 30 天删，比最长的 7 天多留出余量
   */
  pruneDeliveries(before: string, limit = 1000): number {
    const unfinished = "('queued', 'running', 'cancelling', 'waiting_human')";
    return this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT d.rowid FROM im_deliveries d
            WHERE d.status <> 'pending' AND d.updated_at < ?
              AND d.id NOT IN (${LATEST_SENT_SQL})
              AND (d.message_id IS NULL OR NOT EXISTS (
                SELECT 1 FROM invocations i WHERE i.message_id = d.message_id
                  AND (i.status IN ${unfinished} OR i.continuation = 'pending')))
              AND (d.check_json IS NULL OR NOT json_valid(d.check_json) OR NOT (
                (json_extract(d.check_json, '$.kind') = 'invocation' AND EXISTS (
                  SELECT 1 FROM invocations i WHERE i.id = json_extract(d.check_json, '$.id')
                    AND i.status IN ${unfinished}))
                OR (json_extract(d.check_json, '$.kind') = 'question' AND EXISTS (
                  SELECT 1 FROM messages q JOIN invocations i
                    ON i.message_id = q.parent_message_id AND i.agent_id = q.sender_id
                  WHERE q.id = json_extract(d.check_json, '$.messageId')
                    AND i.status = 'waiting_human'))))
            LIMIT ?`,
        )
        .pluck()
        .all(before, limit);
      if (!rows.length) return 0;
      const batch = JSON.stringify(rows);
      // 旧库清理历史时未标记缺段。仅检查本批即将丢失的证据，按同卡存留段补记，
      // 避免升级后第一次清掉老投递时把存留段的作者误当成整卡唯一收件人。
      // CROSS JOIN 让 SQLite 先取本批 rowid，避免每批按 status 索引查遍所有已发投递。
      this.db
        .prepare(
          `INSERT INTO im_external_rooms(connection_id, external_id, room_id, session_id, source_kind, created_at)
           SELECT d.connection_id, d.external_id, m.room_id, m.session_id, 'pruned', ?
             FROM json_each(?) batch CROSS JOIN im_deliveries d ON d.rowid = batch.value
             JOIN im_links l ON l.connection_id = d.connection_id AND l.external_id = d.external_id AND l.direction = 'out'
             JOIN messages m ON m.id = l.message_id
            WHERE d.status = 'sent' AND d.message_id IS NOT NULL AND d.external_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM messages original WHERE original.id = d.message_id)
              AND ${FEISHU_PRIVATE_SQL}
           ON CONFLICT(connection_id, external_id) DO UPDATE SET source_kind = 'pruned'`,
        )
        .run(new Date().toISOString(), batch);
      return this.db
        .prepare("DELETE FROM im_deliveries WHERE rowid IN (SELECT value FROM json_each(?))")
        .run(batch).changes;
    })();
  }

  /** 绑定在这个房间上的群（所有连接） */
  groupsOfRoom(roomId: string): StoredGroup[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM im_groups WHERE room_id = ? AND status = 'bound' ORDER BY created_at, rowid",
      )
      .all(roomId) as GroupRow[];
    return rows.map(mapGroup);
  }

  /** 指着这个房间的群，不论现在的状态（解绑、被移出的群仍记着原来的房间）：说清楚为什么发不进群用 */
  groupsEverInRoom(roomId: string): StoredGroup[] {
    const rows = this.db
      .prepare("SELECT * FROM im_groups WHERE room_id = ? ORDER BY updated_at DESC, rowid DESC")
      .all(roomId) as GroupRow[];
    return rows.map(mapGroup);
  }

  /** 这个连接绑定了房间的群 */
  boundGroupsOf(connectionId: string): StoredGroup[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM im_groups WHERE connection_id = ? AND status = 'bound' ORDER BY created_at, rowid",
      )
      .all(connectionId) as GroupRow[];
    return rows.map(mapGroup);
  }

  /** 每个房间绑了几个群（侧栏标记用） */
  boundGroupCounts(): Map<string, number> {
    const rows = this.db
      .prepare(
        "SELECT room_id, COUNT(*) AS count FROM im_groups WHERE status = 'bound' AND room_id IS NOT NULL GROUP BY room_id",
      )
      .all() as Array<{ room_id: string; count: number }>;
    return new Map(rows.map((row) => [row.room_id, row.count]));
  }

  memberStatus(
    connectionId: string,
    chatId: string,
    openId: string,
  ): GroupMemberStatus | undefined {
    const row = this.db
      .prepare(
        "SELECT status FROM im_group_members WHERE connection_id = ? AND chat_id = ? AND open_id = ?",
      )
      .get(connectionId, chatId, openId) as { status: GroupMemberStatus } | undefined;
    return row?.status;
  }

  setMemberStatus(
    connectionId: string,
    chatId: string,
    openId: string,
    status: GroupMemberStatus,
  ): void {
    this.db
      .prepare(
        `INSERT INTO im_group_members(connection_id, chat_id, open_id, status, updated_at) VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(connection_id, chat_id, open_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
      )
      .run(connectionId, chatId, openId, status, new Date().toISOString());
  }

  approvedCount(connectionId: string, chatId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM im_group_members WHERE connection_id = ? AND chat_id = ? AND status = 'approved'",
      )
      .get(connectionId, chatId) as { count: number };
    return row.count;
  }

  /** 群成员在某个房间里的成员名（按 open_id 绑定，和显示名无关） */
  guestOf(
    connectionId: string,
    roomId: string,
    openId: string,
  ): { username: string; name: string } | undefined {
    return this.db
      .prepare(
        "SELECT username, name FROM im_guests WHERE connection_id = ? AND room_id = ? AND open_id = ?",
      )
      .get(connectionId, roomId, openId) as { username: string; name: string } | undefined;
  }

  /** 群成员在房间里的成员名（任一房间，最近记下的那个）：转发记录、上下文里认人用 */
  guestNameByOpenId(connectionId: string, openId: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT username FROM im_guests WHERE connection_id = ? AND open_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(connectionId, openId) as { username: string } | undefined;
    return row?.username;
  }

  /** 房间里记下的全部群成员（访客，含群里别的机器人）：推进群的正文里 @名字 换成真提及时按名字认人 */
  guestsOfRoom(
    connectionId: string,
    roomId: string,
  ): Array<{ openId: string; username: string; name: string }> {
    const rows = this.db
      .prepare(
        "SELECT open_id, username, name FROM im_guests WHERE connection_id = ? AND room_id = ? ORDER BY created_at",
      )
      .all(connectionId, roomId) as Array<{ open_id: string; username: string; name: string }>;
    return rows.map((row) => ({ openId: row.open_id, username: row.username, name: row.name }));
  }

  /** 房间成员名反查是哪个群成员（推送里 @ 发起人用） */
  guestByUsername(
    connectionId: string,
    roomId: string,
    username: string,
  ): { openId: string; name: string } | undefined {
    const row = this.db
      .prepare(
        "SELECT open_id, name FROM im_guests WHERE connection_id = ? AND room_id = ? AND username = ?",
      )
      .get(connectionId, roomId, username) as { open_id: string; name: string } | undefined;
    return row ? { openId: row.open_id, name: row.name } : undefined;
  }

  saveGuest(input: {
    connectionId: string;
    roomId: string;
    openId: string;
    username: string;
    name: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO im_guests(connection_id, room_id, open_id, username, name, created_at) VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(connection_id, room_id, open_id) DO UPDATE SET name = excluded.name`,
      )
      .run(
        input.connectionId,
        input.roomId,
        input.openId,
        input.username,
        input.name,
        new Date().toISOString(),
      );
  }

  audit(entry: Omit<ImAuditEntry, "id" | "createdAt">): void {
    this.db
      .prepare(
        "INSERT INTO im_audit(id, connection_id, chat_id, actor_id, action, detail, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        randomUUID(),
        entry.connectionId,
        entry.chatId ?? null,
        entry.actorId ?? null,
        entry.action,
        entry.detail ? JSON.stringify(entry.detail) : null,
        new Date().toISOString(),
      );
  }

  auditOf(connectionId: string, chatId?: string, limit = 50): ImAuditEntry[] {
    const rows = (
      chatId
        ? this.db
            .prepare(
              "SELECT * FROM im_audit WHERE connection_id = ? AND chat_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
            )
            .all(connectionId, chatId, limit)
        : this.db
            .prepare(
              "SELECT * FROM im_audit WHERE connection_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
            )
            .all(connectionId, limit)
    ) as Array<{
      id: string;
      connection_id: string;
      chat_id: string | null;
      actor_id: string | null;
      action: string;
      detail: string | null;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      connectionId: row.connection_id,
      ...(row.chat_id ? { chatId: row.chat_id } : {}),
      ...(row.actor_id ? { actorId: row.actor_id } : {}),
      action: row.action,
      ...(row.detail ? { detail: JSON.parse(row.detail) as Record<string, string> } : {}),
      createdAt: row.created_at,
    }));
  }

  /* ---------- SDK 私有状态（加密） ---------- */

  kvGet(connectionId: string, key: string): string | undefined {
    const row = this.db
      .prepare("SELECT value FROM im_kv WHERE connection_id = ? AND key = ?")
      .get(connectionId, key) as { value: string } | undefined;
    return row ? this.box.open(row.value) : undefined;
  }

  kvSet(connectionId: string, key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO im_kv(connection_id, key, value) VALUES(?, ?, ?) ON CONFLICT(connection_id, key) DO UPDATE SET value = excluded.value",
      )
      .run(connectionId, key, this.box.seal(value));
  }

  /** 不给 key 时清掉这条连接的全部状态，keep 里前缀开头的键除外 */
  kvDelete(connectionId: string, key?: string, keep: string[] = []): void {
    if (key === undefined) {
      const kept = new Set(keep.flatMap((prefix) => this.kvKeys(connectionId, prefix)));
      const rows = this.db
        .prepare("SELECT key FROM im_kv WHERE connection_id = ?")
        .all(connectionId) as Array<{ key: string }>;
      const remove = this.db.prepare("DELETE FROM im_kv WHERE connection_id = ? AND key = ?");
      this.db.transaction(() => {
        for (const row of rows) if (!kept.has(row.key)) remove.run(connectionId, row.key);
      })();
    } else {
      this.db
        .prepare("DELETE FROM im_kv WHERE connection_id = ? AND key = ?")
        .run(connectionId, key);
    }
  }

  /** 某个前缀下的所有键（值仍是加密的，按需再 kvGet） */
  kvKeys(connectionId: string, prefix: string): string[] {
    const rows = this.db
      .prepare("SELECT key FROM im_kv WHERE connection_id = ? AND substr(key, 1, ?) = ?")
      .all(connectionId, prefix.length, prefix) as Array<{ key: string }>;
    return rows.map((row) => row.key);
  }

  kvMove(from: string, to: string): void {
    this.db
      .prepare("UPDATE OR REPLACE im_kv SET connection_id = ? WHERE connection_id = ?")
      .run(to, from);
  }
}
