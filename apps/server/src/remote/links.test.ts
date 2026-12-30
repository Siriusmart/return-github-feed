import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, GuestServer, RemoteMention, ServerEvent } from "@superhive/protocol";
import { buildApp } from "../app.js";
import { GuestRooms, GuestRoomsStore, guestFetch } from "../guest-rooms.js";
import type { ImChannelDriver, ImRich } from "../im/types.js";
import type { RemoteFetch } from "../remote-join-core.js";
import { Peer } from "../test-peer.js";
import { RemoteLinks, type LinkPeers, type RemoteMentionNotice } from "./links.js";
import {
  ANOTHER_COMPUTER,
  guestRecordOf,
  guestStoreWith,
  remotePeersFor,
  startPeerHive,
  type PeerGuest,
  type PeerHive,
} from "./test-pair.js";

/**
 * 后台连接（remote/links.ts）：对方是一台真的 Hive（test-pair.ts 的「假对方」），本机这边用真的 RemotePeers、
 * GuestRooms。最后一组起一台真的本机 Hive，接上假的飞书通道，看 app.ts 的接线。不往真飞书发任何东西
 */
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const fromAnotherComputer: RemoteFetch = (url, init = {}) =>
  guestFetch(url, { ...init, headers: { ...init.headers, ...ANOTHER_COMPUTER } });

const TIMINGS = { retryBaseMs: 50, flushMs: 30, idleMs: 300, heartbeatMs: 80, reconcileMs: 60_000 };

/** 对方房主在房间里发一条，等它回来 */
async function say(socket: Peer, content: string): Promise<ChatMessage> {
  const clientMessageId = `m-${Math.random().toString(36).slice(2)}`;
  socket.send({ type: "message.send", content, clientMessageId });
  const created = (await socket.next(
    (event) =>
      event.type === "message.created" && event.message.clientMessageId === clientMessageId,
  )) as { message: ChatMessage };
  return created.message;
}

/** 对方：general、design 两个房间，rd 是访客、两个都能进；xiaoming 是对方房主，两个房间各连一条 */
async function startPeer(): Promise<{
  peer: PeerHive;
  guest: PeerGuest;
  generalRow: string;
  designRow: string;
  xiaoming: Peer;
  xiaomingDesign: Peer;
}> {
  const peer = await startPeerHive();
  cleanups.push(() => peer.close());
  await peer.createRoom("design", "设计评审");
  const guest = await peer.invite("rd");
  const generalRow = (await peer.asGuest(guest, "GET", "/api/access")).body.sessionId as string;
  const added = await peer.owner("POST", `/api/guests/${generalRow}/rooms`, {
    roomId: "design",
    expiresInMinutes: null,
  });
  expect(added.status).toBe(201);
  const designRow = added.body.session.sessionId as string;
  const xiaoming = await peer.connectOwner("xiaoming", "general");
  const xiaomingDesign = await peer.connectOwner("xiaoming", "design");
  return { peer, guest, generalRow, designRow, xiaoming, xiaomingDesign };
}

