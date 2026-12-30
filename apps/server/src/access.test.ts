import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Invocation, Participant, ServerEvent } from "@superhive/protocol";
import { buildApp } from "./app.js";
import { Peer } from "./test-peer.js";

const OWNER = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
const errorCode = (event: ServerEvent) => (event.type === "error" ? event.code : undefined);

describe("限时邀请与访客会话", () => {
  let close: (() => Promise<void>) | undefined;
  const peers: Peer[] = [];
  afterEach(async () => {
    for (const peer of peers.splice(0)) peer.socket.close();
    await close?.();
    close = undefined;
  });

  async function start() {
    let now = Date.now();
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      accessSweepMs: 20,
      now: () => now,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    close = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const api = async (method: string, url: string, body?: unknown, headers: object = OWNER) => {
      const plain = { ...(headers as Record<string, string>) };
      if (body === undefined) delete plain["Content-Type"];
      const response = await fetch(`${base}${url}`, {
        method,
        headers: plain,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const join = async (
      username: string,
      participantType: "human" | "agent",
      token = "test-token",
      roomId = "general",
      agentOptions: { provider?: string; features?: string[]; pendingQuotaRequestId?: string } = {},
    ) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      peer.send({
        type: "participant.join",
        username,
        participantType,
        roomId,
        token,
        ...agentOptions,
      });
      return peer;
    };
    const invite = async (minutes: number | null = 60, allowAgents = false) =>
      (await api("POST", "/api/rooms/general/invites", { expiresInMinutes: minutes, allowAgents }))
        .body as { token: string; invite: { id: string; expiresAt: string | null } };
    const redeem = async (token: string, username: string) =>
      api(
        "POST",
        "/api/invites/redeem",
        { token, username },
        { "Content-Type": "application/json" },
      );
    const guestHeaders = (token: string) => ({
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    });
    return {
      app,
      port,
      base,
      api,
      join,
      invite,
      redeem,
      guestHeaders,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it("额度只从房主 Agent 到本房间的房主页面，访客和 Agent 的快照、后续状态都不带", async () => {
    const { api, invite, redeem, join, guestHeaders } = await start();
    const snapshot = async (peer: Peer) => {
      const event = await peer.next((event) => event.type === "room.snapshot");
      if (event.type !== "room.snapshot") throw new Error("missing snapshot");
      return event;
    };
    const owner = await join("rd", "human");
    await snapshot(owner);
    const agent = await join("worker", "agent");
    expect((await snapshot(agent)).features).toContain("quota");
    const quota = [{ kind: "primary", minutes: 300, remaining: 13, at: new Date().toISOString() }];
    agent.send({ type: "agent.quota", quota: [{ ...quota[0], accountId: "private" }] });
    const changed = (event: ServerEvent) =>
      event.type === "presence.changed" && event.participant.username === "worker";
    expect(
      await owner.next(
        (event) => changed(event) && event.type === "presence.changed" && !!event.participant.quota,
      ),
    ).toMatchObject({ participant: { quota } });
    const worker = (members: Participant[]) =>
      members.find((member) => member.username === "worker");
    expect(worker((await snapshot(await join("owner2", "human"))).participants)?.quota).toEqual(
      quota,
    );
    const guestToken = (await redeem((await invite(null)).token, "alice")).body.token as string;
    const guest = await join("alice", "human", guestToken);
    const other = await join("another", "agent");
    for (const peer of [guest, other]) {
      expect(worker((await snapshot(peer)).participants)?.quota).toBeUndefined();
    }
    const guestBotToken = (
      await api("POST", "/api/guest-agents", { username: "alice-bot" }, guestHeaders(guestToken))
    ).body.token;
    const guestBot = await join("alice-bot", "agent", guestBotToken);
    expect((await snapshot(guestBot)).features).not.toContain("quota");
    guestBot.send({ type: "agent.quota", quota });
    guestBot.send({ type: "agent.typing", active: true });
    await owner.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "alice-bot" &&
        event.participant.status === "busy",
    );
    expect(
      owner.events.some(
        (event) =>
          event.type === "presence.changed" &&
          event.participant.username === "alice-bot" &&
          !!event.participant.quota,
      ),
    ).toBe(false);
    const next = [{ ...quota[0], remaining: 12 }];
    agent.send({ type: "agent.quota", quota: next });
    agent.send({ type: "agent.typing", active: true });
    const busy = (event: ServerEvent) =>
      changed(event) && event.type === "presence.changed" && event.participant.status === "busy";
    expect(await owner.next(busy)).toMatchObject({ participant: { quota: next } });
    for (const peer of [guest, other]) {
      expect(await peer.next(busy)).not.toHaveProperty("participant.quota");
      expect(
        peer.events.some((event) => event.type === "presence.changed" && !!event.participant.quota),
      ).toBe(false);
    }
    agent.socket.close();
    const offline = (event: ServerEvent) =>
      changed(event) && event.type === "presence.changed" && event.participant.status === "offline";
    const previous = await owner.next(offline);
    expect(previous).not.toHaveProperty("participant.quota");
    expect(previous).toMatchObject({ participant: { lastQuota: next } });
    for (const peer of [guest, other]) {
      expect(await peer.next(offline)).not.toHaveProperty("participant.lastQuota");
    }
    expect(
      worker((await snapshot(await join("new-owner", "human"))).participants)?.lastQuota,
    ).toEqual(next);
    expect(
      worker((await snapshot(await join("new-peer", "agent"))).participants)?.lastQuota,
    ).toBeUndefined();
    const reconnected = await join("worker", "agent");
    await snapshot(reconnected);
    const reconnect = await owner.next(
      (e) =>
        e.type === "presence.changed" &&
        e.participant.username === "worker" &&
        e.participant.status === "online" &&
        !!e.participant.lastQuota,
    );
    expect(reconnect).not.toHaveProperty("participant.quota");
    reconnected.send({ type: "agent.quota", quota });
    const live = await owner.next(
      (e) =>
        e.type === "presence.changed" &&
        e.participant.username === "worker" &&
        e.participant.quota?.[0]?.remaining === 13,
    );
    expect(live).not.toHaveProperty("participant.lastQuota");
  });

  it("多池查询允许两组同周期，结果只到房主，忽略未声明的账号字段", async () => {
    const { join } = await start();
    const peer = await join("agy", "agent", "test-token", "general", {
      provider: "agy",
      features: ["quota-pools"],
    });
    const joined = await peer.next((e) => e.type === "room.snapshot");
    if (joined.type !== "room.snapshot") throw new Error("snapshot");
    expect(joined.features).toContain("quota-pools");
    const owner = await join("rd", "human");
    const snap = await owner.next((e) => e.type === "room.snapshot");
    if (snap.type !== "room.snapshot") throw new Error("snapshot");
    expect(snap.participants.find((m) => m.id === joined.self.id)?.quotaRefresh).toBe("ready");
    owner.send({ type: "quota.refresh", agentId: joined.self.id });
    const event = await peer.next((e) => e.type === "agent.quota.refresh");
    if (event.type !== "agent.quota.refresh") throw new Error("missing request");
    const quota = ["gemini", "claude-gpt"].map((pool) => ({
      pool,
      kind: "primary",
      minutes: 300,
      at: new Date().toISOString(),
      remaining: 43,
    }));
    peer.send({
      type: "agent.quota.result",
      requestId: event.requestId,
      quota: quota.map((w) => ({ ...w, account: "private" })),
    });
    const result = await owner.next((e) => e.type === "presence.changed" && !!e.participant.quota);
    if (result.type !== "presence.changed") throw new Error("missing report");
    expect(result.participant.quota).toEqual(quota);
    const another = await join("peer", "agent");
    const other = await another.next((e) => e.type === "room.snapshot");
    if (other.type !== "room.snapshot") throw new Error("snapshot");
    expect(other.participants.find((m) => m.id === joined.self.id)?.quota).toBeUndefined();
  });

  it("只有本房房主可刷新有能力的 Agent，只收原连接的回答，失败保留旧值且不回滚普通上报", async () => {
    const { join, invite, redeem } = await start();
    const snapshot = async (peer: Peer) => {
      const e = await peer.next((e) => e.type === "room.snapshot");
      if (e.type !== "room.snapshot") throw new Error("snapshot");
      return e;
    };
    const worker = await join("worker", "agent", "test-token", "general", {
      provider: "codex",
      features: ["quota-refresh"],
    });
    const agentId = (await snapshot(worker)).self.id;
    const owner = await join("rd", "human");
    const details = (members: Participant[]) => members.find((m) => m.id === agentId);
    expect(details((await snapshot(owner)).participants)?.quotaRefresh).toBe("ready");
    const token = (await redeem((await invite(null)).token, "visitor")).body.token as string;
    const guest = await join("visitor", "human", token);
    const peer = await join("peer", "agent");
    const otherRoom = await join("rd", "human", "test-token", "other");
    for (const c of [guest, peer, otherRoom]) {
      expect(details((await snapshot(c)).participants)?.quotaRefresh).toBeUndefined();
      c.send({ type: "quota.refresh", agentId });
    }
    const quota = [
      { kind: "primary", minutes: 10080, remaining: 45, at: new Date().toISOString() },
    ];
    const request = (e: ServerEvent) => e.type === "agent.quota.refresh";
    const change = (state: Participant["quotaRefresh"]) =>
      owner.next(
        (e) =>
          e.type === "presence.changed" &&
          e.participant.id === agentId &&
          e.participant.quotaRefresh === state,
      );
    const ask = async () => {
      owner.send({ type: "quota.refresh", agentId });
      const e = await worker.next(request);
      if (e.type !== "agent.quota.refresh") throw new Error("request");
      await change("loading");
      return { type: "agent.quota.result", requestId: e.requestId };
    };
    worker.send({ type: "agent.typing", active: true });
    await owner.next(
      (e) =>
        e.type === "presence.changed" &&
        e.participant.id === agentId &&
        e.participant.status === "busy",
    );
    owner.send({ type: "quota.refresh", agentId });
    worker.send({ type: "agent.typing", active: false });
    await owner.next(
      (e) =>
        e.type === "presence.changed" &&
        e.participant.id === agentId &&
        e.participant.status === "online",
    );
    expect(worker.events.some(request)).toBe(false);
    const first = await ask();
    owner.send({ type: "quota.refresh", agentId });
    peer.send({ ...first, quota });
    peer.send({ type: "agent.typing", active: true });
    await owner.next(
      (e) =>
        e.type === "presence.changed" &&
        e.participant.username === "peer" &&
        e.participant.status === "busy",
    );
    worker.send({ ...first, quota });
    expect(await change("ready")).toMatchObject({ participant: { quota } });
    const accepted = (e: ServerEvent) => e.type === "agent.quota.accepted";
    expect(await worker.next(accepted)).toEqual({
      type: "agent.quota.accepted",
      requestId: first.requestId,
    });
    expect(worker.events.some(request)).toBe(false);
    worker.send(await ask());
    expect(await change("failed")).toMatchObject({ participant: { quota } });
    // 已结束的请求再次返回，不能得到确认或污染后续请求。
    worker.send({ ...first, quota });
    const third = await ask();
    const recent = [{ ...quota[0], remaining: 32 }];
    worker.send({ type: "agent.quota", quota: recent });
    worker.send({ ...third, quota });
    expect(await change("ready")).toMatchObject({ participant: { quota: recent } });
    for (const c of [owner, guest, peer, otherRoom]) {
      expect(c.events.some(accepted)).toBe(false);
    }
    for (const c of [guest, peer, otherRoom]) {
      expect(
        c.events.some(
          (e) =>
            e.type === "presence.changed" &&
            (e.participant.quota || e.participant.lastQuota || e.participant.quotaRefresh),
        ),
      ).toBe(false);
    }
    worker.socket.close();
    await worker.waitClosed();
    // 空回答、重复结果、被正常上报抢先的结果都没有确认。
    expect(worker.events.some(accepted)).toBe(false);
    await owner.next(
      (e) =>
        e.type === "presence.changed" &&
        e.participant.id === agentId &&
        e.participant.status === "offline",
    );
    const replacement = await join("worker", "agent", "test-token", "general", {
      provider: "claude",
    });
    await snapshot(replacement);
    const updated = details((await snapshot(await join("next", "human"))).participants);
    expect(updated).toMatchObject({ provider: "claude" });
    expect(updated?.lastQuota).toBeUndefined();
    expect(updated?.quotaRefresh).toBeUndefined();
  });

  it("刷新确认丢失，重连只确认本成员最后采用的请求，正常上报让旧确认失效", async () => {
    const { join } = await start();
    const owner = await join("rd", "human");
    const connect = async (pendingQuotaRequestId?: string) => {
      const peer = await join("worker", "agent", "test-token", "general", {
        provider: "codex",
        features: ["quota-refresh"],
        ...(pendingQuotaRequestId ? { pendingQuotaRequestId } : {}),
      });
      const snapshot = await peer.next((e) => e.type === "room.snapshot");
      if (snapshot.type !== "room.snapshot") throw new Error("snapshot");
      return { peer, snapshot };
    };
    const { peer, snapshot } = await connect();
    const agentId = snapshot.self.id;
    const at = new Date().toISOString();
    const reading = (remaining: number) => [{ kind: "primary", remaining, at }];
    const offline = () =>
      owner.next(
        (e) =>
          e.type === "presence.changed" &&
          e.participant.id === agentId &&
          e.participant.status === "offline",
      );
    peer.send({ type: "agent.quota", quota: reading(67) });
    await owner.next(
      (e) => e.type === "presence.changed" && e.participant.quota?.[0]?.remaining === 67,
    );
    owner.send({ type: "quota.refresh", agentId });
    const request = await peer.next((e) => e.type === "agent.quota.refresh");
    if (request.type !== "agent.quota.refresh") throw new Error("request");
    const { requestId } = request;
    // 暂停接收确认，等房主已看到新值再断线。仅等发送完成不能保证服务端已收到结果。
    peer.socket.pause();
    peer.send({ type: "agent.quota.result", requestId, quota: reading(35) });
    await owner.next(
      (e) => e.type === "presence.changed" && e.participant.quota?.[0]?.remaining === 35,
    );
    expect(peer.events.some((e) => e.type === "agent.quota.accepted")).toBe(false);
    peer.socket.terminate();
    expect(await offline()).toMatchObject({ participant: { lastQuota: reading(35) } });

    for (const id of [undefined, crypto.randomUUID()]) {
      const unmatched = await connect(id);
      expect(unmatched.snapshot).not.toHaveProperty("acceptedQuotaRequestId");
      unmatched.peer.socket.close();
      await offline();
    }
    const matched = await connect(requestId);
    expect(matched.snapshot).toMatchObject({ acceptedQuotaRequestId: requestId });
    expect(matched.snapshot.self).not.toHaveProperty("lastQuota");
    expect(matched.snapshot.participants.find((m) => m.id === agentId)).not.toHaveProperty(
      "lastQuota",
    );
    matched.peer.send({ type: "agent.quota", quota: reading(41) });
    matched.peer.socket.close();
    expect(await offline()).toMatchObject({ participant: { lastQuota: reading(41) } });
    expect((await connect(requestId)).snapshot).not.toHaveProperty("acceptedQuotaRequestId");
  });

  it("远程或无凭证回环访问拿不到共享凭证；带本机凭证的本机房主能拿到", async () => {
    const { app } = await start();
    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    const remote = await app.inject({ url: "/api/meta", remoteAddress: "203.0.113.5" });
    expect(remote.json().joinToken).toBeUndefined();
    expect(remote.json().agentCommand).toBeUndefined();
    const remoteAccess = await app.inject({ url: "/api/access", remoteAddress: "203.0.113.5" });
    expect(remoteAccess.json()).toEqual({ role: "none", reason: "no_invite" });

    // Issue #42 PoC: 回环地址 + 伪造 Host 但无本机凭证 -> 不能拿房主权限
    const unauthLoopbackMeta = await app.inject({
      url: "/api/meta",
      remoteAddress: "127.0.0.1",
      headers: { host: "127.0.0.1:8787" },
    });
    expect(unauthLoopbackMeta.json().joinToken).toBeUndefined();
    const unauthLoopbackAccess = await app.inject({
      url: "/api/access",
      remoteAddress: "127.0.0.1",
      headers: { host: "127.0.0.1:8787" },
    });
    expect(unauthLoopbackAccess.json()).toEqual({ role: "none", reason: "no_invite" });

    const local = await app.inject({
      url: "/api/access",
      remoteAddress: "127.0.0.1",
      headers: { "x-hive-owner": localSecret },
    });
    expect(local.json()).toMatchObject({ role: "owner", joinToken: "test-token" });
  });

  it("邀请有效期内可多人使用，兑换出的访客只能进入该房间", async () => {
    const { api, invite, redeem, join, guestHeaders } = await start();
    await (await join("rd", "human")).next((event) => event.type === "room.snapshot");
    const created = await invite(60);
    expect(created.invite.expiresAt).toEqual(expect.any(String));

    const preview = await api("GET", `/api/invites/preview?token=${created.token}`, undefined, {});
    expect(preview.body).toMatchObject({ roomId: "general", state: "valid" });
    // 邀请还能用时给房间名（客户端加入面板里显示）
    expect(preview.body.roomName).toEqual(expect.any(String));
    expect((await redeem(created.token, "rd")).body.code).toBe("USERNAME_TAKEN");
    const redeemed = await redeem(created.token, "alice");
    expect(redeemed.status).toBe(200);
    expect(redeemed.body).toMatchObject({ role: "guest", username: "alice", roomId: "general" });
    // 有效期内不限次数：同一链接其他人也能用，各自得到独立会话、同一截止时间
    const second = await redeem(created.token, "bob");
    expect(second.status).toBe(200);
    expect(second.body.expiresAt).toBe(created.invite.expiresAt);
    expect(second.body.token).not.toBe(redeemed.body.token);
    expect((await redeem(created.token, "bob")).body.code).toBe("USERNAME_TAKEN");

    const guestToken = redeemed.body.token as string;
    const headers = guestHeaders(guestToken);
    expect((await api("GET", "/api/rooms", undefined, headers)).body.rooms).toHaveLength(1);
    expect((await api("POST", "/api/rooms", { name: "x" }, headers)).status).toBe(403);
    await api("POST", "/api/rooms", { name: "secret" });
    expect((await api("GET", "/api/rooms/secret/messages", undefined, headers)).status).toBe(403);
    expect(
      (await api("POST", "/api/rooms/general/invites", { expiresInMinutes: 5 }, headers)).status,
    ).toBe(403);
    expect((await api("GET", "/api/access", undefined, headers)).body).toMatchObject({
      role: "guest",
      username: "alice",
    });

    // 只能以兑换时的名字进入兑换时的房间：要进别的房间时告诉网页换回能进的房间
    const wrongRoom = await join("alice", "human", guestToken, "secret");
    expect(await wrongRoom.next((event) => event.type === "room.access-ended")).toMatchObject({
      roomId: "secret",
      fallbackRoomId: "general",
    });
    const wrongName = await join("mallory", "human", guestToken);
    expect(errorCode(await wrongName.next((event) => event.type === "error"))).toBe(
      "ROOM_FORBIDDEN",
    );
    const alice = await join("alice", "human", guestToken);
    const snapshot = await alice.next((event) => event.type === "room.snapshot");
    const self = snapshot.type === "room.snapshot" ? snapshot.self : undefined;
    expect(self?.access).toMatchObject({ kind: "guest", expiresAt: created.invite.expiresAt });
  });

  it("到期后主动断开访客，重连也被拒绝；续期后又能进入", async () => {
    const { invite, redeem, join, advance, api } = await start();
    const owner = await join("rd", "human");
    await owner.next((event) => event.type === "room.snapshot");
    const created = await invite(60);
    const guestToken = (await redeem(created.token, "alice")).body.token as string;
    const alice = await join("alice", "human", guestToken);
    const snapshot = await alice.next((event) => event.type === "room.snapshot");
    const sessionId =
      snapshot.type === "room.snapshot" ? snapshot.self.access?.sessionId : undefined;

    advance(61 * 60_000);
    expect(errorCode(await alice.next((event) => event.type === "error"))).toBe("SESSION_EXPIRED");
    await alice.waitClosed();
    const retry = await join("alice", "human", guestToken);
    expect(errorCode(await retry.next((event) => event.type === "error"))).toBe("SESSION_EXPIRED");

    // 房主续期：成员列表收到新的截止时间，访客可以重新进入
    const renewed = await api("POST", `/api/guests/${sessionId}/renew`, { expiresInMinutes: 30 });
    expect(renewed.status).toBe(200);
    const presence = await owner.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "alice" &&
        event.participant.access?.expiresAt === renewed.body.session.expiresAt,
    );
    const renewedAt =
      presence.type === "presence.changed" ? presence.participant.access : undefined;
    expect(renewedAt?.expiresAt).toEqual(renewed.body.session.expiresAt);
    const back = await join("alice", "human", guestToken);
    expect((await back.next((event) => event.type === "room.snapshot")).type).toBe("room.snapshot");
  });

  it("撤销或续期一个链接，凭它进来的所有人一起生效；结束的人留在离线列表", async () => {
    const { invite, redeem, join, api, advance } = await start();
    const owner = await join("rd", "human");
    await owner.next((event) => event.type === "room.snapshot");
    const created = await invite(60);
    const aliceToken = (await redeem(created.token, "alice")).body.token as string;
    const bobToken = (await redeem(created.token, "bob")).body.token as string;
    const alice = await join("alice", "human", aliceToken);
    await alice.next((event) => event.type === "room.snapshot");
    const bob = await join("bob", "human", bobToken);
    await bob.next((event) => event.type === "room.snapshot");

    // 续期链接：两人都延到新的截止时间
    const renewed = await api("POST", `/api/invites/${created.invite.id}/renew`, {
      expiresInMinutes: 120,
    });
    expect(renewed.body.invite).toMatchObject({ uses: 2 });
    // 房主在邀请列表里能拿回原链接的令牌，随时再复制
    const listed = (await api("GET", "/api/rooms/general/invites")).body.invites as Array<{
      id: string;
      token?: string;
    }>;
    expect(listed.find((item) => item.id === created.invite.id)?.token).toBe(created.token);
    advance(90 * 60_000);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(alice.closed).toBe(false);
    expect(bob.closed).toBe(false);

    // 撤销链接：两人一起被断开，再也进不来；成员列表里留着他们，标为已结束
    expect((await api("DELETE", `/api/invites/${created.invite.id}`)).status).toBe(200);
    expect(errorCode(await alice.next((event) => event.type === "error"))).toBe("SESSION_REVOKED");
    expect(errorCode(await bob.next((event) => event.type === "error"))).toBe("SESSION_REVOKED");
    const members = (await api("GET", "/api/rooms/general/participants")).body
      .participants as Participant[];
    expect(
      members
        .filter((member) => member.access)
        .map((member) => [member.username, member.status, member.access?.revoked])
        // 成员按最后活跃排序，两人被断开的先后不固定：这里只核对内容
        .sort(([left], [right]) => String(left).localeCompare(String(right))),
    ).toEqual([
      ["alice", "offline", true],
      ["bob", "offline", true],
    ]);
    expect((await redeem(created.token, "carol")).body.code).toBe("INVITE_REVOKED");
    // 下次再被邀请时可以沿用原来的名字，重新回到在线列表
    const again = await redeem((await invite(60)).token, "alice");
    expect(again.status).toBe(200);
    const back = await join("alice", "human", again.body.token as string);
    const snapshot = await back.next((event) => event.type === "room.snapshot");
    expect(snapshot.type === "room.snapshot" && snapshot.self.access?.ended).toBeFalsy();
  });

  it("未授权访客不带 @ 的消息不交给主 Agent，授权访客的照常交给它", async () => {
    const { api, invite, redeem, join } = await start();
    const owner = await join("rd", "human");
    await owner.next((event) => event.type === "room.snapshot");
    const lead = await join("lead", "agent");
    await lead.next((event) => event.type === "room.snapshot");
    expect((await api("PATCH", "/api/rooms/general", { leadAgent: "lead" })).status).toBe(200);

    const plainToken = (await redeem((await invite(60)).token, "alice")).body.token as string;
    const alice = await join("alice", "human", plainToken);
    await alice.next((event) => event.type === "room.snapshot");
    alice.send({ type: "message.send", clientMessageId: "chat", content: "随便聊聊" });
    await expect(owner.next((event) => event.type === "invocation.updated", 200)).rejects.toThrow();

    const trustedToken = (await redeem((await invite(60, true)).token, "bob")).body.token as string;
    const bob = await join("bob", "human", trustedToken);
    await bob.next((event) => event.type === "room.snapshot");
    bob.send({ type: "message.send", clientMessageId: "task", content: "帮我看下日志" });
    const mentioned = await lead.next((event) => event.type === "agent.mentioned");
    expect(mentioned.type === "agent.mentioned" && mentioned.lead).toBe(true);
  });

  it("仅房主确认后可删除 general 下指定子话题，主对话和同名话题保留", async () => {
    const { invite, redeem, join, api, guestHeaders } = await start();
    const owner = await join("rd", "human");
    await owner.next((e) => e.type === "room.snapshot");
    const guest = guestHeaders((await redeem((await invite(60)).token, "alice")).body.token);
    const url = "/api/rooms/general/sessions";
    const a = (await api("POST", url, { title: "版本" })).body.id as string;
    const b = (await api("POST", url, { title: "版本" })).body.id as string;
    const say = async (content: string, sessionId?: string) => {
      owner.send({ type: "message.send", content, clientMessageId: content, sessionId });
      const sent = await owner.next(
        (e) => e.type === "message.created" && e.message.content === content,
      );
      if (sent.type !== "message.created") throw new Error("missing message");
      return sent.message.seq;
    };
    const main = await say("main");
    const other = await say("other", b);
    const target = await say("target", a);
    const path = url + "/" + a;
    const body = { confirm: true, latestSeq: target };
    expect((await api("DELETE", path, body, guest)).status).toBe(403);
    expect((await api("DELETE", path, { latestSeq: target })).status).toBe(400);
    expect((await api("DELETE", url + "/main", { confirm: true, latestSeq: main })).status).toBe(
      400,
    );
    expect((await api("DELETE", path, { ...body, latestSeq: 0 })).body.code).toBe(
      "SESSION_CHANGED",
    );
    expect((await api("POST", url, { id: a, archived: true })).status).toBe(200);
    const removed = await api("DELETE", path, body);
    expect(removed.status).toBe(200);
    expect(removed.body.room).toMatchObject({
      id: "general",
      latestSeq: other,
      sessions: [
        { id: "main", latestSeq: main },
        { id: b, latestSeq: other },
      ],
    });
    expect(
      await owner.next(
        (e) =>
          e.type === "rooms.changed" &&
          e.room.latestSeq === other &&
          e.room.sessions?.[1]?.id === b &&
          e.room.sessions.length === 2,
      ),
    ).toMatchObject({ room: removed.body.room, deletedSessionId: a });
    expect((await api("DELETE", path, body)).status).toBe(404);
    expect((await api("GET", "/api/rooms/general/messages?sessionId=" + a)).status).toBe(404);
    expect(
      (await api("GET", "/api/rooms/general/messages?sessionId=all")).body.messages,
    ).toMatchObject([{ content: "main" }, { content: "other" }]);
    expect(
      (await api("DELETE", url + "/" + b, { confirm: true, latestSeq: other })).body.room,
    ).not.toHaveProperty("sessions");
    expect(
      await owner.next((e) => e.type === "rooms.changed" && e.deletedSessionId === b),
    ).toMatchObject({ room: { id: "general", latestSeq: main } });
    expect((await api("GET", "/api/rooms/general/messages")).body.messages).toMatchObject([
      { content: "main" },
    ]);
  });

  it("子会话沿用访客范围，房主放行后任务和答复仍在原会话", async () => {
    const { invite, redeem, join, api, guestHeaders } = await start();
    const owner = await join("rd", "human");
    const worker = await join("worker", "agent", undefined, "general", {
      features: ["room-sessions"],
    });
    const guestToken = (await redeem((await invite(60)).token, "alice")).body.token as string;
    const guest = await join("alice", "human", guestToken);
    for (const peer of [owner, worker, guest])
      await peer.next((event) => event.type === "room.snapshot");
    const headers = guestHeaders(guestToken);
    const url = "/api/rooms/general/sessions";
    const created = await api("POST", url, { title: "校对" }, headers);
    expect(created.status).toBe(200);
    const sessionId = created.body.id;
    expect((await api("POST", url, { id: sessionId, archived: true }, headers)).status).toBe(403);
    expect(
      (await api("POST", "/api/rooms/other/sessions", { title: "其它" }, headers)).status,
    ).toBe(403);
    guest.send({
      type: "message.send",
      clientMessageId: "review",
      content: "@worker check",
      sessionId,
    });
    const blocked = await owner.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "blocked",
    );
    if (blocked.type !== "invocation.updated") throw new Error("missing invocation");
    expect(blocked.invocation).toMatchObject({ sessionId, blockReason: "guest_approval" });
    const latestSeq = (await api("GET", "/api/rooms/general/messages?sessionId=" + sessionId)).body
      .latestSeq;
    const denied = await api("DELETE", url + "/" + sessionId, { confirm: true, latestSeq });
    expect(denied.status).toBe(409);
    expect(denied.body.code).toBe("SESSION_BUSY");
    const retry = { type: "invocation.retry" as const, invocationId: blocked.invocation.id };
    guest.send(retry);
    expect(errorCode(await guest.next((event) => event.type === "error"))).toBe("OWNER_ONLY");
    owner.send(retry);
    const delivered = await worker.next((event) => event.type === "agent.mentioned");
    if (delivered.type !== "agent.mentioned") throw new Error("missing mention");
    expect(delivered.message.sessionId).toBe(sessionId);
    worker.send({
      type: "message.send",
      parentMessageId: delivered.message.id,
      clientMessageId: "reviewed",
      content: "done",
    });
    expect(
      await guest.next((e) => e.type === "message.created" && e.message.content === "done"),
    ).toMatchObject({ message: { sessionId } });
  });

  it("仅房主可重命名子话题，做标题清洗与边界校验，广播 rooms.changed 且不影响活跃任务和消息", async () => {
    const { invite, redeem, join, api, guestHeaders } = await start();
    const owner = await join("rd", "human");
    const worker = await join("worker", "agent", undefined, "general", {
      features: ["room-sessions"],
    });
    const guestToken = (await redeem((await invite(60)).token, "alice")).body.token as string;
    const guest = await join("alice", "human", guestToken);
    for (const peer of [owner, worker, guest])
      await peer.next((event) => event.type === "room.snapshot");
    const guestAuth = guestHeaders(guestToken);
    const url = "/api/rooms/general/sessions";
    const a = (await api("POST", url, { title: "旧话题" })).body.id as string;
    await owner.next(
      (e) => e.type === "rooms.changed" && !!e.room.sessions?.some((s) => s.id === a),
    );
    await guest.next(
      (e) => e.type === "rooms.changed" && !!e.room.sessions?.some((s) => s.id === a),
    );

    // 子会话里有消息和等待放行的活跃任务，重命名不受阻塞且不破坏任务/消息归属
    guest.send({
      type: "message.send",
      clientMessageId: "rename-busy-msg",
      content: "@worker check",
      sessionId: a,
    });
    const blocked = await owner.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "blocked",
    );
    if (blocked.type !== "invocation.updated") throw new Error("missing invocation");
    expect(blocked.invocation.sessionId).toBe(a);

    const path = `${url}/${a}`;
    // 鉴权：未登录 401，访客 403 OWNER_ONLY
    expect(
      (await api("PATCH", path, { title: "未登录" }, { "Content-Type": "application/json" }))
        .status,
    ).toBe(401);
    const forbidden = await api("PATCH", path, { title: "访客改名" }, guestAuth);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe("OWNER_ONLY");

    // 参数与标题校验：main、非法 body、空/纯不可见字符/超 80 字
    expect((await api("PATCH", `${url}/main`, { title: "主对话改名" })).status).toBe(400);
    expect((await api("PATCH", path, {})).status).toBe(400);
    expect((await api("PATCH", path, { title: "合法", archived: true })).status).toBe(400);
    for (const badTitle of ["", "   ", "\u202e\u202c", "x".repeat(81)]) {
      const bad = await api("PATCH", path, { title: badTitle });
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe("INVALID_SESSION");
    }

    // 不存在的子会话、跨房间、不存在或已归档的房间 -> 404
    const missing = await api("PATCH", `${url}/00000000-0000-4000-8000-000000000099`, {
      title: "不存在",
    });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("SESSION_NOT_FOUND");
    expect((await api("POST", "/api/rooms", { id: "side", name: "Side" })).status).toBe(201);
    const sideSub = (await api("POST", "/api/rooms/side/sessions", { title: "侧室话题" })).body
      .id as string;
    expect((await api("PATCH", `/api/rooms/side/sessions/${a}`, { title: "跨房" })).status).toBe(
      404,
    );
    expect((await api("PATCH", `/api/rooms/ghost/sessions/${a}`, { title: "无房" })).status).toBe(
      404,
    );
    expect((await api("PATCH", "/api/rooms/side", { archived: true })).status).toBe(200);
    expect(
      (await api("PATCH", `/api/rooms/side/sessions/${sideSub}`, { title: "归档房" })).status,
    ).toBe(404);

    // 房主在任务阻塞期间重命名：自动折叠空白与清洗危险字符、广播 rooms.changed、消息和任务保持原样
    const renamed = await api("PATCH", path, { title: "  并行\u202e\n  排查  " });
    expect(renamed.status).toBe(200);
    expect(renamed.body.id).toBe(a);
    expect(renamed.body.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: a, title: "并行 排查", archived: false }),
      ]),
    );
    for (const peer of [owner, guest]) {
      const changed = await peer.next(
        (e) =>
          e.type === "rooms.changed" &&
          e.room.id === "general" &&
          !!e.room.sessions?.some((s) => s.id === a && s.title === "并行 排查"),
      );
      expect(changed.type).toBe("rooms.changed");
    }
    expect(
      (await api("GET", `/api/rooms/general/messages?sessionId=${a}`)).body.messages,
    ).toMatchObject([{ content: "@worker check", sessionId: a }]);
    owner.send({ type: "invocation.retry", invocationId: blocked.invocation.id });
    const delivered = await worker.next((event) => event.type === "agent.mentioned");
    expect(delivered.type === "agent.mentioned" && delivered.message.sessionId).toBe(a);

    // 已归档子话题仍可重命名并广播，归档状态不变
    expect((await api("POST", url, { id: a, archived: true })).status).toBe(200);
    const archivedRename = await api("PATCH", path, { title: "归档结论" });
    expect(archivedRename.status).toBe(200);
    expect(archivedRename.body.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: a, title: "归档结论", archived: true }),
      ]),
    );
    await owner.next(
      (e) =>
        e.type === "rooms.changed" &&
        !!e.room.sessions?.some((s) => s.id === a && s.title === "归档结论" && s.archived),
    );
  });

  it("访客 @ 房主的 Agent 需要房主批准；访客自己不能批准", async () => {
    const { invite, redeem, join, api, guestHeaders } = await start();
    const owner = await join("rd", "human");
    await owner.next((event) => event.type === "room.snapshot");
    const worker = await join("worker", "agent");
    await worker.next((event) => event.type === "room.snapshot");
    const guestToken = (await redeem((await invite(60)).token, "alice")).body.token as string;
    const alice = await join("alice", "human", guestToken);
    await alice.next((event) => event.type === "room.snapshot");

    alice.send({ type: "message.send", clientMessageId: "m1", content: "@worker 删掉 /tmp" });
    const blocked = await owner.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "blocked",
    );
    const invocation = (blocked as Extract<ServerEvent, { type: "invocation.updated" }>)
      .invocation as Invocation;
    expect(invocation.blockReason).toBe("guest_approval");

    alice.send({ type: "invocation.retry", invocationId: invocation.id });
    expect(errorCode(await alice.next((event) => event.type === "error"))).toBe("OWNER_ONLY");
    alice.send({ type: "topic.start" });
    expect(errorCode(await alice.next((event) => event.type === "error"))).toBe("OWNER_ONLY");
    for (const action of ["archive", "restore"]) {
      const response = await api(
        "POST",
        `/api/rooms/general/whiteboard/${action}`,
        { entries: [{ id: invocation.id, updatedAt: new Date().toISOString() }] },
        guestHeaders(guestToken),
      );
      expect(response.status).toBe(403);
      expect(response.body.code).toBe("OWNER_ONLY");
    }
    expect(
      (
        await api(
          "GET",
          "/api/rooms/general/whiteboard?view=archived",
          undefined,
          guestHeaders(guestToken),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api(
          "GET",
          "/api/rooms/other/whiteboard?view=archived",
          undefined,
          guestHeaders(guestToken),
        )
      ).status,
    ).toBe(403);

    owner.send({ type: "invocation.retry", invocationId: invocation.id });
    const delivered = await worker.next((event) => event.type === "agent.mentioned");
    expect(delivered.type).toBe("agent.mentioned");
  });

  it("换个模型重试：模型带给 Agent、只有房主能指定", async () => {
    const { invite, redeem, join } = await start();
    const owner = await join("rd", "human");
    await owner.next((event) => event.type === "room.snapshot");
    const worker = await join("worker", "agent");
    await worker.next((event) => event.type === "room.snapshot");
    const guestToken = (await redeem((await invite(60, true)).token, "alice")).body.token as string;
    const alice = await join("alice", "human", guestToken);
    await alice.next((event) => event.type === "room.snapshot");

    alice.send({ type: "message.send", clientMessageId: "m1", content: "@worker 看一下" });
    const first = await worker.next((event) => event.type === "agent.mentioned");
    const messageId = first.type === "agent.mentioned" ? first.message.id : "";
    worker.send({
      type: "invocation.report",
      messageId,
      status: "failed",
      detail: "model_not_found",
    });
    const failed = await owner.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "failed",
    );
    const invocation = (failed as Extract<ServerEvent, { type: "invocation.updated" }>)
      .invocation as Invocation;

    // 访客能重试自己发起的，但不能换模型（花的是房主的钱）
    alice.send({ type: "invocation.retry", invocationId: invocation.id, model: "gpt-pricey" });
    expect(errorCode(await alice.next((event) => event.type === "error"))).toBe("OWNER_ONLY");
    // 调高思考强度同样花房主的钱：访客也不能指定
    alice.send({ type: "invocation.retry", invocationId: invocation.id, effort: "xhigh" });
    expect(errorCode(await alice.next((event) => event.type === "error"))).toBe("OWNER_ONLY");

    owner.send({
      type: "invocation.retry",
      invocationId: invocation.id,
      model: "gpt-other",
      effort: "high",
    });
    const retried = await worker.next((event) => event.type === "agent.mentioned");
    expect(retried).toMatchObject({ retry: true, model: "gpt-other", effort: "high" });
    const queued = await owner.next(
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.status === "queued" &&
        event.invocation.attempts === 2,
    );
    expect(
      ((queued as Extract<ServerEvent, { type: "invocation.updated" }>).invocation as Invocation)
        .detail,
    ).toBe("rd 请求换成 gpt-other（思考强度 high）重试");
  });

  it("允许调度 Agent 的邀请不需要逐次批准", async () => {
    const { invite, redeem, join } = await start();
    const worker = await join("worker", "agent");
    await worker.next((event) => event.type === "room.snapshot");
    const guestToken = (await redeem((await invite(60, true)).token, "alice")).body.token as string;
    const alice = await join("alice", "human", guestToken);
    await alice.next((event) => event.type === "room.snapshot");
    alice.send({ type: "message.send", clientMessageId: "m1", content: "@worker 看一下" });
    expect((await worker.next((event) => event.type === "agent.mentioned")).type).toBe(
      "agent.mentioned",
    );
  });

  it("访客带入的 Agent 能用自己的凭证退出房间，房主和访客本人不能用这个接口", async () => {
    const { invite, redeem, join, api, guestHeaders } = await start();
    const owner = await join("rd", "human");
    await owner.next((event) => event.type === "room.snapshot");
    const guestToken = (await redeem((await invite(null)).token, "alice")).body.token as string;
    const agentToken = (
      await api("POST", "/api/guest-agents", { username: "alice-bot" }, guestHeaders(guestToken))
    ).body.token as string;
    const bot = await join("alice-bot", "agent", agentToken);
    await bot.next((event) => event.type === "room.snapshot");

    expect((await api("POST", "/api/guest-agents/leave", {})).status).toBe(403);
    expect(
      (await api("POST", "/api/guest-agents/leave", {}, guestHeaders(guestToken))).status,
    ).toBe(403);
    const left = await api("POST", "/api/guest-agents/leave", {}, guestHeaders(agentToken));
    expect(left).toEqual({
      status: 200,
      body: { left: true, roomId: "general", username: "alice-bot" },
    });
    // 凭证随之作废，连接被断开；访客本人不受影响
    expect(
      (await api("POST", "/api/guest-agents/leave", {}, guestHeaders(agentToken))).status,
    ).toBe(401);
    await bot.waitClosed();
    expect(
      (await api("POST", "/api/guest-agents", { username: "alice-bot2" }, guestHeaders(guestToken)))
        .status,
    ).toBe(201);
  });

  it("访客带入的 Agent 随访客一起被移除，访客凭证不能冒充 Agent 调工具", async () => {
    const { invite, redeem, join, api, guestHeaders, base } = await start();
    const owner = await join("rd", "human");
    await owner.next((event) => event.type === "room.snapshot");
    const guestToken = (await redeem((await invite(null)).token, "alice")).body.token as string;
    const alice = await join("alice", "human", guestToken);
    await alice.next((event) => event.type === "room.snapshot");

    const created = await api(
      "POST",
      "/api/guest-agents",
      { username: "alice-bot" },
      guestHeaders(guestToken),
    );
    expect(created.status).toBe(201);
    expect(created.body.command).toContain("--room general --name alice-bot");
    expect(created.body.expiresAt).toBeNull();
    const agentToken = created.body.token as string;
    // 只有访客本人能带 Agent，访客 Agent 不能再带
    expect(
      (await api("POST", "/api/guest-agents", { username: "x" }, guestHeaders(agentToken))).status,
    ).toBe(403);

    const bot = await join("alice-bot", "agent", agentToken);
    const snapshot = await bot.next((event) => event.type === "room.snapshot");
    const listed = (
      snapshot.type === "room.snapshot" ? snapshot.participants : []
    ) as Participant[];
    expect(listed.find((member) => member.username === "rd")?.access).toBeUndefined();
    expect(snapshot.type === "room.snapshot" && snapshot.self.access).toMatchObject({
      sponsorName: "alice",
      expiresAt: null,
    });

    const mcp = async (token: string) => {
      const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: {
          headers: {
            Authorization: `Bearer ${token}`,
            "X-Hive-Room": "general",
            "X-Hive-Agent-Name": "alice-bot",
          },
        },
      });
      const client = new Client({ name: "t", version: "0" });
      await client.connect(transport as unknown as Transport);
      return client;
    };
    const client = await mcp(agentToken);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    await client.close();
    await expect(mcp(guestToken)).rejects.toThrow();

    const sessionId = (await api("GET", "/api/access", undefined, guestHeaders(guestToken))).body
      .sessionId as string;
    expect((await api("DELETE", `/api/guests/${sessionId}`)).status).toBe(200);
    expect(errorCode(await alice.next((event) => event.type === "error"))).toBe("SESSION_REVOKED");
    expect(errorCode(await bot.next((event) => event.type === "error"))).toBe("SESSION_REVOKED");
    await bot.waitClosed();
    const rejoin = await join("alice-bot", "agent", agentToken);
    expect(errorCode(await rejoin.next((event) => event.type === "error"))).toBe("SESSION_REVOKED");
  });

  it("房主可以单独暂停、恢复或移出访客带进来的 Agent，访客本人不受影响", async () => {
    const { invite, redeem, join, api, guestHeaders } = await start();
    const owner = await join("rd", "human");
    await owner.next((event) => event.type === "room.snapshot");
    const guestToken = (await redeem((await invite(null)).token, "alice")).body.token as string;
    const alice = await join("alice", "human", guestToken);
    await alice.next((event) => event.type === "room.snapshot");
    const created = await api(
      "POST",
      "/api/guest-agents",
      { username: "alice-bot" },
      guestHeaders(guestToken),
    );
    const agentToken = created.body.token as string;
    const agentSession = created.body.sessionId as string;
    const bot = await join("alice-bot", "agent", agentToken);
    await bot.next((event) => event.type === "room.snapshot");

    // 访客不能暂停；访客本人不能被暂停（用续期和移出管理）
    expect(
      (await api("POST", `/api/guests/${agentSession}/pause`, {}, guestHeaders(guestToken))).status,
    ).toBe(403);
    const aliceSession = (await api("GET", "/api/access", undefined, guestHeaders(guestToken))).body
      .sessionId as string;
    expect((await api("POST", `/api/guests/${aliceSession}/pause`, {})).status).toBe(409);

    expect((await api("POST", `/api/guests/${agentSession}/pause`, {})).status).toBe(200);
    expect(errorCode(await bot.next((event) => event.type === "error"))).toBe("SESSION_PAUSED");
    await bot.waitClosed();
    const paused = await owner.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "alice-bot" &&
        Boolean(event.participant.access?.paused),
    );
    expect(paused.type === "presence.changed" && paused.participant.access).toMatchObject({
      paused: true,
    });
    expect(paused.type === "presence.changed" && paused.participant.access?.ended).toBeUndefined();
    // 暂停期间重连被拒，原因是「暂停」而不是「被移除」
    const blocked = await join("alice-bot", "agent", agentToken);
    expect(errorCode(await blocked.next((event) => event.type === "error"))).toBe("SESSION_PAUSED");
    await blocked.waitClosed();

    // 恢复后同一个令牌能连回来；访客本人一直在线
    expect((await api("POST", `/api/guests/${agentSession}/resume`, {})).status).toBe(200);
    const back = await join("alice-bot", "agent", agentToken);
    await back.next((event) => event.type === "room.snapshot");
    expect(alice.socket.readyState).toBe(1);

    // 单独移出这个 Agent：它断开、再也连不上，访客本人不受影响
    expect((await api("DELETE", `/api/guests/${agentSession}`)).status).toBe(200);
    expect(errorCode(await back.next((event) => event.type === "error"))).toBe("SESSION_REVOKED");
    expect((await api("POST", `/api/guests/${agentSession}/resume`, {})).status).toBe(409);
    expect(alice.socket.readyState).toBe(1);
  });

  it("已经是访客的人兑换别的房间的邀请：同一份身份、同一个令牌，能在两个房间之间切换", async () => {
    const { api, invite, redeem, join, guestHeaders } = await start();
    await api("POST", "/api/rooms", { id: "design" });
    const first = await redeem((await invite(60)).token, "alice");
    const guestToken = first.body.token as string;
    const alice = await join("alice", "human", guestToken);
    await alice.next((event) => event.type === "room.snapshot");

    const designInvite = (
      await api("POST", "/api/rooms/design/invites", { expiresInMinutes: 120, allowAgents: true })
    ).body.token as string;
    const added = await api(
      "POST",
      "/api/invites/redeem",
      { token: designInvite, username: "alice", currentToken: guestToken },
      { "Content-Type": "application/json" },
    );
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      token: guestToken,
      roomId: "design",
      allowAgents: true,
      rooms: [
        { roomId: "general", allowAgents: false },
        { roomId: "design", allowAgents: true },
      ],
    });
    // 开着的页面侧栏多出这个房间
    const changed = await alice.next(
      (event) => event.type === "rooms.changed" && event.room.id === "design",
    );
    expect(changed.type).toBe("rooms.changed");

    const headers = guestHeaders(guestToken);
    const rooms = (await api("GET", "/api/rooms", undefined, headers)).body.rooms as Array<{
      id: string;
    }>;
    expect(rooms.map((room) => room.id).sort()).toEqual(["design", "general"]);
    expect((await api("GET", "/api/rooms/design/messages", undefined, headers)).status).toBe(200);
    // 默认的还是第一次加入的房间
    expect((await api("GET", "/api/access", undefined, headers)).body).toMatchObject({
      role: "guest",
      roomId: "general",
      rooms: [{ roomId: "general" }, { roomId: "design" }],
    });

    alice.send({ type: "room.switch", roomId: "design" });
    const switched = await alice.next((event) => event.type === "room.snapshot");
    expect(switched.type === "room.snapshot" && switched.self.roomId).toBe("design");
    alice.send({ type: "message.send", content: "hi design", clientMessageId: "m-design" });
    const posted = await alice.next((event) => event.type === "message.created");
    expect(posted.type === "message.created" && posted.message.roomId).toBe("design");

    // 带 Agent 要说进哪个房间：进不了的房间不行
    const bot = await api(
      "POST",
      "/api/guest-agents",
      { username: "alice-bot", roomId: "design" },
      headers,
    );
    expect(bot.status).toBe(201);
    expect(bot.body.roomId).toBe("design");
    expect(
      (await api("POST", "/api/guest-agents", { username: "x-bot", roomId: "secret" }, headers))
        .status,
    ).toBe(403);
  });

  it("移出一个房间只影响那个房间；移除这个人时所有房间一起移除", async () => {
    const { api, invite, redeem, join, guestHeaders } = await start();
    await api("POST", "/api/rooms", { id: "design" });
    const guestToken = (await redeem((await invite(60)).token, "alice")).body.token as string;
    const added = await api("POST", "/api/guests/x/rooms", {
      roomId: "design",
      expiresInMinutes: 60,
    });
    expect(added.status).toBe(404);
    const access = (await api("GET", "/api/access", undefined, guestHeaders(guestToken))).body;
    const generalRow = access.sessionId as string;

    // 房主让她也进 design（成员菜单「也让他进…」）
    const inGeneral = await join("alice", "human", guestToken);
    await inGeneral.next((event) => event.type === "room.snapshot");
    const add = await api("POST", `/api/guests/${generalRow}/rooms`, {
      roomId: "design",
      expiresInMinutes: null,
    });
    expect(add.status).toBe(201);
    const designRow = add.body.session.sessionId as string;
    await inGeneral.next((event) => event.type === "rooms.changed" && event.room.id === "design");
    expect(
      (
        await api("POST", `/api/guests/${generalRow}/rooms`, {
          roomId: "design",
          expiresInMinutes: 5,
        })
      ).body.code,
    ).toBe("ALREADY_IN_ROOM");
    const listed = await api("GET", `/api/guests/${designRow}/rooms`);
    expect(listed.body).toMatchObject({
      username: "alice",
      person: true,
      rooms: [
        { roomId: "general", state: "active" },
        { roomId: "design", state: "active", expiresAt: null },
      ],
    });

    const inDesign = await join("alice", "human", guestToken, "design");
    await inDesign.next((event) => event.type === "room.snapshot");

    // 移出 design：待在 design 的连接被告知换房间并断开；待在 general 的只是侧栏少了 design
    expect((await api("DELETE", `/api/guests/${designRow}`)).status).toBe(200);
    expect(await inDesign.next((event) => event.type === "room.access-ended")).toMatchObject({
      roomId: "design",
      reason: "revoked",
      fallbackRoomId: "general",
    });
    await inDesign.waitClosed();
    expect(await inGeneral.next((event) => event.type === "room.access-ended")).toMatchObject({
      roomId: "design",
    });
    expect(inGeneral.socket.readyState).toBe(1);
    expect(
      (await api("GET", "/api/rooms/design/messages", undefined, guestHeaders(guestToken))).status,
    ).toBe(403);
    expect(
      (await api("GET", "/api/access", undefined, guestHeaders(guestToken))).body,
    ).toMatchObject({ role: "guest", rooms: [{ roomId: "general" }] });

    // 再加回来，然后移除这个人：所有房间一起移除，页面回到入口页
    await api("POST", `/api/guests/${generalRow}/rooms`, {
      roomId: "design",
      expiresInMinutes: 60,
    });
    expect((await api("DELETE", `/api/guests/${generalRow}?scope=all`)).status).toBe(200);
    expect(errorCode(await inGeneral.next((event) => event.type === "error"))).toBe(
      "SESSION_REVOKED",
    );
    expect(
      (await api("GET", "/api/access", undefined, guestHeaders(guestToken))).body,
    ).toMatchObject({ role: "none", reason: "revoked" });
  });

  it("一个房间到期，待在那里的连接换到还能进的房间；别的房间照常", async () => {
    const { api, invite, redeem, join, guestHeaders, advance } = await start();
    await api("POST", "/api/rooms", { id: "design" });
    const guestToken = (await redeem((await invite(60)).token, "alice")).body.token as string;
    const designInvite = (await api("POST", "/api/rooms/design/invites", { expiresInMinutes: 180 }))
      .body.token as string;
    await api(
      "POST",
      "/api/invites/redeem",
      { token: designInvite, username: "alice", currentToken: guestToken },
      { "Content-Type": "application/json" },
    );
    const inGeneral = await join("alice", "human", guestToken);
    await inGeneral.next((event) => event.type === "room.snapshot");

    advance(61 * 60_000);
    expect(await inGeneral.next((event) => event.type === "room.access-ended")).toMatchObject({
      roomId: "general",
      reason: "expired",
      fallbackRoomId: "design",
    });
    await inGeneral.waitClosed();
    expect(
      (await api("GET", "/api/access", undefined, guestHeaders(guestToken))).body,
    ).toMatchObject({ role: "guest", roomId: "design", rooms: [{ roomId: "design" }] });
    // 重连到已经结束的房间：一样告诉它换房间
    const stale = await join("alice", "human", guestToken, "general");
    expect(await stale.next((event) => event.type === "room.access-ended")).toMatchObject({
      reason: "expired",
      fallbackRoomId: "design",
    });
    const back = await join("alice", "human", guestToken, "design");
    const snapshot = await back.next((event) => event.type === "room.snapshot");
    expect(snapshot.type === "room.snapshot" && snapshot.self.roomId).toBe("design");
  });

  it("访客收不到其他房间的跨房间事件", async () => {
    const { invite, redeem, join, api } = await start();
    const guestToken = (await redeem((await invite(60)).token, "alice")).body.token as string;
    const alice = await join("alice", "human", guestToken);
    await alice.next((event) => event.type === "room.snapshot");
    await api("POST", "/api/rooms", { name: "secret" });
    await api("PATCH", "/api/rooms/general", { name: "大厅" });
    const changed = await alice.next((event) => event.type === "rooms.changed");
    expect(changed.type === "rooms.changed" && changed.room.id).toBe("general");
    expect(
      alice.events.some((event) => event.type === "rooms.changed" && event.room.id === "secret"),
    ).toBe(false);
  });
});

