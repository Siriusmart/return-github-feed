import type { AddressInfo } from "node:net";
import {
  FEDERATION_FEATURES,
  FEDERATION_V,
  metaResponseSchema,
  type Participant,
  type ServerEvent,
} from "@superhive/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { Peer } from "./test-peer.js";

/**
 * 别人的房间用本机界面来画（docs/research/remote-rooms-native-ui.md「块 A：对方那边」）：这台 Hive 当「对方」，
 * 别的 Hive 用访客身份连进来。/api/meta 报版本号、Hive ID 和能力清单；participant.join 带 background 的后台连接
 * 不算在线、不当成正在看这个房间、不建成员记录，@ 照常推给它。
 *
 * 两台 Hive 都在这台电脑上时，访客那边的请求要带转发头（同 guest-room-post.test.ts），不然回环地址会被当成房主
 */
const OWNER = { Authorization: "Bearer test-token" };
const FORWARDED = { "x-forwarded-for": "10.0.0.5" };
const asGuest = (token: string) => ({ Authorization: `Bearer ${token}`, ...FORWARDED });

type Event<T extends ServerEvent["type"]> = Extract<ServerEvent, { type: T }>;
const is =
  <T extends ServerEvent["type"]>(type: T, match: (event: Event<T>) => boolean = () => true) =>
  (event: ServerEvent): event is Event<T> =>
    event.type === type && match(event as Event<T>);

/** 这个人的在线变化（发消息的人自己也会因为「最近活跃」变了收到一条 presence.changed，不算） */
const presenceOf = (username: string) =>
  is("presence.changed", (event) => event.participant.username === username);