async function setup(
  options: {
    features?: string[];
    viewed?: string;
    /** 第一次 openSocket 等它放行再连（测「正在连的时候换了令牌」） */
    holdFirstSocket?: Promise<void>;
  } = {},
) {
  const remote = await startPeer();
  const { peer, guest } = remote;
  const local = guestStoreWith([
    // 对方 /api/meta 报的名字就是 SuperHive（连上时 GuestRooms 再问一遍会照它改）
    guestRecordOf(peer, guest, {
      name: "SuperHive",
      rooms: [
        { id: "general", name: "大厅", unread: false },
        { id: "design", name: "设计评审", unread: false },
      ],
    }),
  ]);
  cleanups.push(local.cleanup);
  const guestRooms = new GuestRooms({ store: local.store, fetch: fromAnotherComputer });
  const remotePeers = remotePeersFor(local.store);
  /** 后台连接开过的 WebSocket、发出去的每一帧、purge 过的编号 */
  const sockets: WebSocket[] = [];
  const frames: Array<Record<string, unknown>> = [];
  const purged: string[] = [];
  /** 每次发 participant.join 时已经推过几次 guest-rooms.changed（等「补完」用） */
  const joinMarks: number[] = [];
  let held = false;
  let onHeld!: () => void;
  /** 第一次 openSocket 停住了（holdFirstSocket） */
  const firstSocketHeld = new Promise<void>((resolve) => (onHeld = resolve));
  const peers: LinkPeers = {
    byKey: (key) => remotePeers.byKey(key),
    info: async (key, init) => {
      const info = await remotePeers.info(key, init);
      // 装成没升级的对方：不报 presence.background
      return options.features ? { ...info, features: options.features } : info;
    },
    request: (key, url, init) => remotePeers.request(key, url, init),
    openSocket: async (key) => {
      if (options.holdFirstSocket && !sockets.length && !held) {
        held = true;
        onHeld();
        await options.holdFirstSocket;
      }
      const socket = await remotePeers.openSocket(key);
      const send = socket.send.bind(socket) as (data: string) => void;
      socket.send = ((data: string) => {
        const frame = JSON.parse(data) as Record<string, unknown>;
        if (frame.type === "participant.join") joinMarks.push(changes().length);
        frames.push(frame);
        send(data);
      }) as typeof socket.send;
      sockets.push(socket);
      return socket;
    },
    purge: (key) => {
      purged.push(key);
      remotePeers.purge(key);
    },
  };
  let pages = false;
  const emitted: ServerEvent[] = [];
  const pushed: Array<{ mention: RemoteMention; context: RemoteMentionNotice }> = [];
  /** onForget 收到的编号（排着的飞书推送要删掉的那几台） */
  const forgotten: string[] = [];
  const links = new RemoteLinks({
    peers,
    guestRooms,
    ownerPagesOpen: () => pages,
    emit: (event) => emitted.push(event),
    onMention: (mention, context) => pushed.push({ mention, context }),
    onForget: (key) => forgotten.push(key),
    timings: TIMINGS,
  });
  guestRooms.setOverlay((server) => links.decorate(server));
  cleanups.push(() => links.stop());
  if (options.viewed) links.viewed(peer.key, options.viewed);

  const changes = () =>
    emitted.filter(
      (event): event is Extract<ServerEvent, { type: "guest-rooms.changed" }> =>
        event.type === "guest-rooms.changed",
    );
  const remoteMentions = () =>
    emitted.filter(
      (event): event is Extract<ServerEvent, { type: "remote.mention" }> =>
        event.type === "remote.mention",
    );
  const joins = () => frames.filter((frame) => frame.type === "participant.join");
  /** 等第 n 次加入完成：加入后补已读位置和 @ 你的，补完推一次 guest-rooms.changed */
  const joined = async (count = 1) => {
    await vi.waitFor(() => expect(joins()).toHaveLength(count), { timeout: 3_000 });
    await vi.waitFor(() => expect(changes().length).toBeGreaterThan(joinMarks[count - 1]!), {
      timeout: 3_000,
    });
  };
  return {
    ...remote,
    /** newIdentity 以后：对方房主在 qa 里的连接 */
    xiaomingQa: undefined as Peer | undefined,
    store: local.store,
    guestRooms,
    links,
    sockets,
    frames,
    purged,
    forgotten,
    firstSocketHeld,
    emitted,
    pushed,
    changes,
    remoteMentions,
    joins,
    joined,
    setPages: (open: boolean) => {
      pages = open;
      links.ownerPagesChanged();
    },
  };
}

/**
 * 对方给 rd 发了一个新身份（同名，只能进新房间 qa；原来的身份还在，同名不能再换进 general），
 * guest-rooms.json 里这台换成新令牌，像重新加入过；还没对账
 */
