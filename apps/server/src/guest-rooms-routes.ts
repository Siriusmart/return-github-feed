/**
 * /api/local/guest-rooms*：我以访客身份加入的别人的房间（见 guest-rooms.ts）。只给房主（本机或房主设备），
 * 不要求本机能管 Agent（云服务器上没开本机 Agent 也能用）。访客凭证不经这些接口回给页面。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  guestRoomsForgetRequestSchema,
  guestRoomsInspectRequestSchema,
  guestRoomsJoinRequestSchema,
  guestRoomsOpenRequestSchema,
  guestRoomsPushMentionsRequestSchema,
  guestRoomsRememberRequestSchema,
  guestRoomsSyncRequestSchema,
  remoteKeySchema,
  serverText,
  type RemoteMention,
  type GuestRoomsOpenResponse,
  type GuestServer,
  type GuestRoomsSyncResponse,
  type GuestServersResponse,
} from "@superhive/protocol";
import { errorText } from "./texts.js";
import { guestOrigin, type GuestRooms } from "./guest-rooms.js";

/** 后台连接（remote/links.ts）、推送开关接的几个钩子；app.ts 接线 */
export type GuestRoomsRouteHooks = {
  /** 一台的设置变了（比如关了飞书推送）：推给本机房主的其他页面 */
  changed?: (server: GuestServer) => void;
  /** 后台连接记的 @ 你的（只在内存里）；没有后台连接时是空的 */
  mentions?: (key?: string) => RemoteMention[];
  /**
   * 加入、忘掉、同步了服务器（后台连接跟着连上、断开）。忘掉的那台不用在这里清：
   * RemotePeers 看着 guest-rooms.json 的改动，自己断开连接、清附件缓存
   */
  serversChanged?: () => void;
  /** 打开了那台的一个房间：后台连接下次进它 */
  opened?: (origin: string, roomId: string) => void;
};

export function registerGuestRoomsRoutes(
  app: FastifyInstance,
  options: GuestRoomsRouteHooks & {
    guestRooms: GuestRooms;
    /** 房主（本机或房主设备）返回 true；不是时已经回了 */
    authorize: (request: FastifyRequest, reply: FastifyReply) => boolean;
    /** 这个请求看来，哪些地址就是本机 Hive（粘贴自己的邀请链接时直接打开，不加入） */
    localOrigins: (request: FastifyRequest) => readonly string[];
  },
): void {
  const { guestRooms, authorize } = options;
  const invalid = (reply: FastifyReply) =>
    reply.code(400).send({ ...errorText(serverText("error.request.invalid")) });
  const isLocalFor = (request: FastifyRequest) => {
    const origins = new Set(options.localOrigins(request));
    return (origin: string) => origins.has(origin);
  };

  app.get(
    "/api/local/guest-rooms",
    async (request, reply): Promise<GuestServersResponse | FastifyReply> => {
      if (!authorize(request, reply)) return reply;
      return { servers: guestRooms.list() };
    },
  );

  app.post("/api/local/guest-rooms/inspect", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const body = guestRoomsInspectRequestSchema.safeParse(request.body);
    if (!body.success) return invalid(reply);
    return { view: (await guestRooms.inspect(body.data.url, isLocalFor(request))) ?? null };
  });

  app.post("/api/local/guest-rooms/join", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const body = guestRoomsJoinRequestSchema.safeParse(request.body);
    if (!body.success) return invalid(reply);
    const { url, username, agentName, exactRoom } = body.data;
    const result = await guestRooms.join(
      {
        url,
        ...(username !== undefined ? { username } : {}),
        ...(agentName !== undefined ? { agentName } : {}),
        ...(exactRoom ? { exactRoom } : {}),
      },
      isLocalFor(request),
    );
    if (result.status === "joined") options.serversChanged?.();
    if (result.status === "joined" && result.identity.kind === "guest")
      request.log.info(
        { guestRoom: { origin: new URL(result.openUrl).origin, roomId: result.identity.roomId } },
        "guest room joined",
      );
    return { result };
  });

  app.post("/api/local/guest-rooms/remember", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const body = guestRoomsRememberRequestSchema.safeParse(request.body);
    if (!body.success) return invalid(reply);
    return { server: (await guestRooms.remember(body.data.url)) ?? null };
  });

  app.post(
    "/api/local/guest-rooms/open",
    async (request, reply): Promise<GuestRoomsOpenResponse | FastifyReply> => {
      if (!authorize(request, reply)) return reply;
      const body = guestRoomsOpenRequestSchema.safeParse(request.body);
      const origin = body.success ? guestOrigin(body.data.origin) : undefined;
      if (!body.success || !origin) return invalid(reply);
      if (!guestRooms.store.get(origin)) {
        return reply.code(404).send({
          ...errorText(serverText("error.guestRooms.notFound")),
          code: "GUEST_SERVER_NOT_FOUND",
        });
      }
      options.opened?.(origin, body.data.roomId);
      return guestRooms.open(origin, body.data.roomId, {
        ...(body.data.sessionId ? { sessionId: body.data.sessionId } : {}),
        ...(body.data.sessionAction ? { sessionAction: body.data.sessionAction } : {}),
      });
    },
  );

  app.post("/api/local/guest-rooms/forget", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const body = guestRoomsForgetRequestSchema.safeParse(request.body);
    const origin = body.success ? guestOrigin(body.data.origin) : undefined;
    if (!origin) return invalid(reply);
    guestRooms.forget(origin);
    options.serversChanged?.();
    request.log.info({ guestRoom: { origin } }, "guest server forgotten");
    return { forgotten: true };
  });

  /** 网页刚打开时拿最近 @ 你的（之后靠 remote.mention 事件）；?key= 只要一台的 */
  app.get<{ Querystring: { key?: string } }>(
    "/api/local/guest-rooms/mentions",
    async (request, reply): Promise<{ mentions: RemoteMention[] } | FastifyReply> => {
      if (!authorize(request, reply)) return reply;
      const key = request.query.key;
      if (key !== undefined && !remoteKeySchema.safeParse(key).success) return invalid(reply);
      return { mentions: options.mentions?.(key) ?? [] };
    },
  );

  /** 这台的人 @ 你时推不推到你的飞书私聊（设置 →「通知」、侧栏那台的右键菜单） */
  app.put(
    "/api/local/guest-rooms/push-mentions",
    async (request, reply): Promise<{ server: GuestServer } | FastifyReply> => {
      if (!authorize(request, reply)) return reply;
      const body = guestRoomsPushMentionsRequestSchema.safeParse(request.body);
      if (!body.success) return invalid(reply);
      const entry = guestRooms.setPushMentions(body.data.key, body.data.enabled);
      if (!entry) {
        return reply.code(404).send({
          ...errorText(serverText("error.guestRooms.notFound")),
          code: "GUEST_SERVER_NOT_FOUND",
        });
      }
      const server = guestRooms.view(entry);
      options.changed?.(server);
      request.log.info(
        { guestRoom: { origin: entry.origin, pushMentions: body.data.enabled } },
        "guest server push mentions changed",
      );
      return { server };
    },
  );

  app.post(
    "/api/local/guest-rooms/sync",
    async (request, reply): Promise<GuestRoomsSyncResponse | FastifyReply> => {
      if (!authorize(request, reply)) return reply;
      const body = guestRoomsSyncRequestSchema.safeParse(request.body);
      if (!body.success) return invalid(reply);
      const result = guestRooms.sync(body.data);
      options.serversChanged?.();
      return result;
    },
  );
}
