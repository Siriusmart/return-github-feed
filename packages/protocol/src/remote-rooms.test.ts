import { describe, expect, it } from "vitest";
import {
  FEDERATION_FEATURES,
  FEDERATION_V,
  REMOTE_MENTION_PREVIEW_MAX,
  guestRoomSessionSchema,
  guestRoomsOpenRequestSchema,
  guestRoomsPushMentionsRequestSchema,
  guestServerSchema,
  knownFederationFeatures,
  metaResponseSchema,
  participantJoinEventSchema,
  remoteKeySchema,
  remoteMentionSchema,
  remoteSourceSchema,
  serverEventSchema,
} from "./index.js";

/** 0.9.6 的对方回的 /api/meta（访客来问）：没有 version、hiveId、federation */
const oldMeta = {
  name: "小明的 Hive",
  roomId: "general",
  httpUrl: "http://10.0.0.2:8787",
  wsUrl: "ws://10.0.0.2:8787/ws",
  mcpUrl: "http://10.0.0.2:8787/mcp",
  feedback: { version: "0.9.6", runMode: "npm" },
};

const hiveId = "0123456789abcdef0123456789abcdef";

const mention = {
  key: "0123456789ab",
  roomId: "design",
  messageId: "6f1c2a4e-8b3d-4c5e-9f7a-1b2c3d4e5f60",
  seq: 42,
  senderName: "小红",
  preview: "@rd 这版设计稿你看一下",
  createdAt: "2026-12-15T07:00:00.000Z",
};

const server = {
  origin: "http://10.0.0.2:8787",
  key: "0123456789ab",
  host: "10.0.0.2:8787",
  name: "小明的 Hive",
  username: "rd",
  expiresAt: null,
  rooms: [
    { id: "design", name: "设计评审", unread: true, lastActivityAt: "2026-12-15T07:00:00.000Z" },
  ],
  refreshedAt: "2026-12-15T07:00:01.000Z",
  status: "ok",
  addedAt: "2026-12-15T06:00:00.000Z",
  pushMentions: true,
};

describe("对方的 /api/meta", () => {
  it("老对方不带 version、hiveId、federation 也能过", () => {
    const parsed = metaResponseSchema.parse(oldMeta);
    expect(parsed.name).toBe("小明的 Hive");
    expect(parsed.version).toBeUndefined();
    expect(parsed.hiveId).toBeUndefined();
    expect(parsed.federation).toBeUndefined();
  });

  it("新对方报版本、Hive ID 和能力清单", () => {
    const parsed = metaResponseSchema.parse({
      ...oldMeta,
      version: "0.9.8",
      hiveId,
      federation: { v: FEDERATION_V, features: [...FEDERATION_FEATURES] },
    });
    expect(parsed.version).toBe("0.9.8");
    expect(parsed.hiveId).toBe(hiveId);
    expect(parsed.federation).toEqual({ v: 1, features: ["read", "presence.background"] });
  });

  it("能力清单里有不认识的名字不报错，原样留着，取认识的时忽略", () => {
    const parsed = metaResponseSchema.parse({
      ...oldMeta,
      federation: { v: 1, features: ["read", "send", "multi-room", "presence.background"] },
    });
    expect(parsed.federation?.features).toEqual([
      "read",
      "send",
      "multi-room",
      "presence.background",
    ]);
    expect(knownFederationFeatures(parsed.federation!.features)).toEqual([
      "read",
      "presence.background",
    ]);
  });

  it("比本机新的大版本也照收，由本机定档位", () => {
    const parsed = metaResponseSchema.parse({ ...oldMeta, federation: { v: 2, features: [] } });
    expect(parsed.federation?.v).toBe(2);
  });

  it("这几样格式不对时当作没报，整份 meta 照样能用", () => {
    const parsed = metaResponseSchema.parse({
      ...oldMeta,
      version: 98,
      hiveId: "not-a-hive-id",
      federation: { v: "1", features: "read" },
    });
    expect(parsed.name).toBe("小明的 Hive");
    expect(parsed.version).toBeUndefined();
    expect(parsed.hiveId).toBeUndefined();
    expect(parsed.federation).toBeUndefined();
  });
});

describe("participant.join 的后台标记", () => {
  const join = {
    type: "participant.join",
    username: "rd",
    participantType: "human",
    roomId: "design",
    token: "hvs_guest-token",
  };

  it("老的加入不带 background 照样能过", () => {
    expect(participantJoinEventSchema.parse(join).background).toBeUndefined();
  });

  it("带 background: true", () => {
    expect(participantJoinEventSchema.parse({ ...join, background: true }).background).toBe(true);
  });

  it("background 格式不对时当作没带，不拦加入", () => {
    const parsed = participantJoinEventSchema.parse({ ...join, background: "yes" });
    expect(parsed.username).toBe("rd");
    expect(parsed.background).toBeUndefined();
  });
});