async function newIdentity(t: Awaited<ReturnType<typeof setup>>) {
  await t.peer.createRoom("qa", "测试");
  const again = await t.peer.invite("rd", { roomId: "qa" });
  expect(again.token).not.toBe(t.guest.token);
  t.store.update(t.peer.origin, (current) => ({
    ...current,
    token: again.token,
    rooms: [{ id: "qa", name: "测试", unread: false }],
  }));
  t.xiaomingQa = await t.peer.connectOwner("xiaoming", "qa");
  return again;
}

describe("后台连接（对方是真的 Hive）", () => {
  it("对方认后台标记：加入带 background，对方不显示你在线；它加入的房间里 @ 你只记一条、推一次，别的房间的 @ 也收到；对方那边你的已读位置不动", async () => {
    const t = await setup();
    t.links.start();
    await t.joined();
    expect(t.joins()).toEqual([
      {
        type: "participant.join",
        username: "rd",
        participantType: "human",
        roomId: "general",
        token: t.guest.token,
        background: true,
      },
    ]);
    const members = (await t.peer.owner("GET", "/api/rooms/general/participants")).body
      .participants as Array<{ username: string; status: string }>;
    expect(members.find((member) => member.username === "rd")?.status ?? "offline").not.toBe(
      "online",
    );
    const readBefore = (await t.peer.asGuest(t.guest, "GET", "/api/read-state")).body;

    // 加入的房间：mention 和 message.created 各来一次；别的房间：只有 mention
    const here = await say(t.xiaoming, "@rd 看一下这版");
    const there = await say(t.xiaomingDesign, "@rd 设计稿也看下");
    await vi.waitFor(() => expect(t.pushed).toHaveLength(2));
    await sleep(150);
    expect(t.pushed.map((item) => item.mention.messageId).sort()).toEqual(
      [here.id, there.id].sort(),
    );
    expect(t.remoteMentions()).toHaveLength(2);
    const design = t.pushed.find((item) => item.mention.roomId === "design")!;
    expect(design.context).toEqual({ hiveName: "SuperHive", roomName: "设计评审" });
    expect(design.mention).toMatchObject({
      key: t.peer.key,
      roomId: "design",
      messageId: there.id,
      seq: there.seq,
      senderName: "xiaoming",
      preview: "@rd 设计稿也看下",
    });
    expect(t.remoteMentions().find((event) => event.mention.roomId === "design")).toMatchObject({
      hiveName: "SuperHive",
      roomName: "设计评审",
    });
    expect(
      t.links
        .mentions(t.peer.key)
        .map((mention) => mention.messageId)
        .sort(),
    ).toEqual([here.id, there.id].sort());
    // 侧栏：档位、还没看的 @ 条数和在哪几个房间
    const server = t.guestRooms.list()[0]!;
    expect(server).toMatchObject({ tier: "full", mentions: 2 });
    expect([...(server.mentionRooms ?? [])].sort()).toEqual(["design", "general"]);

    // 对方那边你的已读位置没动；心跳照发
    expect((await t.peer.asGuest(t.guest, "GET", "/api/read-state")).body).toEqual(readBefore);
    await vi.waitFor(() =>
      expect(
        t.frames.filter((frame) => frame.type === "presence.heartbeat").length,
      ).toBeGreaterThanOrEqual(2),
    );

    // 在别处看过了设计评审：只剩大厅那条没看，侧栏只标大厅（之后设计评审又来了别的消息也不标它）
    await t.peer.asGuest(t.guest, "PUT", "/api/read-state", { rooms: { design: there.seq } });
    await vi.waitFor(() =>
      expect(t.guestRooms.list()[0]).toMatchObject({ mentions: 1, mentionRooms: ["general"] }),
    );
  });

  it("连上时补回来的 @ 只进摘要、不推；断线后 1 秒级重连，补回来的不重推；关了推送只给本机页面、不推飞书；每分钟最多推 8 条", async () => {
    const t = await setup();
    const old = await say(t.xiaoming, "@rd 早先的");
    t.links.start();
    await t.joined();
    await vi.waitFor(() => expect(t.links.mentions()).toHaveLength(1));
    expect(t.links.mentions()[0]!.messageId).toBe(old.id);
    expect(t.pushed).toEqual([]);
    expect(t.remoteMentions()).toEqual([]);

    const fresh = await say(t.xiaoming, "@rd 新的");
    await vi.waitFor(() => expect(t.pushed).toHaveLength(1));
    expect(t.pushed[0]!.mention.messageId).toBe(fresh.id);

    // 断线：退避以后重连，补回来的两条都见过，不再推
    t.sockets[0]!.terminate();
    await t.joined(2);
    await sleep(150);
    expect(t.sockets).toHaveLength(2);
    expect(t.pushed).toHaveLength(1);
    expect(t.remoteMentions()).toHaveLength(1);
    expect(t.links.mentions().map((mention) => mention.messageId)).toEqual([fresh.id, old.id]);

    // 关了这台的飞书推送：本机页面照样收到，不交给 onMention
    expect(t.guestRooms.setPushMentions(t.peer.key, false)).toBeDefined();
    const muted = await say(t.xiaoming, "@rd 关了推送以后");
    await vi.waitFor(() => expect(t.remoteMentions()).toHaveLength(2));
    expect(t.remoteMentions()[1]!.mention.messageId).toBe(muted.id);
    expect(t.pushed).toHaveLength(1);

    // 打开推送，一下来 10 条：页面 10 条，飞书只推 8 条（同一分钟里已经推过 1 条）
    t.guestRooms.setPushMentions(t.peer.key, true);
    for (let index = 0; index < 10; index += 1) await say(t.xiaoming, `@rd 第 ${index} 条`);
    await vi.waitFor(() => expect(t.remoteMentions()).toHaveLength(12));
    expect(t.pushed).toHaveLength(8);
  });

  it("未读：对方那个房间有新消息标未读、写回 guest-rooms.json 并推 guest-rooms.changed；在对方那边读了清掉", async () => {
    const t = await setup();
    t.links.start();
    await t.joined();
    const message = await say(t.xiaomingDesign, "大家看下新的排期");
    const unreadOf = (server: GuestServer | undefined) =>
      server?.rooms.find((room) => room.id === "design")?.unread;
    await vi.waitFor(() => expect(unreadOf(t.changes().at(-1)?.server)).toBe(true));
    expect(t.store.list()[0]!.rooms.find((room) => room.id === "design")).toMatchObject({
      unread: true,
    });
    expect(JSON.stringify(t.changes().at(-1))).not.toContain(t.guest.token);

    // 在对方页面上读了
    expect(
      (
        await t.peer.asGuest(t.guest, "PUT", "/api/read-state", {
          rooms: { design: message.seq },
        })
      ).status,
    ).toBe(200);
    await vi.waitFor(() => expect(unreadOf(t.changes().at(-1)?.server)).toBe(false));
    expect(t.store.list()[0]!.rooms.find((room) => room.id === "design")?.unread).toBe(false);
  });

  it("被移出一个房间：从列表里拿掉，那个房间的 @ 也去掉；连接留着", async () => {
    const t = await setup();
    t.links.start();
    await t.joined();
    await say(t.xiaomingDesign, "@rd 设计稿");
    const here = await say(t.xiaoming, "@rd 大厅这条");
    await vi.waitFor(() => expect(t.links.mentions()).toHaveLength(2));

    expect((await t.peer.owner("DELETE", `/api/guests/${t.designRow}`)).status).toBe(200);
    await vi.waitFor(() =>
      expect(t.store.list()[0]!.rooms.map((room) => room.id)).toEqual(["general"]),
    );
    expect(t.links.mentions().map((mention) => mention.messageId)).toEqual([here.id]);
    await vi.waitFor(() =>
      expect(
        t
          .changes()
          .at(-1)
          ?.server.rooms.map((room) => room.id),
      ).toEqual(["general"]),
    );
    expect(t.store.list()[0]!.status).not.toBe("ended");
    expect(t.sockets).toHaveLength(1);
    expect(t.sockets[0]!.readyState).toBe(t.sockets[0]!.OPEN);
  });

  it("身份结束（对方移除了这个人）：标 ended、清掉这台（purge）、记着的 @ 清掉，不再重连", async () => {
    const t = await setup();
    t.links.start();
    await t.joined();
    await say(t.xiaoming, "@rd 在吗");
    await vi.waitFor(() => expect(t.links.mentions()).toHaveLength(1));

    expect((await t.peer.owner("DELETE", `/api/guests/${t.generalRow}?scope=all`)).status).toBe(
      200,
    );
    await vi.waitFor(() => expect(t.store.list()[0]!.status).toBe("ended"));
    expect(t.purged).toEqual([t.peer.key]);
    expect(t.forgotten).toEqual([t.peer.key]);
    expect(t.links.mentions()).toEqual([]);
    expect(t.changes().at(-1)?.server).toMatchObject({ status: "ended", mentions: 0 });
    await sleep(300);
    expect(t.sockets).toHaveLength(1);
    expect(t.sockets[0]!.readyState).toBe(t.sockets[0]!.CLOSED);
    t.links.reconcile();
    await sleep(100);
    expect(t.sockets).toHaveLength(1);
  });

  it("身份结束后马上用新邀请重新加入（不等 30 秒一次的对账）：丢掉结束过的那条，用新令牌连上", async () => {
    const t = await setup();
    t.links.start();
    await t.joined();
    expect((await t.peer.owner("DELETE", `/api/guests/${t.generalRow}?scope=all`)).status).toBe(
      200,
    );
    await vi.waitFor(() => expect(t.store.list()[0]!.status).toBe("ended"));

    // 加入路由写进新令牌以后马上对账
    const again = await t.peer.invite("rd");
    expect(again.token).not.toBe(t.guest.token);
    t.store.update(t.peer.origin, (current) => ({ ...current, token: again.token, status: "ok" }));
    t.links.reconcile();
    await t.joined(2);
    expect(t.joins()[1]).toMatchObject({ token: again.token, background: true });
    expect(t.sockets[1]!.readyState).toBe(t.sockets[1]!.OPEN);
    await say(t.xiaoming, "@rd 回来了");
    await vi.waitFor(() => expect(t.links.mentions()).toHaveLength(1));
  });

  it("只换了令牌、名字没变：对账时换成新令牌重连", async () => {
    const t = await setup();
    t.links.start();
    await t.joined();
    const again = await newIdentity(t);
    t.links.reconcile();
    await t.joined(2);
    expect(t.joins().map((join) => join.token)).toEqual([t.guest.token, again.token]);
    expect(t.joins()[1]).toMatchObject({ username: "rd", roomId: "qa" });
    await vi.waitFor(() => expect(t.sockets[0]!.readyState).toBe(t.sockets[0]!.CLOSED));
    expect(t.sockets[1]!.readyState).toBe(t.sockets[1]!.OPEN);
  });

  it("正在连的时候换了令牌：那次连接作废，只用新令牌连一条", async () => {
    let release!: () => void;
    const t = await setup({ holdFirstSocket: new Promise<void>((resolve) => (release = resolve)) });
    t.links.start();
    // 第一次停在 openSocket 之前（已经读了旧令牌）
    await t.firstSocketHeld;
    const again = await newIdentity(t);
    t.links.reconcile();
    // 新的那次还没连完，旧的那次就接着往下走
    release();
    await t.joined(1);
    await sleep(300);
    expect(t.joins().map((join) => join.token)).toEqual([again.token]);
    expect(t.sockets.filter((socket) => socket.readyState === socket.OPEN)).toHaveLength(1);
  });

  it("旧令牌那条被断开、说身份结束，记录里已经换成新令牌：只换这条连接，不标 ended、不清掉这台", async () => {
    const t = await setup();
    t.links.start();
    await t.joined();
    // 还没来得及对账：记录里已经是新令牌，旧令牌那条先被对方以「身份被移除」断开
    const again = await newIdentity(t);
    const old = t.sockets[0]!;
    old.emit("close", 4401, Buffer.from("revoked"));
    old.terminate();

    await t.joined(2);
    expect(t.joins()[1]).toMatchObject({ token: again.token });
    expect(t.store.list()[0]).toMatchObject({ status: "ok", token: again.token });
    expect(t.purged).toEqual([]);
    expect(t.forgotten).toEqual([]);
    await say(t.xiaomingQa!, "@rd 新身份");
    await vi.waitFor(() => expect(t.links.mentions()).toHaveLength(1));

    // 新令牌这条再被说身份结束：照常标 ended、清掉
    t.sockets[1]!.emit("close", 4401, Buffer.from("revoked"));
    t.sockets[1]!.terminate();
    await vi.waitFor(() => expect(t.store.list()[0]!.status).toBe("ended"));
    expect(t.purged).toEqual([t.peer.key]);
    expect(t.links.mentions()).toEqual([]);
  });

  it("对方没升级（不报 presence.background）：只在本机有房主页面时连、不带后台标记；页面全关一阵后断开", async () => {
    const t = await setup({ features: [] });
    t.links.start();
    await sleep(200);
    expect(t.sockets).toEqual([]);

    t.setPages(true);
    await t.joined();
    expect(t.joins()[0]).not.toHaveProperty("background");

    // 页面全关：等一阵（测试里 300ms，平时 5 分钟）才断开；中间又开了就不断
    t.setPages(false);
    await sleep(150);
    expect(t.sockets[0]!.readyState).toBe(t.sockets[0]!.OPEN);
    await vi.waitFor(() => expect(t.sockets[0]!.readyState).toBe(t.sockets[0]!.CLOSED));
    await sleep(200);
    expect(t.sockets).toHaveLength(1);

    // 再开页面：重新连上
    t.setPages(true);
    await t.joined(2);
  });

  it("进最近在本机界面里看过的房间；它没了就进第一个", async () => {
    const t = await setup({ viewed: "design" });
    t.links.start();
    await t.joined();
    expect(t.joins()[0]).toMatchObject({ roomId: "design" });
    // 加入的是 design：design 里 @ 你的 mention、message.created 也只记一条
    await say(t.xiaomingDesign, "@rd 这里");
    await vi.waitFor(() => expect(t.pushed).toHaveLength(1));
    await sleep(100);
    expect(t.pushed).toHaveLength(1);

    t.links.viewed(t.peer.key, "nope");
    t.sockets[0]!.terminate();
    await t.joined(2);
    expect(t.joins()[1]).toMatchObject({ roomId: "general" });
  });

  it("忘掉这台：对账时断开、交给 onForget（删排着的飞书推送）；看过哪个房间也忘掉，再加回来进第一个", async () => {
    const t = await setup({ viewed: "design" });
    t.links.start();
    await t.joined();
    expect(t.joins()[0]).toMatchObject({ roomId: "design" });
    const record = t.store.list()[0]!;
    t.store.forget(t.peer.origin);
    t.links.reconcile();
    expect(t.forgotten).toEqual([t.peer.key]);
    await vi.waitFor(() => expect(t.sockets[0]!.readyState).toBe(t.sockets[0]!.CLOSED));

    t.store.update(t.peer.origin, () => record, { unforget: true });
    t.links.reconcile();
    await t.joined(2);
    expect(t.joins()[1]).toMatchObject({ roomId: "general" });
  });

  it("对方推来的不像 Hive 的东西、乱写的房间 ID 一律不要", async () => {
    const t = await setup();
    t.links.start();
    await t.joined();
    const socket = t.sockets[0]!;
    const fake = (event: object) => socket.emit("message", Buffer.from(JSON.stringify(event)));
    fake({
      type: "mention",
      roomId: "../etc",
      messageId: "x",
      seq: 1,
      senderName: "a",
      preview: "p",
    });
    fake({
      type: "mention",
      roomId: "general",
      messageId: "not-a-uuid",
      seq: -1,
      senderName: "a",
      preview: "p",
    });
    fake({ type: "nope" });
    socket.emit("message", Buffer.from("{not json"));
    await sleep(100);
    expect(t.pushed).toEqual([]);
    expect(t.links.mentions()).toEqual([]);
  });
});

