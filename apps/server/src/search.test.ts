import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { ChatMessage, SearchMember } from "@superhive/protocol";
import { buildApp } from "./app.js";
import { Peer } from "./test-peer.js";

const OWNER = { Authorization: "Bearer test-token", "Content-Type": "application/json" };

describe("GET /api/search 与 /api/search/members", () => {
  let close: (() => Promise<void>) | undefined;
  const peers: Peer[] = [];
  afterEach(async () => {
    for (const peer of peers.splice(0)) peer.socket.close();
    await close?.();
    close = undefined;
  });

  async function start() {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    close = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    const api = async (method: string, url: string, body?: unknown, headers: object = OWNER) => {
      const plain = { ...(headers as Record<string, string>) };
      if (body === undefined) delete plain["Content-Type"];
      const response = await fetch(`http://127.0.0.1:${port}${url}`, {
        method,
        headers: plain,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const join = async (
      username: string,
      participantType: "human" | "agent",
      roomId = "general",
      token = "test-token",
      features?: string[],
    ) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      peer.send({
        type: "participant.join",
        username,
        participantType,
        roomId,
        token,
        ...(features ? { features } : {}),
      });
      await peer.next((event) => event.type === "room.snapshot");
      return peer;
    };
    const say = async (peer: Peer, content: string, sessionId?: string) => {
      const clientMessageId = crypto.randomUUID();
      peer.send({
        type: "message.send",
        clientMessageId,
        content,
        ...(sessionId ? { sessionId } : {}),
      });
      await peer.next(
        (event) =>
          event.type === "message.created" && event.message.clientMessageId === clientMessageId,
      );
    };
    const guest = async (username: string) => {
      const invite = (await api("POST", "/api/rooms/general/invites", { expiresInMinutes: 60 }))
        .body as { token: string };
      const redeemed = await api(
        "POST",
        "/api/invites/redeem",
        { token: invite.token, username },
        { "Content-Type": "application/json" },
      );
      return { Authorization: `Bearer ${redeemed.body.token as string}` };
    };
    return { api, join, say, guest };
  }

  const contents = (body: Record<string, any>) =>
    (body.messages as ChatMessage[]).map((message) => `${message.roomId}:${message.content}`);

  it("按关键词、房间、发送人组合筛选，只给房间或发送人时按时间倒序列出", async () => {
    const { api, join, say } = await start();
    await api("POST", "/api/rooms", { id: "design", name: "design" });
    const alice = await join("Alice", "human");
    const bob = await join("Bob", "human", "design");
    await say(alice, "登录接口第一版");
    await say(bob, "登录接口草图");
    await say(alice, "部署好了");
    const search = async (query: string) => (await api("GET", `/api/search?${query}`)).body;

    expect(contents(await search("q=登录接口"))).toEqual([
      "design:登录接口草图",
      "general:登录接口第一版",
    ]);
    expect(contents(await search("q=登录接口&roomId=general"))).toEqual(["general:登录接口第一版"]);
    expect(contents(await search("q=登录&sender=bob"))).toEqual(["design:登录接口草图"]);
    expect(contents(await search("sender=alice"))).toEqual([
      "general:部署好了",
      "general:登录接口第一版",
    ]);
    // 网页清掉筛选时可能带着空参数：当作没给
    expect(contents(await search("q=&roomId=design&sender="))).toEqual(["design:登录接口草图"]);
    expect((await search("q=登录接口")).hasMore).toBe(false);

    // 关键词、房间、发送人都没给，或参数不对：400
    expect((await api("GET", "/api/search?q=")).status).toBe(400);
    expect((await api("GET", "/api/search?q=%20&sender=%20")).status).toBe(400);
    expect((await api("GET", "/api/search?roomId=../x")).status).toBe(400);
    expect((await api("GET", "/api/search?sender=x&beforeSeq=0")).status).toBe(400);
  });

  it("往前翻页：beforeSeq 接着上一页最后一条，每页给满，最后一页 hasMore=false", async () => {
    const { api, join, say } = await start();
    const alice = await join("Alice", "human");
    for (let index = 0; index < 5; index++) await say(alice, `巡检记录 ${index}`);
    for (const filter of ["q=巡检记录", "q=巡检", "roomId=general", "sender=Alice"]) {
      const seen: string[] = [];
      let beforeSeq = "";
      for (let page = 0; ; page++) {
        const { body } = await api("GET", `/api/search?${filter}&limit=2${beforeSeq}`);
        const messages = body.messages as ChatMessage[];
        seen.push(...messages.map((message) => message.content));
        if (!body.hasMore) break;
        expect(messages, filter).toHaveLength(2);
        beforeSeq = `&beforeSeq=${messages.at(-1)!.seq}`;
        expect(page).toBeLessThan(5);
      }
      expect(seen, filter).toEqual([4, 3, 2, 1, 0].map((index) => `巡检记录 ${index}`));
    }
  });

  it("访客只搜得到自己房间的：不点房间也只查这个房间、每页给满；点名别的房间 403", async () => {
    const { api, join, say, guest } = await start();
    await api("POST", "/api/rooms", { id: "secret", name: "secret" });
    const owner = await join("rd", "human");
    const spy = await join("rd", "human", "secret");
    // 别的房间里新消息更多：先取再过滤的做法下访客这一页会被挤空
    await say(owner, "发布清单 general");
    for (let index = 0; index < 3; index++) await say(spy, `发布清单 secret ${index}`);
    const headers = await guest("visitor");
    const search = (query: string) => api("GET", `/api/search?${query}`, undefined, headers);

    for (const query of ["q=发布清单&limit=1", "q=发布&limit=1", "sender=rd&limit=1"]) {
      const { status, body } = await search(query);
      expect(status, query).toBe(200);
      expect(contents(body), query).toEqual(["general:发布清单 general"]);
      expect(body.hasMore, query).toBe(false);
    }
    expect((await search("roomId=general")).status).toBe(200);
    for (const query of ["roomId=secret", "q=发布清单&roomId=secret", "roomId=missing"]) {
      const forbidden = await search(query);
      expect(forbidden.status, query).toBe(403);
      expect(forbidden.body.code, query).toBe("ROOM_FORBIDDEN");
      expect(JSON.stringify(forbidden.body), query).not.toContain("secret 0");
    }
    expect(
      (await api("GET", "/api/search?q=发布清单", undefined, { Authorization: "Bearer nope" }))
        .status,
    ).toBe(401);
  });

  it("成员候选：发过消息的人和 Agent，最近说过话的在前；访客只看到自己房间的", async () => {
    const { api, join, say, guest } = await start();
    await api("POST", "/api/rooms", { id: "secret", name: "secret" });
    const alice = await join("Alice", "human");
    const helper = await join("helper", "agent", "general", "test-token", ["room-sessions"]);
    const hidden = await join("hidden-agent", "agent", "secret");
    await join("lurker", "human");
    await say(alice, "早");
    await say(hidden, "只在 secret 说话");
    await say(helper, "收到");

    const members = (await api("GET", "/api/search/members")).body.members as SearchMember[];
    expect(members.map(({ username, type }) => `${type}:${username}`)).toEqual([
      "agent:helper",
      "agent:hidden-agent",
      "human:Alice",
    ]);

    const inSecret = (await api("GET", "/api/search/members?roomId=secret")).body
      .members as SearchMember[];
    expect(inSecret.map(({ username }) => username)).toEqual(["hidden-agent"]);

    const headers = await guest("visitor");
    const visible = (await api("GET", "/api/search/members", undefined, headers)).body
      .members as SearchMember[];
    expect(visible.map(({ username }) => username)).toEqual(["helper", "Alice"]);
    const peek = await api("GET", "/api/search/members?roomId=secret", undefined, headers);
    expect(peek.status).toBe(403);
    expect(JSON.stringify(peek.body)).not.toContain("hidden-agent");
    expect(
      (await api("GET", "/api/search/members", undefined, { Authorization: "Bearer nope" })).status,
    ).toBe(401);
  });

  it("支持按 roomId + sessionId 限定主对话或子会话查询，未指定 roomId 或非法 sessionId 返回 400", async () => {
    const { api, join, say, guest } = await start();
    const helper = await join("helper", "agent", "general", "test-token", ["room-sessions"]);
    await say(helper, "主对话第一条");
    const created = await api("POST", "/api/rooms/general/sessions", { title: "子话题" });
    expect(created.status).toBe(200);
    const subId = created.body.id as string;
    await say(helper, "子话题里的回复", subId);
    await say(helper, "主对话第二条");

    const mainOnly = await api("GET", "/api/search?roomId=general&sender=helper&sessionId=main");
    expect(mainOnly.status).toBe(200);
    expect(contents(mainOnly.body)).toEqual(["general:主对话第二条", "general:主对话第一条"]);

    const subOnly = await api("GET", `/api/search?roomId=general&sender=helper&sessionId=${subId}`);
    expect(subOnly.status).toBe(200);
    expect(contents(subOnly.body)).toEqual(["general:子话题里的回复"]);

    const wholeRoom = await api("GET", "/api/search?roomId=general&sender=helper");
    expect(wholeRoom.status).toBe(200);
    expect(contents(wholeRoom.body)).toEqual([
      "general:主对话第二条",
      "general:子话题里的回复",
      "general:主对话第一条",
    ]);

    expect((await api("GET", "/api/search?sender=helper&sessionId=main")).status).toBe(400);
    expect((await api("GET", "/api/search?roomId=general&sessionId=not-a-uuid")).status).toBe(400);

    await api("POST", "/api/rooms", { id: "secret", name: "secret" });
    const headers = await guest("visitor");
    expect(
      (
        await api(
          "GET",
          "/api/search?roomId=secret&sender=helper&sessionId=main",
          undefined,
          headers,
        )
      ).status,
    ).toBe(403);
  });
});