/** 等到收到这样一条（不从 peer.events 里拿走） */
async function waitFor(peer: Peer, predicate: (event: ServerEvent) => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!peer.events.some(predicate)) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the WebSocket event.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("别的 Hive 来连：能力清单和后台连接", () => {
  const closers: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });

  async function start(options: { nearby?: boolean } = {}) {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      ...(options.nearby
        ? {
            // 只听 127.0.0.1：附近的 SuperHive 不开 mDNS 套接字，Hive ID 照样有
            nearby: {
              port: 8787,
              listenHost: "127.0.0.1",
              mdns: () => {
                throw new Error("只听本机时不该开 mDNS");
              },
              computerName: async () => "测试机",
            },
          }
        : {}),
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    closers.push(() => app.close());
    const port = (app.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    const api = async (
      method: string,
      url: string,
      body?: unknown,
      headers: Record<string, string> = OWNER,
    ) => {
      const response = await fetch(`${base}${url}`, {
        method,
        headers: {
          ...headers,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };

    /** 访客兑换邀请；给了 currentToken 时是同一个访客再进一个房间 */
    const redeem = async (roomId: string, username: string, currentToken?: string) => {
      const created = await api("POST", `/api/rooms/${roomId}/invites`, {
        expiresInMinutes: 60,
        allowAgents: false,
      });
      expect(created.status).toBe(201);
      const redeemed = await api(
        "POST",
        "/api/invites/redeem",
        { token: created.body.token, username, ...(currentToken ? { currentToken } : {}) },
        FORWARDED,
      );
      expect(redeemed.status).toBe(200);
      return redeemed.body.token as string;
    };

    /** 连上、发 participant.join；waitSnapshot 为假时不等快照（加入会被拒的） */
    const connect = async (
      join: {
        username: string;
        participantType: "human" | "agent";
        roomId: string;
        token?: string;
        background?: boolean;
      },
      headers?: Record<string, string>,
    ) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`, headers);
      closers.push(() => peer.socket.close());
      peer.send({ type: "participant.join", token: "test-token", ...join });
      return peer;
    };
    const join = async (...args: Parameters<typeof connect>) => {
      const peer = await connect(...args);
      const snapshot = (await peer.next(is("room.snapshot"))) as Event<"room.snapshot">;
      return { peer, snapshot };
    };

    /** 发一条，等它回来；回来的那条留在 peer.events 里，好拿它当分界（见 upTo） */
    const say = async (peer: Peer, content: string) => {
      const clientMessageId = `m-${Math.random().toString(36).slice(2)}`;
      peer.send({ type: "message.send", content, clientMessageId });
      const mine = is(
        "message.created",
        (event) => event.message.clientMessageId === clientMessageId,
      );
      await waitFor(peer, mine);
      return peer.events.find(mine)!.message;
    };

    const members = async (roomId: string) =>
      (await api("GET", `/api/rooms/${roomId}/participants`)).body.participants as Participant[];

    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    return { api, redeem, connect, join, say, members, localSecret };
  }

  /**
   * 等到 marker 那条，返回它和它之前收到的。同一条连接上的事件按顺序到：marker 到了，在它之前该到的也都到了
   */
  async function upTo<T extends ServerEvent>(
    peer: Peer,
    marker: (event: ServerEvent) => event is T,
  ): Promise<{ before: ServerEvent[]; marker: T }> {
    await waitFor(peer, marker);
    const index = peer.events.findIndex(marker);
    const taken = peer.events.splice(0, index + 1);
    return { before: taken.slice(0, index), marker: taken[index] as T };
  }

  /** 后台连接只能发心跳：发完再发一个必然回错的 room.switch，等到这个错就知道心跳已经处理完了 */
  async function heartbeat(peer: Peer) {
    peer.send({ type: "presence.heartbeat" });
    peer.send({ type: "room.switch", roomId: "general" });
    await peer.next(is("error", (event) => event.code === "BACKGROUND_READ_ONLY"));
  }

  describe("/api/meta", () => {
    it("版本号和能力清单谁来问都给；Hive ID 和附近的 SuperHive 是同一个，只给带着有效凭证的", async () => {
      const { api, redeem, localSecret } = await start({ nearby: true });
      const health = await api("GET", "/health", undefined, FORWARDED);
      expect(health.body.version).toMatch(/^\d+\.\d+\.\d+/);
      const hiveId = (await api("GET", "/api/nearby")).body.state.id as string;
      expect(hiveId).toMatch(/^[0-9a-f]{32}$/);

      const anonymous = (await api("GET", "/api/meta", undefined, FORWARDED)).body;
      expect(anonymous).toMatchObject({
        version: health.body.version,
        federation: { v: 1, features: ["read", "presence.background"] },
      });
      expect(anonymous.feedback.version).toBe(anonymous.version);
      expect(anonymous).not.toHaveProperty("hiveId");
      expect(anonymous).not.toHaveProperty("joinToken");
      expect(
        (await api("GET", "/api/meta", undefined, { ...FORWARDED, Authorization: "Bearer nope" }))
          .body,
      ).not.toHaveProperty("hiveId");

      const guest = (
        await api("GET", "/api/meta", undefined, asGuest(await redeem("general", "alice")))
      ).body;
      expect(guest).toMatchObject({ hiveId, federation: anonymous.federation });
      expect(guest).not.toHaveProperty("joinToken");
      // 本机 Hive 按 protocol 的格式校验：三样都留得下来，和约定的版本、能力项一致
      expect(metaResponseSchema.parse(guest)).toMatchObject({
        version: health.body.version,
        hiveId,
        federation: { v: FEDERATION_V, features: [...FEDERATION_FEATURES] },
      });
      expect(
        (await api("GET", "/api/meta", undefined, { ...OWNER, ...FORWARDED })).body,
      ).toMatchObject({ hiveId, version: health.body.version });
      // 无凭证回环访问不给 hiveId；带本机凭证的本机房主给 hiveId
      expect((await api("GET", "/api/meta", undefined, {})).body).not.toHaveProperty("hiveId");
      expect(
        (await api("GET", "/api/meta", undefined, { "x-hive-owner": localSecret })).body.hiveId,
      ).toBe(hiveId);
    });

    it("没开附近的 SuperHive：没有 Hive ID，版本号和能力清单照样报", async () => {
      const { api } = await start();
      const meta = (await api("GET", "/api/meta")).body;
      expect(meta).not.toHaveProperty("hiveId");
      expect(meta).toMatchObject({
        version: expect.stringMatching(/^\d+\.\d+\.\d+/),
        federation: { v: 1, features: ["read", "presence.background"] },
      });
    });
  });

  describe("participant.join 带 background", () => {
    it("从没来过的访客：不算在线，房间里收不到 presence.changed、room.activity，在线人数不变，成员列表里没有他，断开时也没有", async () => {
      const { api, redeem, join, say, members } = await start();
      expect((await api("POST", "/api/rooms", { id: "design" })).status).toBe(201);
      const aliceToken = await redeem("design", "alice");
      const { peer: ownerInDesign } = await join({
        username: "rd",
        participantType: "human",
        roomId: "design",
      });
      const { peer: ownerInGeneral } = await join({
        username: "rd",
        participantType: "human",
        roomId: "general",
      });

      // 加入前的在线人数：分界消息带出来的 room.activity 里有
      const first = await say(ownerInDesign, "加入前");
      const onlineBefore = (
        await upTo(
          ownerInGeneral,
          is(
            "room.activity",
            (event) => event.roomId === "design" && event.latestSeq === first.seq,
          ),
        )
      ).marker.onlineCount;
      ownerInDesign.events.splice(0);

      const { peer: background, snapshot } = await join(
        {
          username: "alice",
          participantType: "human",
          roomId: "design",
          token: aliceToken,
          background: true,
        },
        FORWARDED,
      );
      // 照常回快照，当作加入成功；自己是离线的，成员里没有自己
      expect(snapshot.self).toMatchObject({ username: "alice", type: "human", status: "offline" });
      expect(snapshot.participants.map((item) => item.username)).not.toContain("alice");
      expect(snapshot.messages.map((item) => item.content)).toContain("加入前");

      const second = await say(ownerInDesign, "加入后");
      const inDesign = await upTo(
        ownerInDesign,
        is("message.created", (event) => event.message.id === second.id),
      );
      expect(inDesign.before.filter(presenceOf("alice"))).toEqual([]);
      const inGeneral = await upTo(
        ownerInGeneral,
        is("room.activity", (event) => event.roomId === "design" && event.latestSeq === second.seq),
      );
      // 它加入时没有发 room.activity：分界之前一条都没有
      expect(inGeneral.before.filter((event) => event.type === "room.activity")).toEqual([]);
      expect(inGeneral.marker.onlineCount).toBe(onlineBefore);
      // 它照常收到房间里的新消息
      await background.next(is("message.created", (event) => event.message.id === second.id));
      expect((await members("design")).map((item) => item.username)).not.toContain("alice");

      // 心跳也不让它变成在线
      await heartbeat(background);
      // 断开：同样不碰在线状态
      background.socket.close();
      await background.waitClosed();
      const third = await say(ownerInDesign, "断开后");
      const afterClose = await upTo(
        ownerInDesign,
        is("message.created", (event) => event.message.id === third.id),
      );
      expect(afterClose.before.filter(presenceOf("alice"))).toEqual([]);
      const afterCloseGeneral = await upTo(
        ownerInGeneral,
        is("room.activity", (event) => event.roomId === "design" && event.latestSeq === third.seq),
      );
      expect(afterCloseGeneral.before.filter((event) => event.type === "room.activity")).toEqual(
        [],
      );
      expect(afterCloseGeneral.marker.onlineCount).toBe(onlineBefore);
      expect((await members("design")).map((item) => item.username)).not.toContain("alice");
      // 房间、成员都没因为它多出来
      expect(
        ((await api("GET", "/api/rooms")).body.rooms as Array<{ id: string }>).map(
          (room) => room.id,
        ),
      ).toEqual(expect.arrayContaining(["general", "design"]));
    });

    it("来过的人：沿用他原来的成员记录，不把他变成在线；他的网页关了照常下线，后台连接不替他撑着", async () => {
      const { redeem, join, say, members } = await start();
      const aliceToken = await redeem("general", "alice");
      const { peer: owner } = await join({
        username: "rd",
        participantType: "human",
        roomId: "general",
      });
      const { peer: page } = await join(
        { username: "alice", participantType: "human", roomId: "general", token: aliceToken },
        FORWARDED,
      );
      const online = (await owner.next(
        is("presence.changed", (event) => event.participant.username === "alice"),
      )) as Event<"presence.changed">;
      expect(online.participant.status).toBe("online");

      const { peer: background, snapshot } = await join(
        {
          username: "alice",
          participantType: "human",
          roomId: "general",
          token: aliceToken,
          background: true,
        },
        FORWARDED,
      );
      expect(snapshot.self.id).toBe(online.participant.id);

      // 网页关了：照常下线，房间里看到 presence.changed
      page.socket.close();
      const offline = (await owner.next(
        is("presence.changed", (event) => event.participant.username === "alice"),
      )) as Event<"presence.changed">;
      expect(offline.participant.status).toBe("offline");

      // 后台连接的心跳不把他拉回在线
      await heartbeat(background);
      const marker = await say(owner, "分界");
      const seen = await upTo(
        owner,
        is("message.created", (event) => event.message.id === marker.id),
      );
      expect(seen.before.filter(presenceOf("alice"))).toEqual([]);
      expect((await members("general")).find((item) => item.username === "alice")).toMatchObject({
        id: online.participant.id,
        status: "offline",
      });
    });

    it("@ 他：它加入的房间和别的房间都推 mention；它在这台的已读位置不动", async () => {
      const { api, redeem, join, say } = await start();
      expect((await api("POST", "/api/rooms", { id: "design" })).status).toBe(201);
      const aliceToken = await redeem("general", "alice");
      await redeem("design", "alice", aliceToken);
      const readState = async () =>
        (await api("GET", "/api/read-state", undefined, asGuest(aliceToken))).body.rooms;
      const readBefore = await readState();

      const { peer: background } = await join(
        {
          username: "alice",
          participantType: "human",
          roomId: "design",
          token: aliceToken,
          background: true,
        },
        FORWARDED,
      );
      // 对照：同一个人在 design 开着的普通网页，design 里 @ 他的照旧只收 message.created
      const { peer: page } = await join(
        { username: "alice", participantType: "human", roomId: "design", token: aliceToken },
        FORWARDED,
      );
      const { peer: ownerInDesign } = await join({
        username: "rd",
        participantType: "human",
        roomId: "design",
      });
      const { peer: ownerInGeneral } = await join({
        username: "rd",
        participantType: "human",
        roomId: "general",
      });

      const here = await say(ownerInDesign, "@alice 看一下设计稿");
      const there = await say(ownerInGeneral, "@alice 通用里也有一件");

      const pushedHere = await background.next(
        is("mention", (event) => event.messageId === here.id),
      );
      expect(pushedHere).toMatchObject({ roomId: "design", seq: here.seq, senderName: "rd" });
      // 它加入的房间：message.created 也照常收（本机按消息 ID 去重）
      await background.next(is("message.created", (event) => event.message.id === here.id));
      const pushedThere = await background.next(
        is("mention", (event) => event.messageId === there.id),
      );
      expect(pushedThere).toMatchObject({ roomId: "general", seq: there.seq });

      // 普通网页：只有 general 那条推了 mention
      await page.next(is("mention", (event) => event.messageId === there.id));
      expect(page.events.filter(is("mention"))).toEqual([]);

      expect(await readState()).toEqual(readBefore);
    });

    it("换房间、发消息都回错：它还在原来的房间，消息没发出去", async () => {
      const { api, redeem, join, say } = await start();
      expect((await api("POST", "/api/rooms", { id: "design" })).status).toBe(201);
      const aliceToken = await redeem("design", "alice");
      await redeem("general", "alice", aliceToken);
      const { peer: background } = await join(
        {
          username: "alice",
          participantType: "human",
          roomId: "design",
          token: aliceToken,
          background: true,
        },
        FORWARDED,
      );
      const { peer: owner } = await join({
        username: "rd",
        participantType: "human",
        roomId: "design",
      });

      background.send({ type: "room.switch", roomId: "general" });
      expect(
        await background.next(is("error", (event) => event.code === "BACKGROUND_READ_ONLY")),
      ).toBeTruthy();
      background.send({ type: "message.send", content: "后台连接说话", clientMessageId: "bg-1" });
      expect(
        await background.next(is("error", (event) => event.code === "BACKGROUND_READ_ONLY")),
      ).toMatchObject({ clientMessageId: "bg-1" });

      // 还在 design：收得到 design 的新消息，没有换房间的快照
      const marker = await say(owner, "还在吗");
      const seen = await upTo(
        background,
        is("message.created", (event) => event.message.id === marker.id),
      );
      expect(seen.before.filter((event) => event.type === "room.snapshot")).toEqual([]);
      const history = (await api("GET", "/api/rooms/design/messages")).body.messages as Array<{
        content: string;
      }>;
      expect(history.map((item) => item.content)).not.toContain("后台连接说话");
    });

    it("只认人：Agent 带了照旧当普通连接，上线照常广播", async () => {
      const { join, members } = await start();
      const { peer: owner } = await join({
        username: "rd",
        participantType: "human",
        roomId: "general",
      });
      await join({
        username: "helper",
        participantType: "agent",
        roomId: "general",
        background: true,
      });
      const online = (await owner.next(
        is("presence.changed", (event) => event.participant.username === "helper"),
      )) as Event<"presence.changed">;
      expect(online.participant.status).toBe("online");
      expect((await members("general")).find((item) => item.username === "helper")?.status).toBe(
        "online",
      );
    });

    it("不顺手建房间；名字是房间里的 Agent 时不让用", async () => {
      const { api, connect, join } = await start();
      const missing = await connect({
        username: "rd",
        participantType: "human",
        roomId: "nowhere",
        background: true,
      });
      expect(await missing.next(is("error"))).toMatchObject({ code: "ROOM_NOT_FOUND" });
      await missing.waitClosed();
      expect(
        ((await api("GET", "/api/rooms")).body.rooms as Array<{ id: string }>).map(
          (room) => room.id,
        ),
      ).not.toContain("nowhere");

      await join({ username: "helper", participantType: "agent", roomId: "general" });
      const taken = await connect({
        username: "helper",
        participantType: "human",
        roomId: "general",
        background: true,
      });
      expect(await taken.next(is("error"))).toMatchObject({ code: "USERNAME_TAKEN" });
    });
  });
});