/* ---------- 接线：真的本机 Hive（app.ts）+ 假的飞书通道 ---------- */

type Sent = { chatId: string; text: string; rich?: ImRich };

function fakeFeishu() {
  const sent: Sent[] = [];
  let resolveLogin: ((owner: string) => void) | undefined;
  const driver: ImChannelDriver = {
    channel: "feishu",
    maxTextLength: 400,
    richTextLength: 2000,
    login: () =>
      new Promise((resolve) => {
        resolveLogin = (owner) =>
          resolve({
            ownerActorId: owner,
            label: "测试机器人",
            config: { appId: "cli_test", cardCallbacks: "1" },
            secret: "s3cret",
            identityKey: "appId",
          });
      }),
    createTransport: () => ({
      start: async () => undefined,
      sendText: async (chatId, text) => {
        sent.push({ chatId, text });
        return `out-${sent.length}`;
      },
      sendRich: async (chatId: string, rich: ImRich, text: string) => {
        sent.push({ chatId, text, rich });
        return `out-${sent.length}`;
      },
      updateRich: async () => undefined,
      close: async () => undefined,
    }),
  };
  return { sent, driver, login: () => resolveLogin };
}

describe("接线（app.ts）", () => {
  it("本机 Hive 开着就连上；对方 @ 你，本机房主页面收到 remote.mention、飞书私聊收到一张卡片；侧栏带档位和条数；本机界面经转接看过的房间，后台连接重连时进它；忘掉服务器马上断开", async () => {
    const remote = await startPeer();
    /** 对方收到的后台连接的加入（看是进了哪个房间） */
    const backgroundJoins: Array<{ socket: WebSocket; roomId: unknown }> = [];
    remote.peer.app.websocketServer.on("connection", (socket: WebSocket) =>
      socket.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (frame.type === "participant.join" && frame.background) {
          backgroundJoins.push({ socket, roomId: frame.roomId });
        }
      }),
    );
    const dir = mkdtempSync(path.join(tmpdir(), "hive-remote-links-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "guest-rooms.json");
    new GuestRoomsStore(file).update(remote.peer.origin, () =>
      guestRecordOf(remote.peer, remote.guest, { name: "SuperHive" }),
    );
    const feishu = fakeFeishu();
    const app = await buildApp({
      databasePath: ":memory:",
      token: "local-token",
      staticDir: "/definitely-not-present",
      guestRoomsFile: file,
      guestRoomsFetch: fromAnotherComputer,
      remotePeers: { headers: { ...ANOTHER_COMPUTER } },
      remoteLinks: { timings: TIMINGS },
      imDrivers: { feishu: feishu.driver },
      // 本机凭证（/api/local/session 给的 ownerToken）要有本机 Agent 管理才发
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        spawn: vi.fn(),
        probe: async () => ({ installed: false, version: null }),
      },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => app.close());
    const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const api = async (method: string, url: string, body?: unknown) => {
      const response = await fetch(`${origin}${url}`, {
        method,
        headers: {
          Authorization: "Bearer local-token",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as any };
    };
    /** 本机房主才能调的 /api/local/guest-rooms/*（带本机凭证） */
    const { ownerToken } = (
      await app.inject({
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json() as {
      ownerToken: string;
    };
    const local = async (method: string, url: string, body?: unknown) =>
      (
        await app.inject({
          method: method as "GET",
          url,
          headers: { "x-hive-owner": ownerToken },
          ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
        })
      ).json() as any;

    // 本机房主的页面
    const page = await Peer.connect(`${origin.replace("http", "ws")}/ws`);
    cleanups.push(() => page.socket.close());
    page.send({
      type: "participant.join",
      token: "local-token",
      username: "rd",
      participantType: "human",
      roomId: "general",
    });
    await page.next((event) => event.type === "room.snapshot");
    // 连上飞书（假的）：房主本人得先在房间里
    const login = await api("POST", "/api/rooms/general/im/login", {
      channel: "feishu",
      ownerName: "rd",
    });
    expect(login, JSON.stringify(login.body)).toMatchObject({ status: 201 });
    await vi.waitFor(() => expect(feishu.login()).toBeDefined());
    feishu.login()!("owner-open-id");
    await vi.waitFor(async () =>
      expect((await api("GET", "/api/im/connections")).body.connections[0]?.status).toBe(
        "connected",
      ),
    );

    await vi.waitFor(
      async () =>
        expect((await local("GET", "/api/local/guest-rooms")).servers[0].tier).toBe("full"),
      { timeout: 3_000 },
    );
    // 连上以后补完会推一次
    await page.next((event) => event.type === "guest-rooms.changed", 3_000);

    const message = await say(remote.xiaomingDesign, "@rd 设计稿看下");
    const pushed = (await page.next((event) => event.type === "remote.mention", 3_000)) as Extract<
      ServerEvent,
      { type: "remote.mention" }
    >;
    expect(pushed).toMatchObject({
      mention: { key: remote.peer.key, roomId: "design", messageId: message.id },
      hiveName: "SuperHive",
    });
    await vi.waitFor(() => expect(feishu.sent.filter((item) => item.rich)).toHaveLength(1));
    const card = feishu.sent.find((item) => item.rich)!;
    expect(card.chatId).toBe("user:owner-open-id");
    expect(card.rich).toMatchObject({
      title: "xiaoming 在 SuperHive 里 @ 了你",
      body: "@rd 设计稿看下",
      tone: "mention",
    });
    const servers = (await local("GET", "/api/local/guest-rooms")).servers as GuestServer[];
    expect(servers[0]).toMatchObject({ key: remote.peer.key, tier: "full", mentions: 1 });
    expect((await local("GET", "/api/local/guest-rooms/mentions")).mentions).toMatchObject([
      { messageId: message.id },
    ]);
    expect(
      (await local("GET", `/api/local/guest-rooms/mentions?key=${remote.peer.key}`)).mentions,
    ).toHaveLength(1);

    // 关了这台的推送：页面照样收到，飞书不再推
    await local("PUT", "/api/local/guest-rooms/push-mentions", {
      key: remote.peer.key,
      enabled: false,
    });
    await say(remote.xiaoming, "@rd 关了以后");
    await page.next((event) => event.type === "remote.mention", 3_000);
    await sleep(200);
    expect(feishu.sent.filter((item) => item.rich)).toHaveLength(1);

    // 本机界面经转接（/remote/…/ws，块 B 的 onViewed）在看对方的 design：后台连接下次连时进它
    expect(backgroundJoins.map((join) => join.roomId)).toEqual(["general"]);
    const view = await Peer.connect(`${origin.replace("http", "ws")}/remote/${remote.peer.key}/ws`);
    cleanups.push(() => view.socket.close());
    view.send({
      type: "participant.join",
      token: ownerToken,
      username: "rd",
      participantType: "human",
      roomId: "general",
    });
    await view.next((event) => event.type === "room.snapshot", 3_000);
    view.send({ type: "room.switch", roomId: "design" });
    await view.next(
      (event) => event.type === "room.snapshot" && event.self.roomId === "design",
      3_000,
    );
    view.socket.close();
    backgroundJoins[0]!.socket.terminate();
    await vi.waitFor(() => expect(backgroundJoins).toHaveLength(2), { timeout: 3_000 });
    expect(backgroundJoins[1]!.roomId).toBe("design");

    // 忘掉这台：马上断开，记着的 @ 跟着没了
    await local("POST", "/api/local/guest-rooms/forget", { origin: remote.peer.origin });
    expect((await local("GET", "/api/local/guest-rooms/mentions")).mentions).toEqual([]);
    await say(remote.xiaoming, "@rd 忘掉以后");
    await sleep(200);
    expect(page.events.filter((event) => event.type === "remote.mention")).toEqual([]);
  });
});