describe("Issue #42 本机密钥信任、/api/local/exchange 与 --trust-loopback", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function startLocal(options: { trustLoopback?: boolean; databasePath?: string } = {}) {
    let now = 1_700_000_000_000;
    const app = await buildApp({
      databasePath: options.databasePath ?? ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      now: () => now,
      ...(options.trustLoopback ? { trustLoopback: true } : {}),
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        spawn: () => {
          throw new Error("no spawn");
        },
        probe: async () => ({ installed: true, version: "1.0.0" }),
      },
    });
    close = () => app.close();
    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    return {
      app,
      localSecret,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it("POST /api/local/exchange 校验网络本机与密钥、签发 HttpOnly/SameSite=Strict cookie，并对错误尝试限速", async () => {
    const { app, localSecret, advance } = await startLocal();

    // 1. 经代理或远端请求即使拿到密钥也不能兑换
    const proxied = await app.inject({
      method: "POST",
      url: "/api/local/exchange",
      remoteAddress: "127.0.0.1",
      headers: { "x-forwarded-for": "203.0.113.9" },
      payload: { secret: localSecret },
    });
    expect(proxied.statusCode).toBe(403);
    expect(proxied.headers["set-cookie"]).toBeUndefined();

    // 2. 错误密钥 401，且不能解锁
    const wrong = await app.inject({
      method: "POST",
      url: "/api/local/exchange",
      remoteAddress: "127.0.0.1",
      payload: { secret: "wrong-secret" },
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.headers["set-cookie"]).toBeUndefined();

    // 3. 正确密钥兑换成功：Set-Cookie 带 HttpOnly、SameSite=Strict
    const ok = await app.inject({
      method: "POST",
      url: "/api/local/exchange",
      remoteAddress: "127.0.0.1",
      payload: { secret: localSecret },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(ok.json()).toEqual({ ok: true });
    const rawCookie = String(ok.headers["set-cookie"]);
    expect(rawCookie).toContain(`hive_local=${localSecret}`);
    expect(rawCookie).toContain("Max-Age=31536000");
    expect(rawCookie).toContain("HttpOnly");
    expect(rawCookie).toContain("SameSite=Strict");
    expect(rawCookie).toContain("Path=/");

    // 4. 凭该 cookie 在本机可正常访问房主接口
    const cookieHeader = { cookie: `hive_local=${localSecret}` };
    expect(
      (
        await app.inject({ url: "/api/meta", remoteAddress: "127.0.0.1", headers: cookieHeader })
      ).json().joinToken,
    ).toBe("test-token");
    expect(
      (
        await app.inject({ url: "/api/access", remoteAddress: "127.0.0.1", headers: cookieHeader })
      ).json(),
    ).toMatchObject({ role: "owner", joinToken: "test-token" });
    const sessionResponse = await app.inject({
      url: "/api/local/session",
      remoteAddress: "127.0.0.1",
      headers: cookieHeader,
    });
    expect(sessionResponse.headers["cache-control"]).toBe("no-store");
    const sessionOwnerToken = sessionResponse.json().ownerToken as string;
    // /api/local/session 下发的 ownerToken 是每次启动生成的临时令牌，绝不泄露磁盘持久化 localSecret
    expect(sessionOwnerToken).toMatch(/^[0-9a-f]{64}$/);
    expect(sessionOwnerToken).not.toBe(localSecret);
    expect(
      (
        await app.inject({
          url: "/api/local/agents",
          remoteAddress: "127.0.0.1",
          headers: { "x-hive-owner": sessionOwnerToken },
        })
      ).statusCode,
    ).toBe(200);
    // 临时 ownerToken 不能用于 /api/local/exchange 换取长期 cookie，也不能直接冒充 hive_local cookie
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/local/exchange",
          remoteAddress: "127.0.0.1",
          payload: { secret: sessionOwnerToken },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          url: "/api/local/agents",
          remoteAddress: "127.0.0.1",
          headers: { cookie: `hive_local=${sessionOwnerToken}` },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          url: "/api/local/agents",
          remoteAddress: "127.0.0.1",
          headers: cookieHeader,
        })
      ).statusCode,
    ).toBe(200);

    // 5. 同样的 cookie 若经代理或远端发来仍被拒绝
    expect(
      (
        await app.inject({
          url: "/api/access",
          remoteAddress: "127.0.0.1",
          headers: { ...cookieHeader, "cf-connecting-ip": "198.51.100.2" },
        })
      ).json(),
    ).toEqual({ role: "none", reason: "no_invite" });
    expect(
      (
        await app.inject({
          url: "/api/local/agents",
          remoteAddress: "203.0.113.5",
          headers: cookieHeader,
        })
      ).statusCode,
    ).toBe(403);

    // 6. 连续错误尝试达到上限后触发 429 限速，过窗口恢复（前面已累计 2 次失败，再失败 8 次达到上限 10 次）
    for (let i = 0; i < 8; i++) {
      const attempt = await app.inject({
        method: "POST",
        url: "/api/local/exchange",
        remoteAddress: "127.0.0.1",
        payload: { secret: "bad" },
      });
      expect(attempt.statusCode).toBe(401);
    }
    const limited = await app.inject({
      method: "POST",
      url: "/api/local/exchange",
      remoteAddress: "127.0.0.1",
      payload: { secret: localSecret },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().code).toBe("LOCAL_EXCHANGE_RATE_LIMITED");

    advance(11 * 60_000);
    const recovered = await app.inject({
      method: "POST",
      url: "/api/local/exchange",
      remoteAddress: "127.0.0.1",
      payload: { secret: localSecret },
    });
    expect(recovered.statusCode).toBe(200);
  });

  it("本机 Agent 仅持 joinToken 在回环地址上无法越权访问 /api/local/*", async () => {
    const { app } = await startLocal();
    const joinAuth = { authorization: "Bearer test-token" };
    // 带 joinToken 可以过网络本机限制（如本地附件路径解析，文件不存在回 404 而非 403）
    expect(
      (
        await app.inject({
          url: "/api/attachments/missing-id/local-path",
          remoteAddress: "127.0.0.1",
          headers: joinAuth,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          url: "/api/attachments/missing-id/local-path",
          remoteAddress: "203.0.113.5",
          headers: joinAuth,
        })
      ).statusCode,
    ).toBe(403);
    // 但拿不到 /api/local/session 的 ownerToken，也过不了 /api/local/agents
    expect(
      (
        await app.inject({
          url: "/api/local/session",
          remoteAddress: "127.0.0.1",
          headers: joinAuth,
        })
      ).json().ownerToken,
    ).toBeUndefined();
    expect(
      (
        await app.inject({
          url: "/api/local/agents",
          remoteAddress: "127.0.0.1",
          headers: { ...joinAuth, "x-hive-owner": "test-token" },
        })
      ).statusCode,
    ).toBe(401);
  });

  it("启用 trustLoopback 时恢复旧的回环地址即房主行为", async () => {
    const { app } = await startLocal({ trustLoopback: true });
    expect(
      (
        await app.inject({
          url: "/api/meta",
          remoteAddress: "127.0.0.1",
          headers: { host: "127.0.0.1:8787" },
        })
      ).json().joinToken,
    ).toBe("test-token");
    expect(
      (await app.inject({ url: "/api/access", remoteAddress: "127.0.0.1" })).json(),
    ).toMatchObject({ role: "owner", joinToken: "test-token" });
    expect(
      (await app.inject({ url: "/api/local/session", remoteAddress: "127.0.0.1" })).json()
        .ownerToken,
    ).toEqual(expect.any(String));
  });

  it("同一数据目录重启后沿用 local-secret，旧浏览器 cookie 仍可访问房主接口；损坏时 warn 并重生成", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hive-secret-restart-"));
    const dbPath = path.join(dir, "hive.sqlite");
    const secretPath = path.join(dir, "local-secret");
    try {
      const { app: app1 } = await startLocal({ databasePath: dbPath });
      const secret1 = readFileSync(secretPath, "utf8").trim();
      expect(secret1).toMatch(/^[0-9a-f]{64}$/);
      const ex = await app1.inject({
        method: "POST",
        url: "/api/local/exchange",
        remoteAddress: "127.0.0.1",
        payload: { secret: secret1 },
      });
      expect(ex.statusCode).toBe(200);
      expect(String(ex.headers["set-cookie"])).toContain("Max-Age=31536000");
      const session1Token = (
        await app1.inject({
          url: "/api/local/session",
          remoteAddress: "127.0.0.1",
          headers: { cookie: `hive_local=${secret1}` },
        })
      ).json().ownerToken as string;
      expect(session1Token).toMatch(/^[0-9a-f]{64}$/);
      expect(session1Token).not.toBe(secret1);
      await app1.close();
      close = undefined;

      // 第二次在同一个数据目录启动：沿用同一个密钥，旧 cookie 仍然有效；临时 ownerToken 每次启动重新生成
      const { app: app2 } = await startLocal({ databasePath: dbPath });
      expect(readFileSync(secretPath, "utf8").trim()).toBe(secret1);
      const cookieHeader = { cookie: `hive_local=${secret1}` };
      expect(
        (
          await app2.inject({
            url: "/api/access",
            remoteAddress: "127.0.0.1",
            headers: cookieHeader,
          })
        ).json(),
      ).toMatchObject({ role: "owner", joinToken: "test-token" });
      expect(
        (
          await app2.inject({ url: "/api/meta", remoteAddress: "127.0.0.1", headers: cookieHeader })
        ).json().joinToken,
      ).toBe("test-token");
      const session2Token = (
        await app2.inject({
          url: "/api/local/session",
          remoteAddress: "127.0.0.1",
          headers: cookieHeader,
        })
      ).json().ownerToken as string;
      expect(session2Token).toMatch(/^[0-9a-f]{64}$/);
      expect(session2Token).not.toBe(secret1);
      expect(session2Token).not.toBe(session1Token);
      expect(
        (
          await app2.inject({
            url: "/api/local/agents",
            remoteAddress: "127.0.0.1",
            headers: { "x-hive-owner": session2Token },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await app2.inject({
            url: "/api/local/agents",
            remoteAddress: "127.0.0.1",
            headers: { "x-hive-owner": session1Token },
          })
        ).statusCode,
      ).toBe(401);
      expect(
        (
          await app2.inject({
            url: "/api/local/agents",
            remoteAddress: "127.0.0.1",
            headers: cookieHeader,
          })
        ).statusCode,
      ).toBe(200);
      await app2.close();
      close = undefined;

      // 密钥文件损坏时：重生成合法的新密钥（warn 日志在 local-access.test.ts 单测验证）
      writeFileSync(secretPath, "corrupted-secret\n");
      const { app: app3 } = await startLocal({ databasePath: dbPath });
      const regenerated = readFileSync(secretPath, "utf8").trim();
      expect(regenerated).toMatch(/^[0-9a-f]{64}$/);
      expect(regenerated).not.toBe("corrupted-secret");
      expect(
        (
          await app3.inject({
            url: "/api/access",
            remoteAddress: "127.0.0.1",
            headers: cookieHeader,
          })
        ).json(),
      ).toEqual({ role: "none", reason: "no_invite" });
    } finally {
      await close?.();
      close = undefined;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