describe("对方服务器的编号", () => {
  it("是 12 位小写十六进制", () => {
    expect(remoteKeySchema.safeParse("0123456789ab").success).toBe(true);
    expect(remoteKeySchema.safeParse("abcdefabcdef").success).toBe(true);
  });

  it("长短不对、大写、不是十六进制、带路径的都不认", () => {
    for (const bad of [
      "",
      "0123456789a",
      "0123456789abc",
      "0123456789AB",
      "0123456789ag",
      "../../etc/pwd",
      "0123456789ab/",
    ]) {
      expect(remoteKeySchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it("请求、事件里的编号也按这个格式校验", () => {
    expect(
      guestRoomsPushMentionsRequestSchema.safeParse({ key: "0123456789ab", enabled: false })
        .success,
    ).toBe(true);
    expect(
      guestRoomsPushMentionsRequestSchema.safeParse({ key: "http://10.0.0.2:8787", enabled: false })
        .success,
    ).toBe(false);
    expect(remoteMentionSchema.safeParse({ ...mention, key: "0123456789AB" }).success).toBe(false);
  });
});

describe("本机推给房主页面的事件", () => {
  it("guest-rooms.changed 带一台的全量", () => {
    const event = serverEventSchema.parse({ type: "guest-rooms.changed", server });
    expect(event).toEqual({ type: "guest-rooms.changed", server });
  });

  it("GuestServer 要有编号和飞书开关", () => {
    const withoutKey: Record<string, unknown> = { ...server };
    delete withoutKey.key;
    const withoutPush: Record<string, unknown> = { ...server };
    delete withoutPush.pushMentions;
    expect(guestServerSchema.safeParse(withoutKey).success).toBe(false);
    expect(guestServerSchema.safeParse(withoutPush).success).toBe(false);
    expect(guestServerSchema.safeParse({ ...server, tier: "basic", mentions: 2 }).success).toBe(
      true,
    );
    expect(guestServerSchema.safeParse({ ...server, tier: "unknown" }).success).toBe(false);
  });

  it("remote.mention 带一条摘要", () => {
    const event = serverEventSchema.parse({
      type: "remote.mention",
      mention,
      hiveName: "小明的 Hive",
      roomName: "设计评审",
    });
    expect(event).toEqual({
      type: "remote.mention",
      mention,
      hiveName: "小明的 Hive",
      roomName: "设计评审",
    });
  });

  it("摘要的正文不超过上限", () => {
    const preview = "字".repeat(REMOTE_MENTION_PREVIEW_MAX);
    expect(remoteMentionSchema.safeParse({ ...mention, preview }).success).toBe(true);
    expect(remoteMentionSchema.safeParse({ ...mention, preview: `${preview}字` }).success).toBe(
      false,
    );
  });
});

describe("打开别人的房间要的东西", () => {
  it("不带访客令牌：多给的字段丢掉", () => {
    const parsed = remoteSourceSchema.parse({
      key: "0123456789ab",
      origin: "http://10.0.0.2:8787",
      username: "rd",
      tier: "basic",
      features: [],
      token: "hvs_guest-token",
    });
    expect(parsed).not.toHaveProperty("token");
    expect(parsed.tier).toBe("basic");
  });
});

describe("远程房间子会话摘要与打开定位", () => {
  const subId = "11111111-2222-4333-8444-555555555555";

  it("GuestRoomEntry 可选携带 sessions，兼容老版本不带 sessions", () => {
    const withSessions = {
      ...server,
      rooms: [
        {
          ...server.rooms[0]!,
          sessions: [
            { id: "main", title: "", archived: false, firstSeq: 0, latestSeq: 10, unread: false },
            {
              id: subId,
              title: "设计评审子话题",
              archived: false,
              firstSeq: 11,
              latestSeq: 15,
              unread: true,
            },
          ],
        },
      ],
    };
    expect(guestServerSchema.safeParse(server).success).toBe(true);
    expect(guestServerSchema.safeParse(withSessions).success).toBe(true);
    expect(
      guestRoomSessionSchema.safeParse({
        id: "not-a-uuid",
        title: "bad",
        archived: false,
        firstSeq: 0,
        latestSeq: 0,
        unread: false,
      }).success,
    ).toBe(false);
  });

  it("guestRoomsOpenRequestSchema 支持可选 sessionId 和 sessionAction", () => {
    expect(
      guestRoomsOpenRequestSchema.safeParse({
        origin: "http://10.0.0.2:8787",
        roomId: "design",
      }).success,
    ).toBe(true);
    expect(
      guestRoomsOpenRequestSchema.safeParse({
        origin: "http://10.0.0.2:8787",
        roomId: "design",
        sessionId: subId,
      }).success,
    ).toBe(true);
    expect(
      guestRoomsOpenRequestSchema.safeParse({
        origin: "http://10.0.0.2:8787",
        roomId: "design",
        sessionAction: "all",
      }).success,
    ).toBe(true);
    expect(
      guestRoomsOpenRequestSchema.safeParse({
        origin: "http://10.0.0.2:8787",
        roomId: "design",
        sessionId: "../bad",
      }).success,
    ).toBe(false);
    expect(
      guestRoomsOpenRequestSchema.safeParse({
        origin: "http://10.0.0.2:8787",
        roomId: "design",
        sessionAction: "delete",
      }).success,
    ).toBe(false);
  });
});
