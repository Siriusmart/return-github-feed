/**
 * 我以访客身份加入的别人的房间：网页版（浏览器打开本机 Hive）侧栏也列出它们，点开不用再填名字。
 *
 * - 存哪儿：数据目录里的 guest-rooms.json（0600，先写临时文件再改名）。按对方服务器（origin）一条：
 *   对方地址、我在那边的名字、访客令牌、上次从对方拿到的房间。令牌只在这份文件里，接口不回给页面。
 * - 怎么加入：「加入别人的房间」面板里查邀请、换邀请走 remote-join-core.ts（和桌面端逐字相同的那份），
 *   「对方页面的存储」换成这份记录。房主登录链接不在这里换（浏览器里照旧打开链接，由对方页面自己登录）。
 * - 怎么点开：拿访客令牌向对方要一个交接码（POST /api/guest-handoff），新标签页打开 `对方/#房间?handoff=码`。
 *   对方是老版本（没有这个接口）时照原来的地址打开，由对方页面自己认人。
 * - 怎么刷新：页面每 30 秒拉一次列表；每台对方服务器最多 1 分钟问一次 /api/access、/api/rooms、/api/read-state，
 *   得到房间名、未读和最近活跃时间。@ 你、等你处理、进行中这三项只有对方页面开着时才知道，这里没有。
 * - 对方不可信：不跟着跳转、带超时、限制回包大小；只取校验过的字段，名字、房间名只当纯文本。
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  sessionReadKey,
  type GuestRoomEntry,
  type GuestRoomSession,
  type GuestRoomsSyncRequest,
  type GuestRoomsSyncResponse,
  type GuestServer,
  type GuestServerStatus,
} from "@superhive/protocol";
import {
  GUEST_TOKEN_KEY,
  OWNER_TOKEN_KEY,
  USERNAME_KEY,
  cleanRoomName,
  inspectJoin,
  normalizeRemoteUrl,
  parseJoinLink,
  runJoin,
  type JoinInspectView,
  type JoinRunRequest,
  type JoinRunResult,
  type RemoteFetch,
  type RemoteJoinDeps,
} from "./remote-join-core.js";
import {
  GuestPostError,
  postAsGuest,
  type GuestPostResult,
  type GuestSocketFactory,
} from "./guest-room-post.js";
import { remoteKeyOf } from "./remote/remote-key.js";

/** 最多记多少台服务器（和桌面端一样）；再多按最近加的留 */
const MAX_SERVERS = 30;
/** 一台服务器最多列多少个房间（和桌面端一样） */
const MAX_ROOMS = 60;
/** 一个房间最多留多少个子会话摘要 */
const MAX_ROOM_SESSIONS = 30;
/** 忘掉的记录最多留多少条 */
const MAX_FORGOTTEN = 100;
/** 每台对方服务器两次刷新之间至少隔多久 */
export const GUEST_REFRESH_MIN_GAP_MS = 60_000;
/** 向对方发一次请求最多等多久 */
const FETCH_TIMEOUT_MS = 10_000;
/** 对方回包最大多少字节：房间列表最多 60 个，远用不到 */
const MAX_RESPONSE_BYTES = 512 * 1024;

