/**
 * 本机 Hive 记着的「我以访客身份加入的别人的房间」（/api/local/guest-rooms*，见 apps/server/src/guest-rooms.ts）：
 * 网页版侧栏列出它们，「加入别人的房间」面板在浏览器里也能查邀请、一次加入，点开房间不用再填名字。
 * 只有房主（本机或房主设备）能用；旧版 Server 没有这些接口时抛 404 的错误，调用方当这一块不存在。
 * 回来的东西是本机 Hive 从别人的服务器上拿的：面板那两样照样过 desktop-bridge 的 sanitizeJoinView / sanitizeJoinResult。
 */
import {
  REMOTE_KEY_PATTERN,
  remoteMentionSchema,
  remoteTierSchema,
  type GuestRoomSession,
  type GuestRoomsOpenResponse,
  type GuestServer,
  type GuestServersResponse,
  type RemoteMention,
} from "@superhive/protocol";

export type GuestRoomsOpenOptions = {
  sessionId?: string | undefined;
  sessionAction?: "all" | "create" | undefined;
};

export type GuestRoomsApi = {
  list(): Promise<GuestServer[]>;
  /** 面板粘贴了链接：会把你带到哪里（形状和桌面端的 inspect 一样，没认出来是 null） */
  inspect(url: string): Promise<unknown>;
  /** 面板里点了「加入」（形状和桌面端的 join 一样）；成功时 openUrl 带着交接码 */
  join(request: {
    url: string;
    username?: string;
    agentName?: string;
    exactRoom?: boolean;
  }): Promise<unknown>;
  /** 对方是老版本、连不上，面板照原来的方式打开链接：把房间记进侧栏 */
  remember(url: string): Promise<void>;
  /** 点开一个房间：带交接码的地址（对方老版本、身份没了时是原来的地址；可选定位到子会话或全部/新建会话） */
  open(
    origin: string,
    roomId: string,
    options?: GuestRoomsOpenOptions,
  ): Promise<GuestRoomsOpenResponse>;
  /** 忘掉这台服务器：本机 Hive 记的身份和房间都删掉 */
  forget(origin: string): Promise<void>;
  /**
   * 最近 @ 你的（后台连接记的，新的在前，每台最多 50 条，含已经看过的）：网页刚打开时拿一次，之后靠 remote.mention。
   * 本机 Hive 比网页旧、没有后台连接时 404
   */
  mentions(): Promise<RemoteMention[]>;
  /** 这台的人 @ 你时推不推到飞书私聊；回这台的新样子（本机 Hive 忘了这台时 404） */
  setPushMentions(key: string, enabled: boolean): Promise<GuestServer | undefined>;
};

type Request = (path: string, init?: RequestInit) => Promise<Response>;

export function createGuestRoomsApi(request: Request): GuestRoomsApi {
  const post = (path: string, body: unknown) =>
    request(path, { method: "POST", body: JSON.stringify(body) });
  return {
    list: async () =>
      ((await (await request("/api/local/guest-rooms")).json()) as GuestServersResponse).servers,
    inspect: async (url) =>
      ((await (await post("/api/local/guest-rooms/inspect", { url })).json()) as { view: unknown })
        .view,
    join: async (body) =>
      ((await (await post("/api/local/guest-rooms/join", body)).json()) as { result: unknown })
        .result,
    remember: async (url) => {
      await post("/api/local/guest-rooms/remember", { url });
    },
    open: async (origin, roomId, options) =>
      (await (
        await post("/api/local/guest-rooms/open", {
          origin,
          roomId,
          ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
          ...(options?.sessionAction ? { sessionAction: options.sessionAction } : {}),
        })
      ).json()) as GuestRoomsOpenResponse,
    forget: async (origin) => {
      await post("/api/local/guest-rooms/forget", { origin });
    },
    mentions: async () =>
      sanitizeRemoteMentions(
        (
          (await (await request("/api/local/guest-rooms/mentions")).json()) as {
            mentions?: unknown;
          }
        ).mentions,
      ),
    setPushMentions: async (key, enabled) =>
      sanitizeGuestServers([
        (
          (await (
            await request("/api/local/guest-rooms/push-mentions", {
              method: "PUT",
              body: JSON.stringify({ key, enabled }),
            })
          ).json()) as { server?: unknown }
        ).server,
      ])[0],
  };
}

/** 本机 Hive 回的 @ 你的摘要再核一遍格式：不对的那条不要（名字、正文只当纯文本显示） */
export function sanitizeRemoteMentions(value: unknown): RemoteMention[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    const parsed = remoteMentionSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

const changeListeners = new Set<() => void>();

/** 加入、记下了别人的房间（面板里）：侧栏马上重新拉一次，不用等下一次轮询 */
export function notifyGuestRoomsChanged(): void {
  for (const listener of changeListeners) listener();
}

export function onGuestRoomsChanged(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

/**
 * 本机 Hive 回的列表再核一遍形状：字段不对的整条不要（名字、房间名只当纯文本显示）。
 * key 是这台的编号（本机转接的地址 /remote/编号/…）；本机 Hive 比网页旧、没报编号时是空串，这台不能用本机界面打开
 */
export function sanitizeGuestServers(value: unknown): GuestServer[] {
  if (!Array.isArray(value)) return [];
  const statuses = new Set(["ok", "pending", "unreachable", "ended", "legacy"]);
  const tiers = new Set<string>(remoteTierSchema.options);
  return value.flatMap((item: unknown) => {
    const server = item as Partial<GuestServer> | null;
    if (
      !server ||
      typeof server.origin !== "string" ||
      typeof server.host !== "string" ||
      !Array.isArray(server.rooms) ||
      typeof server.status !== "string" ||
      !statuses.has(server.status)
    )
      return [];
    let origin: string;
    try {
      const url = new URL(server.origin);
      if (url.protocol !== "http:" && url.protocol !== "https:") return [];
      origin = url.origin;
    } catch {
      return [];
    }
    const sessionIdPattern =
      /^(?:main|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
    const sanitizeSessions = (raw: unknown): GuestRoomSession[] | undefined => {
      if (!Array.isArray(raw)) return undefined;
      const out: GuestRoomSession[] = [];
      const seen = new Set<string>();
      const seq = (n: unknown) =>
        typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0;
      for (const entry of raw) {
        if (!entry || typeof entry !== "object") continue;
        const s = entry as Partial<GuestRoomSession>;
        if (typeof s.id !== "string" || !sessionIdPattern.test(s.id)) continue;
        const id = s.id === "main" ? "main" : s.id.toLowerCase();
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          title:
            id === "main" ? "" : typeof s.title === "string" && s.title ? s.title : id.slice(-6),
          archived: s.archived === true,
          firstSeq: seq(s.firstSeq),
          latestSeq: seq(s.latestSeq),
          unread: s.unread === true,
        });
        if (out.length >= 50) break;
      }
      return out.length ? out : undefined;
    };
    const rooms = server.rooms.flatMap((room) => {
      if (
        !room ||
        typeof room.id !== "string" ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(room.id) ||
        typeof room.name !== "string"
      )
        return [];
      const sessions = sanitizeSessions(room.sessions);
      return [
        {
          id: room.id,
          name: room.name,
          unread: room.unread === true,
          ...(typeof room.lastActivityAt === "string"
            ? { lastActivityAt: room.lastActivityAt }
            : {}),
          ...(sessions ? { sessions } : {}),
        },
      ];
    });
    const tier =
      typeof server.tier === "string" && tiers.has(server.tier) ? server.tier : undefined;
    return [
      {
        origin,
        key:
          typeof server.key === "string" && REMOTE_KEY_PATTERN.test(server.key) ? server.key : "",
        host: server.host,
        ...(typeof server.name === "string" && server.name ? { name: server.name } : {}),
        ...(typeof server.username === "string" ? { username: server.username } : {}),
        ...(server.expiresAt === null || typeof server.expiresAt === "string"
          ? { expiresAt: server.expiresAt }
          : {}),
        rooms,
        ...(typeof server.refreshedAt === "string" ? { refreshedAt: server.refreshedAt } : {}),
        status: server.status,
        addedAt: typeof server.addedAt === "string" ? server.addedAt : "",
        ...(tier ? { tier } : {}),
        ...(typeof server.mentions === "number" &&
        Number.isInteger(server.mentions) &&
        server.mentions >= 0
          ? { mentions: server.mentions }
          : {}),
        // 还没看的 @ 在哪几个房间：只留像房间 ID 的；老的本机 Hive 没有，网页按条数估
        ...(Array.isArray(server.mentionRooms)
          ? {
              mentionRooms: [
                ...new Set(
                  server.mentionRooms.filter(
                    (id): id is string =>
                      typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id),
                  ),
                ),
              ].slice(0, 500),
            }
          : {}),
        // 老的本机 Hive 没有这一项：和默认一样当开着
        pushMentions: server.pushMentions !== false,
      },
    ];
  });
}