const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_ID = /^(?:main|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const READ_KEY =
  /^[A-Za-z0-9_-]{1,64}(?:\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i;
const NAME = /^[\p{L}\p{N}_.-]{1,32}$/u;
const TOKEN = /^[A-Za-z0-9_-]{8,256}$/;
const HANDOFF_CODE = /^[A-Za-z0-9_-]{16,128}$/;
const STATUSES: readonly GuestServerStatus[] = ["ok", "pending", "unreachable", "ended", "legacy"];

/** guest-rooms.json 里的一条：比接口回给页面的多一个令牌 */
export type GuestRecord = {
  origin: string;
  /** 访客令牌：只在这份文件里；没有的是老版本对方（只记了房间） */
  token?: string;
  username?: string;
  expiresAt?: string | null;
  name?: string;
  rooms: GuestRoomEntry[];
  refreshedAt?: string;
  status: GuestServerStatus;
  addedAt: string;
  /** 这台的人 @ 你时不推到飞书私聊：只在关掉时记 false，默认开（见 remote/links.ts） */
  pushMentions?: false;
};

type Forgotten = { origin: string; at: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function timestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
}

/** 对方服务器地址：只认 http(s) 的 origin，别的（带路径、带用户名密码）不要 */
export function guestOrigin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const target = normalizeRemoteUrl(value);
  return target && target.origin === value.replace(/\/+$/, "") ? target.origin : undefined;
}

function nonNegativeSeq(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function parseStoredSession(value: unknown): GuestRoomSession | undefined {
  const session = record(value);
  if (!session || typeof session.id !== "string" || !SESSION_ID.test(session.id)) return undefined;
  const id = session.id === "main" ? "main" : session.id.toLowerCase();
  const title =
    id === "main" ? "" : typeof session.title === "string" ? cleanRoomName(session.title) : "";
  return {
    id,
    title: id === "main" ? "" : title || id.slice(-6),
    archived: session.archived === true,
    firstSeq: nonNegativeSeq(session.firstSeq),
    latestSeq: nonNegativeSeq(session.latestSeq),
    unread: session.unread === true,
  };
}

function parseRoom(value: unknown): GuestRoomEntry | undefined {
  const room = record(value);
  if (!room || typeof room.id !== "string" || !ROOM_ID.test(room.id)) return undefined;
  const name = typeof room.name === "string" ? cleanRoomName(room.name) : "";
  const lastActivityAt = timestamp(room.lastActivityAt);
  const sessions: GuestRoomSession[] = [];
  if (Array.isArray(room.sessions)) {
    const seen = new Set<string>();
    for (const item of room.sessions) {
      const parsed = parseStoredSession(item);
      if (!parsed || seen.has(parsed.id)) continue;
      seen.add(parsed.id);
      sessions.push(parsed);
      if (sessions.length >= MAX_ROOM_SESSIONS) break;
    }
  }
  return {
    id: room.id,
    name: name || `# ${room.id}`,
    unread: room.unread === true,
    ...(lastActivityAt ? { lastActivityAt } : {}),
    ...(sessions.length ? { sessions } : {}),
  };
}

function parseRecord(value: unknown): GuestRecord | undefined {
  const entry = record(value);
  const origin = guestOrigin(entry?.origin);
  if (!entry || !origin) return undefined;
  const rooms: GuestRoomEntry[] = [];
  for (const item of Array.isArray(entry.rooms) ? entry.rooms : []) {
    const room = parseRoom(item);
    if (room && !rooms.some((known) => known.id === room.id)) rooms.push(room);
    if (rooms.length >= MAX_ROOMS) break;
  }
  const token =
    typeof entry.token === "string" && TOKEN.test(entry.token) ? entry.token : undefined;
  const username =
    typeof entry.username === "string" && NAME.test(entry.username) ? entry.username : undefined;
  const expiresAt = entry.expiresAt === null ? null : timestamp(entry.expiresAt);
  const name = typeof entry.name === "string" ? cleanRoomName(entry.name) : "";
  const refreshedAt = timestamp(entry.refreshedAt);
  const status = STATUSES.find((known) => known === entry.status) ?? (token ? "pending" : "legacy");
  return {
    origin,
    ...(token ? { token } : {}),
    ...(username ? { username } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(name ? { name } : {}),
    rooms,
    ...(refreshedAt ? { refreshedAt } : {}),
    status,
    addedAt: timestamp(entry.addedAt) ?? new Date(0).toISOString(),
    ...(entry.pushMentions === false ? { pushMentions: false as const } : {}),
  };
}

/** guest-rooms.json：读坏了当空的，写不下去只影响下次启动 */
export class GuestRoomsStore {
  private servers: GuestRecord[] = [];
  private forgotten: Forgotten[] = [];
  private readonly listeners = new Set<(origin: string) => void>();

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {
    try {
      const data = record(JSON.parse(readFileSync(file, "utf8")));
      for (const item of Array.isArray(data?.servers) ? data.servers : []) {
        const parsed = parseRecord(item);
        if (parsed && !this.servers.some((known) => known.origin === parsed.origin))
          this.servers.push(parsed);
      }
      for (const item of Array.isArray(data?.forgotten) ? data.forgotten : []) {
        const entry = record(item);
        const origin = guestOrigin(entry?.origin);
        const at = timestamp(entry?.at);
        if (origin && at) this.forgotten.push({ origin, at });
      }
    } catch {
      // 没有这个文件、读坏了：从空的开始
    }
  }

  list(): readonly GuestRecord[] {
    return this.servers;
  }

  get(origin: string): GuestRecord | undefined {
    return this.servers.find((server) => server.origin === origin);
  }

  forgottenList(): { origin: string; at: string }[] {
    return this.forgotten.map((entry) => ({ ...entry }));
  }

  isForgotten(origin: string): boolean {
    return this.forgotten.some((entry) => entry.origin === origin);
  }

  /** 某一台改了、被忘掉了（本机转接据此断开连接、清附件缓存，见 remote/peers.ts）；返回取消登记 */
  onChange(listener: (origin: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private changed(origin: string): void {
    for (const listener of this.listeners) listener(origin);
  }

  /** 改一条（没有就新加在最前）；joined 的同时去掉「已忘掉」 */
  update(
    origin: string,
    change: (current: GuestRecord) => GuestRecord,
    options: { unforget?: boolean } = {},
  ): GuestRecord {
    const existing = this.get(origin);
    const base: GuestRecord = existing ?? {
      origin,
      rooms: [],
      status: "pending",
      addedAt: new Date(this.now()).toISOString(),
    };
    const next = change(base);
    this.servers = existing
      ? this.servers.map((server) => (server.origin === origin ? next : server))
      : [next, ...this.servers].slice(0, MAX_SERVERS);
    if (options.unforget) this.forgotten = this.forgotten.filter((item) => item.origin !== origin);
    this.save();
    this.changed(origin);
    return next;
  }

  /** 忘掉：删掉这一条，记下已忘掉（桌面端同步时不再补回来） */
  forget(origin: string): boolean {
    const had = this.servers.some((server) => server.origin === origin);
    this.servers = this.servers.filter((server) => server.origin !== origin);
    this.forgotten = [
      { origin, at: new Date(this.now()).toISOString() },
      ...this.forgotten.filter((item) => item.origin !== origin),
    ].slice(0, MAX_FORGOTTEN);
    this.save();
    this.changed(origin);
    return had;
  }

  private save(): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(
        temp,
        `${JSON.stringify({ version: 1, servers: this.servers, forgotten: this.forgotten }, null, 2)}\n`,
        { mode: 0o600 },
      );
      // 已有的临时文件不会按 mode 重设权限：再设一次
      chmodSync(temp, 0o600);
      renameSync(temp, this.file);
    } catch {
      // 存不下来只影响下次启动
    }
  }
}

/**
 * 向对方服务器发一次请求：不跟着跳转（跳了就算连不上）、10 秒超时、回包超过 512KB 不要。
 * 走 Node 自带的 fetch，不经本机 Agent 的代理设置：对方一般在同一个局域网里
 */
export const guestFetch: RemoteFetch = async (url, init = {}) => {
  const response = await fetch(url, {
    method: init.method ?? "GET",
    headers: { accept: "application/json", ...init.headers },
    ...(init.body !== undefined ? { body: init.body } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("response too large");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return {
    status: response.status,
    json: async () => JSON.parse(text) as unknown,
  };
};

type Fetched = { status: number; body: Record<string, unknown> | undefined } | undefined;

/** 发一次请求：连不上、超时、跳转、回包太大都是 undefined */
async function call(
  fetcher: RemoteFetch,
  url: string,
  init?: Parameters<RemoteFetch>[1],
): Promise<Fetched> {
  try {
    const response = await fetcher(url, init);
    return { status: response.status, body: record(await response.json().catch(() => undefined)) };
  } catch {
    return undefined;
  }
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

function hostOf(origin: string): string {
  return new URL(origin).host;
}

/** 回给页面的一条：不带令牌 */
export function guestServerView(entry: GuestRecord): GuestServer {
  return {
    origin: entry.origin,
    key: remoteKeyOf(entry.origin),
    host: hostOf(entry.origin),
    ...(entry.name ? { name: entry.name } : {}),
    ...(entry.username ? { username: entry.username } : {}),
    ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
    rooms: entry.rooms,
    ...(entry.refreshedAt ? { refreshedAt: entry.refreshedAt } : {}),
    status: entry.status,
    addedAt: entry.addedAt,
    pushMentions: entry.pushMentions !== false,
  };
}

/** 对方 /api/rooms 里的一个子会话 */
type RemoteRoomSession = {
  id: string;
  title: string;
  archived: boolean;
  firstSeq: number;
  latestSeq: number;
  unreadSeq: number;
};

/** 对方 /api/rooms 里的一个房间：只要还开着的、能显示的几项 */
type RemoteRoom = {
  id: string;
  name: string;
  latestSeq: number;
  unreadSeq?: number;
  lastActivityAt?: string;
  createdAt?: string;
  sessions?: RemoteRoomSession[];
};

function parseRemoteSessions(value: unknown): RemoteRoomSession[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const sessions: RemoteRoomSession[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const session = record(item);
    if (!session || typeof session.id !== "string" || !SESSION_ID.test(session.id)) continue;
    const id = session.id === "main" ? "main" : session.id.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    const latestSeq = nonNegativeSeq(session.latestSeq);
    const unreadSeq =
      typeof session.unreadSeq === "number" &&
      Number.isSafeInteger(session.unreadSeq) &&
      session.unreadSeq >= 0
        ? session.unreadSeq
        : latestSeq;
    sessions.push({
      id,
      title: typeof session.title === "string" ? session.title : "",
      archived: session.archived === true,
      firstSeq: nonNegativeSeq(session.firstSeq),
      latestSeq,
      unreadSeq,
    });
  }
  if (sessions.length === 0) return undefined;
  sessions.sort(
    (a, b) =>
      Number(b.id === "main") - Number(a.id === "main") ||
      Number(a.archived) - Number(b.archived) ||
      b.latestSeq - a.latestSeq,
  );
  return sessions.slice(0, MAX_ROOM_SESSIONS);
}

function remoteRooms(body: Record<string, unknown> | undefined): RemoteRoom[] | undefined {
  if (!body || !Array.isArray(body.rooms)) return undefined;
  const rooms: RemoteRoom[] = [];
  for (const item of body.rooms) {
    const room = record(item);
    if (!room || typeof room.id !== "string" || !ROOM_ID.test(room.id)) continue;
    if (room.archivedAt) continue;
    const latestSeq =
      typeof room.latestSeq === "number" && Number.isSafeInteger(room.latestSeq)
        ? room.latestSeq
        : 0;
    const unreadSeq =
      typeof room.unreadSeq === "number" && Number.isSafeInteger(room.unreadSeq)
        ? room.unreadSeq
        : undefined;
    const lastActivityAt = timestamp(room.lastActivityAt);
    const createdAt = timestamp(room.createdAt);
    const sessions = parseRemoteSessions(room.sessions);
    rooms.push({
      id: room.id,
      name: typeof room.name === "string" ? room.name : "",
      latestSeq,
      ...(unreadSeq !== undefined ? { unreadSeq } : {}),
      ...(lastActivityAt ? { lastActivityAt } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(sessions ? { sessions } : {}),
    });
    if (rooms.length >= MAX_ROOMS) break;
  }
  return rooms;
}

function readSeqs(body: Record<string, unknown> | undefined): Record<string, number> {
  const rooms = record(body?.rooms);
  const out: Record<string, number> = {};
  for (const [roomKey, seq] of Object.entries(rooms ?? {})) {
    if (!READ_KEY.test(roomKey) || typeof seq !== "number" || !Number.isSafeInteger(seq)) continue;
    const slash = roomKey.indexOf("/");
    const normalized =
      slash > 0 ? `${roomKey.slice(0, slash)}/${roomKey.slice(slash + 1).toLowerCase()}` : roomKey;
    out[normalized] = seq;
  }
  return out;
}

/** 对方 /api/access 给的访客：名字、期限、能进的房间（老版本只有一个） */
function guestAccess(
  body: Record<string, unknown> | undefined,
): { username: string; expiresAt: string | null; rooms: string[] } | undefined {
  if (!body || body.role !== "guest" || (body.kind !== undefined && body.kind !== "human"))
    return undefined;
  if (typeof body.username !== "string" || !NAME.test(body.username)) return undefined;
  if (typeof body.roomId !== "string" || !ROOM_ID.test(body.roomId)) return undefined;
  const expiresAt = body.expiresAt === null ? null : timestamp(body.expiresAt);
  if (expiresAt === undefined) return undefined;
  const rooms = Array.isArray(body.rooms)
    ? body.rooms.flatMap((item) => {
        const roomId = record(item)?.roomId;
        return typeof roomId === "string" && ROOM_ID.test(roomId) ? [roomId] : [];
      })
    : [body.roomId];
  return { username: body.username, expiresAt, rooms };
}

export type GuestRoomsOptions = {
  store: GuestRoomsStore;
  fetch?: RemoteFetch;
  /** hive_room_post 发到对方房间时连对方 /ws 用的（测试里换掉） */
  socket?: GuestSocketFactory;
  /** 发到对方房间最多等多久（测试里缩短；省略用 GUEST_POST_TIMEOUT_MS） */
  postTimeoutMs?: number;
  now?: () => number;
};

/** 别的 Hive 上的一个房间：hive_room_post 填「Hive 名或地址#房间」找到的 */
export type GuestRoomTarget = {
  origin: string;
  /** 写给 Agent 看的那台 Hive：起过名字（且不和别的重名）写名字，否则写地址 */
  label: string;
  room: { id: string; name: string };
};

/** 按「Hive 名或地址#房间」找：none 是 # 前面不是你加入过的 Hive（交给本机房间去找） */
export type GuestRoomLookup =
  | { kind: "none" }
  | { kind: "found"; target: GuestRoomTarget }
  | { kind: "server-ambiguous"; hive: string; servers: { label: string; host: string }[] }
  | {
      kind: "room-missing" | "room-ambiguous";
      label: string;
      room: string;
      rooms: { id: string; name: string }[];
    };

/** 比较用：去掉首尾空格和开头的 #，忽略大小写（和本机房间的找法一样） */
const normalizeQuery = (value: string) =>
  value.trim().replace(/^#+/, "").trim().toLocaleLowerCase();

const DEFAULT_HIVE_NAME = "SuperHive";

/** 你在那台 Hive 上没有能用的访客身份（老版本对方只记下了房间、没换到令牌） */
export class GuestRoomsPostIdentityError extends Error {
  constructor() {
    super("NO_IDENTITY");
  }
}

/** 列表、刷新、交接码、加入：/api/local/guest-rooms* 背后的事 */
export class GuestRooms {
  readonly store: GuestRoomsStore;
  private readonly fetcher: RemoteFetch;
  private readonly socket: GuestSocketFactory | undefined;
  private readonly postTimeoutMs: number | undefined;
  private readonly now: () => number;
  /** 每台服务器上次开始刷新的时间（只在内存里：重启后第一次拉列表就刷新） */
  private readonly lastAttempt = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<void>>();
  /** 回给页面前补上只在内存里的几项（后台连接记的档位、@ 你的条数，见 remote/links.ts） */
  private overlay: ((server: GuestServer) => GuestServer) | undefined;

  constructor(options: GuestRoomsOptions) {
    this.store = options.store;
    this.fetcher = options.fetch ?? guestFetch;
    this.socket = options.socket;
    this.postTimeoutMs = options.postTimeoutMs;
    this.now = options.now ?? Date.now;
  }

  /** 回给页面的列表；顺手把超过 1 分钟没刷新的在后台刷新（不等它） */
  list(): GuestServer[] {
    this.refreshStale();
    return this.store.list().map((entry) => this.view(entry));
  }

  /** 回给页面的一条：不带令牌，补上只在内存里的几项 */
  view(entry: GuestRecord): GuestServer {
    const view = guestServerView(entry);
    return this.overlay ? this.overlay(view) : view;
  }

  setOverlay(overlay: ((server: GuestServer) => GuestServer) | undefined): void {
    this.overlay = overlay;
  }

  /** 编号（对方地址 SHA-256 的前 12 位）对应的那台 */
  byKey(key: string): GuestRecord | undefined {
    return this.store.list().find((entry) => remoteKeyOf(entry.origin) === key);
  }

  /** 这台的人 @ 你时推不推到飞书私聊；没有这台时返回 undefined */
  setPushMentions(key: string, enabled: boolean): GuestRecord | undefined {
    const entry = this.byKey(key);
    if (!entry) return undefined;
    return this.store.update(entry.origin, (current) => {
      const next: GuestRecord = { ...current };
      if (enabled) delete next.pushMentions;
      else next.pushMentions = false;
      return next;
    });
  }

  refreshStale(): void {
    const now = this.now();
    for (const entry of this.store.list()) {
      if (!entry.token) continue;
      const last = this.lastAttempt.get(entry.origin);
      if (last !== undefined && now - last < GUEST_REFRESH_MIN_GAP_MS) continue;
      void this.refresh(entry.origin);
    }
  }

  /**
   * 向对方问一遍：我在那边还是谁、能进哪些房间、房间名、未读、最近活跃。同一台同时只问一次；
   * 连不上标 unreachable，身份没了标 ended，房间都留着（侧栏照样列出，标明是什么时候的）
   */
  refresh(origin: string, options: { fresh?: boolean } = {}): Promise<void> {
    const running = this.inflight.get(origin);
    // fresh：刚换了令牌，正在跑的那次拿的是旧令牌、结果不会写回：等它跑完再问一次
    if (running && options.fresh) return running.then(() => this.refresh(origin));
    if (running) return running;
    this.lastAttempt.set(origin, this.now());
    const work = this.doRefresh(origin).finally(() => this.inflight.delete(origin));
    this.inflight.set(origin, work);
    return work;
  }

  private async doRefresh(origin: string): Promise<void> {
    const entry = this.store.get(origin);
    const token = entry?.token;
    if (!token) return;
    const set = (change: Partial<GuestRecord>) => {
      // 刷新期间被忘掉、换了令牌的：不再写回
      if (this.store.get(origin)?.token !== token) return;
      this.store.update(origin, (current) => ({ ...current, ...change }));
    };
    const access = await call(this.fetcher, `${origin}/api/access`, { headers: bearer(token) });
    if (!access) return set({ status: "unreachable" });
    if (access.status !== 200 || !access.body) return set({ status: "unreachable" });
    const guest = guestAccess(access.body);
    if (!guest) {
      // 对方说你不是访客了（到期、被移出）；回的不像 Hive 也当没了，免得一直拿令牌去问
      return set({ status: access.body.role === "none" ? "ended" : "unreachable" });
    }
    const [rooms, reads, meta] = await Promise.all([
      call(this.fetcher, `${origin}/api/rooms`, { headers: bearer(token) }),
      call(this.fetcher, `${origin}/api/read-state`, { headers: bearer(token) }),
      call(this.fetcher, `${origin}/api/meta`),
    ]);
    const listed = rooms?.status === 200 ? remoteRooms(rooms.body) : undefined;
    if (!listed) return set({ status: "unreachable", username: guest.username });
    const seqs = reads?.status === 200 ? readSeqs(reads.body) : {};
    const allowed = new Set(guest.rooms);
    const name = typeof meta?.body?.name === "string" ? cleanRoomName(meta.body.name) : "";
    set({
      status: "ok",
      username: guest.username,
      expiresAt: guest.expiresAt,
      refreshedAt: new Date(this.now()).toISOString(),
      ...(name ? { name } : {}),
      rooms: listed
        .filter((room) => allowed.has(room.id))
        .map((room) => {
          const display = cleanRoomName(room.name);
          const activity = room.lastActivityAt ?? room.createdAt;
          const sessions: GuestRoomSession[] | undefined = room.sessions?.map((session) => {
            const title = session.id === "main" ? "" : cleanRoomName(session.title);
            return {
              id: session.id,
              title: session.id === "main" ? "" : title || session.id.slice(-6),
              archived: session.archived,
              firstSeq: session.firstSeq,
              latestSeq: session.latestSeq,
              unread: session.unreadSeq > (seqs[sessionReadKey(room.id, session.id)] ?? 0),
            };
          });
          return {
            id: room.id,
            name: display || `# ${room.id}`,
            unread: sessions?.length
              ? sessions.some((session) => session.unread)
              : (room.unreadSeq ?? room.latestSeq) > (seqs[room.id] ?? 0),
            ...(activity ? { lastActivityAt: activity } : {}),
            ...(sessions?.length ? { sessions } : {}),
          };
        }),
    });
  }

  /** 每台记着的服务器写给 Agent 看的名字：起过名字、不和别的重名时用名字，否则用地址 */
  private labels(): Map<string, string> {
    const entries = this.store.list();
    const counts = new Map<string, number>();
    for (const entry of entries) {
      const name = entry.name && entry.name !== DEFAULT_HIVE_NAME ? entry.name : undefined;
      if (name)
        counts.set(name.toLocaleLowerCase(), (counts.get(name.toLocaleLowerCase()) ?? 0) + 1);
    }
    return new Map(
      entries.map((entry) => {
        const name = entry.name && entry.name !== DEFAULT_HIVE_NAME ? entry.name : undefined;
        const unique = name && counts.get(name.toLocaleLowerCase()) === 1;
        return [entry.origin, unique ? name : hostOf(entry.origin)];
      }),
    );
  }

  /** 找不到房间时列给 Agent 的候选：「Hive#房间 ID」和房间名 */
  candidates(): { id: string; name: string }[] {
    const labels = this.labels();
    return this.store.list().flatMap((entry) =>
      entry.rooms.map((room) => ({
        id: `${labels.get(entry.origin)}#${room.id}`,
        name: room.name,
      })),
    );
  }

  /** # 前面这一段是哪台（地址、主机名加端口、Hive 名都认）；几台同名时都给出来 */
  private serversMatching(query: string): GuestRecord[] {
    const key = query.trim().toLocaleLowerCase();
    if (!key) return [];
    const asOrigin = guestOrigin(/^https?:\/\//i.test(key) ? key : `http://${key}`);
    const labels = this.labels();
    return this.store
      .list()
      .filter(
        (entry) =>
          entry.origin === asOrigin ||
          hostOf(entry.origin).toLocaleLowerCase() === key ||
          labels.get(entry.origin)?.toLocaleLowerCase() === key ||
          (entry.name !== undefined && entry.name.toLocaleLowerCase() === key),
      );
  }

  private roomsMatching(entry: GuestRecord, query: string): GuestRoomEntry[] {
    const raw = query.trim().replace(/^#+/, "").trim();
    const exact = entry.rooms.find((room) => room.id === raw);
    if (exact) return [exact];
    const key = normalizeQuery(raw);
    return entry.rooms.filter(
      (room) => normalizeQuery(room.name) === key || room.id.toLocaleLowerCase() === key,
    );
  }

  /**
   * hive_room_post 的「Hive 名或地址#房间」：# 前面认得出是你加入过的 Hive 才算别的 Hive 上的房间。
   * 记着的房间里没有时先向对方问一遍（房间可能是后来才进的），还没有再报错、列出那台上能进的房间
   */
  async findRoom(query: string): Promise<GuestRoomLookup> {
    const trimmed = query.trim();
    for (let index = trimmed.indexOf("#"); index > 0; index = trimmed.indexOf("#", index + 1)) {
      const hive = trimmed.slice(0, index);
      const roomQuery = trimmed.slice(index + 1);
      const servers = this.serversMatching(hive);
      if (servers.length === 0 || !roomQuery.trim()) continue;
      const labels = this.labels();
      if (servers.length > 1) {
        return {
          kind: "server-ambiguous",
          hive: hive.trim(),
          servers: servers.map((entry) => ({
            label: labels.get(entry.origin) ?? hostOf(entry.origin),
            host: hostOf(entry.origin),
          })),
        };
      }
      const origin = servers[0]!.origin;
      let entry = servers[0]!;
      let rooms = this.roomsMatching(entry, roomQuery);
      if (rooms.length === 0 && entry.token) {
        await this.refresh(origin);
        entry = this.store.get(origin) ?? entry;
        rooms = this.roomsMatching(entry, roomQuery);
      }
      const label = this.labels().get(origin) ?? hostOf(origin);
      if (rooms.length === 1) {
        const room = rooms[0]!;
        return { kind: "found", target: { origin, label, room: { id: room.id, name: room.name } } };
      }
      return {
        kind: rooms.length > 1 ? "room-ambiguous" : "room-missing",
        label,
        room: roomQuery.trim().replace(/^#+/, "").trim(),
        rooms: (rooms.length > 1 ? rooms : entry.rooms).map((room) => ({
          id: room.id,
          name: room.name,
        })),
      };
    }
    return { kind: "none" };
  }

  /**
   * 用房主在那边的访客身份发一条消息（见 guest-room-post.ts）。没有身份（老版本对方只记下了房间）时报 NO_IDENTITY；
   * 有令牌还没名字（客户端同步过来、还没问过对方）时先问一次对方拿到名字再发；
   * 对方说身份没了标 ended，连不上标 unreachable，侧栏跟着显示；发出去了顺手刷新一下未读
   */
  async post(
    target: GuestRoomTarget,
    input: { content: string; clientMessageId: string; mentions: readonly string[] },
  ): Promise<GuestPostResult> {
    let entry = this.store.get(target.origin);
    if (entry?.token && !entry.username) {
      await this.refresh(target.origin);
      entry = this.store.get(target.origin);
      if (entry?.token && !entry.username) {
        // 问了还是没拿到名字：对方说身份没了就照身份没了说，否则就是没问到
        throw new GuestPostError(
          entry.status === "ended"
            ? { code: "ENDED", remote: "" }
            : { code: "UNREACHABLE", detail: "GET /api/access" },
        );
      }
    }
    if (!entry?.token || !entry.username) throw new GuestRoomsPostIdentityError();
    const token = entry.token;
    try {
      const result = await postAsGuest({
        origin: target.origin,
        token,
        username: entry.username,
        roomId: target.room.id,
        content: input.content,
        clientMessageId: input.clientMessageId,
        mentions: input.mentions,
        ...(this.socket ? { socket: this.socket } : {}),
        ...(this.postTimeoutMs ? { timeoutMs: this.postTimeoutMs } : {}),
      });
      this.lastAttempt.delete(target.origin);
      void this.refresh(target.origin);
      return result;
    } catch (error) {
      if (error instanceof GuestPostError && this.store.get(target.origin)?.token === token) {
        if (error.failure.code === "ENDED")
          this.store.update(target.origin, (current) => ({ ...current, status: "ended" }));
        if (error.failure.code === "UNREACHABLE")
          this.store.update(target.origin, (current) => ({ ...current, status: "unreachable" }));
      }
      throw error;
    }
  }

  /**
   * 点开一个房间要打开的地址：有访客身份就向对方要一个交接码；对方是老版本、身份没了、连不上时照原来的地址打开。
   * 带 sessionId / sessionAction 时附在 hash 参数里，方便对方页面打开后直接切到指定子会话或弹出全部/新建会话
   */
  async open(
    origin: string,
    roomId: string,
    target?: { sessionId?: string | undefined; sessionAction?: "all" | "create" | undefined },
  ): Promise<{ url: string; handoff: boolean }> {
    const buildUrl = (code?: string) => {
      const params = new URLSearchParams();
      if (code) params.set("handoff", code);
      if (target?.sessionAction === "all") params.set("sessions", "all");
      else if (target?.sessionAction === "create") params.set("sessions", "new");
      else if (
        target?.sessionId &&
        target.sessionId !== "main" &&
        SESSION_ID.test(target.sessionId)
      )
        params.set("session", target.sessionId.toLowerCase());
      const query = params.toString();
      return `${origin}/#${roomId}${query ? `?${query}` : ""}`;
    };
    const token = this.store.get(origin)?.token;
    if (!token) return { url: buildUrl(), handoff: false };
    const result = await call(this.fetcher, `${origin}/api/guest-handoff`, {
      method: "POST",
      headers: { ...bearer(token), "Content-Type": "application/json" },
      body: "{}",
    });
    const code = result?.status === 200 ? result.body?.code : undefined;
    if (typeof code === "string" && HANDOFF_CODE.test(code))
      return { url: buildUrl(code), handoff: true };
    // 对方说这个令牌不能用了：下次拉列表时按身份已失效显示
    if (result && (result.status === 401 || result.status === 403)) void this.refresh(origin);
    return { url: buildUrl(), handoff: false };
  }

  /** remote-join-core 要的那几样：「对方页面的存储」是这份记录，只存访客身份，不存房主设备 */
  private deps(isLocal: (origin: string) => boolean): RemoteJoinDeps {
    return {
      fetch: this.fetcher,
      storage: {
        read: async (origin) => {
          const entry = this.store.get(origin);
          return {
            ...(entry?.token ? { [GUEST_TOKEN_KEY]: entry.token } : {}),
            ...(entry?.username ? { [USERNAME_KEY]: entry.username } : {}),
          };
        },
        write: async (origin, entries) => {
          if (typeof entries[OWNER_TOKEN_KEY] === "string") return false;
          const token = entries[GUEST_TOKEN_KEY];
          const username = entries[USERNAME_KEY];
          if (typeof token !== "string" || !TOKEN.test(token)) return false;
          this.store.update(
            origin,
            (current) => ({
              ...current,
              token,
              ...(typeof username === "string" && NAME.test(username) ? { username } : {}),
              status: "pending",
            }),
            { unforget: true },
          );
          return true;
        },
      },
      isLocal,
      serverName: (origin) => this.store.get(origin)?.name,
      deviceName: "SuperHive",
    };
  }

  /** 对方认不认得交接码（看查邀请时带不带 handoff）；连不上、邀请无效时不知道（undefined） */
  private async handoffSupported(origin: string, invite: string): Promise<boolean | undefined> {
    const result = await call(
      this.fetcher,
      `${origin}/api/invites/preview?token=${encodeURIComponent(invite)}`,
    );
    if (!result || result.status !== 200 || !result.body) return undefined;
    return result.body.handoff === true;
  }

  /**
   * 面板里粘贴了链接：会把你带到哪里。和桌面端的区别：房主登录链接不在这里换（回 legacy，面板照旧打开）；
   * 对方认不得交接码时也回 legacy——这时在这里换了邀请，浏览器里那一页拿不到身份，还得再填一次名字
   */
  async inspect(url: string, isLocal: (origin: string) => boolean) {
    const link = parseJoinLink(url);
    if (!link) return undefined;
    const view = await inspectJoin(this.deps(isLocal), url);
    if (!view) return undefined;
    const legacy = (): JoinInspectView => ({
      ...view,
      identity: { kind: "unknown", reason: "legacy" },
    });
    if (view.identity.kind === "ownerLogin") return legacy();
    if (view.identity.kind === "invite" && view.identity.state === "valid" && link.invite) {
      if ((await this.handoffSupported(link.origin, link.invite)) === false) return legacy();
    }
    return view;
  }

  /**
   * 面板里点了「加入」：换邀请、存身份、刷新房间；加入成功时 openUrl 换成带交接码的地址。
   * 对方认不得交接码时不换邀请，回 UNSUPPORTED（面板照旧打开链接），房间照样记进侧栏
   */
  async join(
    request: JoinRunRequest,
    isLocal: (origin: string) => boolean,
  ): Promise<JoinRunResult> {
    const link = parseJoinLink(request.url);
    if (!link) return { status: "failed", code: "FAILED" };
    if (link.login && !isLocal(link.origin)) return { status: "failed", code: "UNSUPPORTED" };
    if (link.invite && !isLocal(link.origin)) {
      if ((await this.handoffSupported(link.origin, link.invite)) === false) {
        await this.remember(request.url);
        return { status: "failed", code: "UNSUPPORTED" };
      }
    }
    const result = await runJoin(this.deps(isLocal), request);
    if (result.status !== "joined" || result.identity.kind !== "guest") return result;
    // 名字不变、只是多进一个房间时令牌没变，记录里没写：确认一下还在
    if (!this.store.get(link.origin)?.token) return result;
    await this.refresh(link.origin, { fresh: true });
    const open = await this.open(link.origin, result.identity.roomId);
    return { ...result, openUrl: open.url };
  }

  /**
   * 对方是老版本、连不上：面板照原来的方式打开链接，这里只把房间记进侧栏（没有身份，之后点开由对方页面认人）。
   * 已经有身份的服务器只补上这个房间
   */
  async remember(url: string): Promise<GuestServer | undefined> {
    const link = parseJoinLink(url);
    // 只记带邀请的：随手粘贴的别的网址（比如 github 的 #readme）不是谁的房间
    if (!link?.invite) return undefined;
    let roomId = link.roomId;
    let roomName = "";
    if (link.invite) {
      const preview = await call(
        this.fetcher,
        `${link.origin}/api/invites/preview?token=${encodeURIComponent(link.invite)}`,
      );
      const body = preview?.status === 200 ? preview.body : undefined;
      if (typeof body?.roomId === "string" && ROOM_ID.test(body.roomId)) roomId = body.roomId;
      if (typeof body?.roomName === "string") roomName = cleanRoomName(body.roomName);
    }
    if (!roomId) return undefined;
    const room: GuestRoomEntry = { id: roomId, name: roomName || `# ${roomId}`, unread: false };
    const next = this.store.update(
      link.origin,
      (current) => ({
        ...current,
        ...(current.token ? {} : { status: "legacy" as const }),
        rooms: [room, ...current.rooms.filter((item) => item.id !== roomId)].slice(0, MAX_ROOMS),
      }),
      { unforget: true },
    );
    return this.view(next);
  }

  forget(origin: string): boolean {
    this.lastAttempt.delete(origin);
    return this.store.forget(origin);
  }

  /**
   * 桌面端把分区里的访客身份同步过来。fill：本机 Hive 没有的（或记着的已经失效、只有房间的）才补，忘掉过的不补；
   * joined：桌面端刚加入，照它的覆盖，也不再算忘掉
   */
  sync(request: GuestRoomsSyncRequest): GuestRoomsSyncResponse {
    for (const item of request.servers) {
      const origin = guestOrigin(item.origin);
      if (!origin) continue;
      const existing = this.store.get(origin);
      if (request.mode === "fill") {
        if (this.store.isForgotten(origin)) continue;
        if (existing?.token && existing.status !== "ended") continue;
      } else if (existing?.token === item.token && !this.store.isForgotten(origin)) {
        continue;
      }
      const username = item.username && NAME.test(item.username) ? item.username : undefined;
      this.store.update(
        origin,
        (current) => ({
          ...current,
          token: item.token,
          ...(username ? { username } : {}),
          status: "pending",
        }),
        { unforget: request.mode === "joined" },
      );
      void this.refresh(origin);
    }
    return {
      forgotten: this.store.forgottenList(),
      known: this.store
        .list()
        .filter((entry) => entry.token)
        .map((entry) => entry.origin),
    };
  }
}
