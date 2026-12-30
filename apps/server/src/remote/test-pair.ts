/**
 * 测试用的「假对方」：起一台真的 Hive（buildApp）当别人的服务器，别人的房间那几块（A 对方那边、B 本机转接、
 * C 后台连接、E 只读界面的服务端测试）共用。
 *
 * 两台 Hive 在同一台电脑上时，对方会把从本机回环地址来、不带凭证的请求当成房主（app.ts 的 isOwnerRequest、
 * local-access.ts）。真实场景里两台不在一台电脑上；这里访客的 HTTP 请求和 WebSocket 握手一律带
 * ANOTHER_COMPUTER（x-forwarded-for），对方就按「别的电脑来的访客」对待，测出来的权限才对。
 *
 * 用法：
 * ```ts
 * const peer = await startPeerHive();            // 对方，记得 afterEach 里 peer.close()
 * const guest = await peer.invite("rd");          // 对方房主发邀请，rd 换成访客身份
 * const local = guestStoreWith([guestRecordOf(peer, guest)]);
 * const peers = remotePeersFor(local.store);      // 本机这边连对方用的，请求带 x-forwarded-for
 * await peers.request(peer.key, "/api/access", { method: "GET", maxBytes: 65536 });
 * ```
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp, type BuildAppOptions } from "../app.js";
import { GuestRoomsStore, type GuestRecord } from "../guest-rooms.js";
import { Peer } from "../test-peer.js";
import { RemotePeers, type RemotePeersOptions } from "./peers.js";
import { remoteKeyOf } from "./remote-key.js";

/** 带上它，对方就把请求当成从别的电脑来的 */
export const ANOTHER_COMPUTER: Readonly<Record<string, string>> = {
  "x-forwarded-for": "10.0.0.5",
};

/** 对方房主的令牌 */
export const PEER_OWNER_TOKEN = "peer-owner-token";

/** 在对方那边的一个访客身份 */
export type PeerGuest = { token: string; username: string; roomId: string };

type ApiResult = { status: number; body: any };

export type PeerHive = {
  app: FastifyInstance;
  /** http://127.0.0.1:端口 */
  origin: string;
  port: number;
  /** 本机这边给这台的编号（/remote/编号/…） */
  key: string;
  /** 以对方房主的身份调对方的接口 */
  owner(method: string, url: string, body?: unknown): Promise<ApiResult>;
  /** 以访客身份调对方的接口（带 ANOTHER_COMPUTER） */
  asGuest(guest: PeerGuest, method: string, url: string, body?: unknown): Promise<ApiResult>;
  /** 对方建一个房间 */
  createRoom(id: string, name?: string): Promise<void>;
  /** 对方房主传一个附件（还没随消息发出），返回附件信息（id、sha256……） */
  upload(
    roomId: string,
    name: string,
    content: Uint8Array | string,
  ): Promise<{ id: string; sha256: string; kind: string }>;
  /**
   * 对方房主发一个邀请，访客用它换成身份（同名再换会加到原来的身份上）。
   * invite 是邀请的其他选项（allowAgents、showTrace、showFiles……）
   */
  invite(
    username: string,
    options?: { roomId?: string; invite?: Record<string, unknown> },
  ): Promise<PeerGuest>;
  /**
   * 以访客身份连对方的 /ws（带 ANOTHER_COMPUTER）、加入房间，等到 room.snapshot 再交出去。
   * background 就是 participant.join 里的后台标记
   */
  connectGuest(
    guest: PeerGuest,
    options?: { roomId?: string; background?: boolean },
  ): Promise<Peer>;
  /** 以对方房主的身份连 /ws、加入房间（发消息、@ 人用） */
  connectOwner(username: string, roomId?: string): Promise<Peer>;
  /** 断开连过的 WebSocket、关掉对方 */
  close(): Promise<void>;
};

async function call(
  origin: string,
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<ApiResult> {
  const response = await fetch(`${origin}${url}`, {
    method,
    headers: {
      ...headers,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as unknown) : undefined };
}

/** 起一台对方：内存数据库、随机端口、房主令牌是 PEER_OWNER_TOKEN */
export async function startPeerHive(options: Partial<BuildAppOptions> = {}): Promise<PeerHive> {
  const app = await buildApp({
    databasePath: ":memory:",
    token: PEER_OWNER_TOKEN,
    staticDir: "/definitely-not-present",
    ...options,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  const sockets: Peer[] = [];
  const ownerHeaders = { Authorization: `Bearer ${PEER_OWNER_TOKEN}` };

  const owner = (method: string, url: string, body?: unknown) =>
    call(origin, method, url, ownerHeaders, body);
  const asGuest = (guest: PeerGuest, method: string, url: string, body?: unknown) =>
    call(
      origin,
      method,
      url,
      { ...ANOTHER_COMPUTER, Authorization: `Bearer ${guest.token}` },
      body,
    );

  const createRoom = async (id: string, name = `${id} 房间`) => {
    const created = await owner("POST", "/api/rooms", { id, name });
    if (created.status >= 300) throw new Error(`对方建房间失败：${created.status}`);
  };

  const upload: PeerHive["upload"] = async (roomId, name, content) => {
    const form = new FormData();
    form.append(
      "file",
      new Blob([typeof content === "string" ? content : new Uint8Array(content)]),
      name,
    );
    const response = await fetch(`${origin}/api/rooms/${roomId}/attachments`, {
      method: "POST",
      headers: ownerHeaders,
      body: form,
    });
    if (!response.ok) throw new Error(`对方传附件失败：${response.status}`);
    return (await response.json()) as { id: string; sha256: string; kind: string };
  };

  const invite: PeerHive["invite"] = async (username, inviteOptions = {}) => {
    const roomId = inviteOptions.roomId ?? "general";
    const created = await owner("POST", `/api/rooms/${roomId}/invites`, {
      expiresInMinutes: 60,
      ...inviteOptions.invite,
    });
    if (created.status >= 300) throw new Error(`对方发邀请失败：${created.status}`);
    const redeemed = await call(origin, "POST", "/api/invites/redeem", ANOTHER_COMPUTER, {
      token: created.body.token as string,
      username,
    });
    if (redeemed.status !== 200) throw new Error(`换邀请失败：${redeemed.status}`);
    return { token: redeemed.body.token as string, username, roomId };
  };

  const join = async (headers: Record<string, string> | undefined, event: object) => {
    const socket = await Peer.connect(`ws://127.0.0.1:${port}/ws`, headers);
    sockets.push(socket);
    socket.send(event);
    await socket.next((item) => item.type === "room.snapshot");
    return socket;
  };

  const connectGuest: PeerHive["connectGuest"] = (guest, joinOptions = {}) =>
    join(
      { ...ANOTHER_COMPUTER },
      {
        type: "participant.join",
        username: guest.username,
        participantType: "human",
        roomId: joinOptions.roomId ?? guest.roomId,
        token: guest.token,
        ...(joinOptions.background !== undefined ? { background: joinOptions.background } : {}),
      },
    );

  const connectOwner: PeerHive["connectOwner"] = (username, roomId = "general") =>
    join(undefined, {
      type: "participant.join",
      username,
      participantType: "human",
      roomId,
      token: PEER_OWNER_TOKEN,
    });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const socket of sockets.splice(0)) socket.socket.terminate();
    await app.close();
  };

  return {
    app,
    origin,
    port,
    key: remoteKeyOf(origin),
    owner,
    asGuest,
    createRoom,
    upload,
    invite,
    connectGuest,
    connectOwner,
    close,
  };
}

/** guest-rooms.json 里的一条：照「刚加入、刷新过」填好 */
export function guestRecordOf(
  peer: Pick<PeerHive, "origin">,
  guest: PeerGuest,
  extra: Partial<GuestRecord> = {},
): GuestRecord {
  const now = new Date().toISOString();
  return {
    origin: peer.origin,
    token: guest.token,
    username: guest.username,
    rooms: [{ id: guest.roomId, name: guest.roomId, unread: false }],
    status: "ok",
    refreshedAt: now,
    addedAt: now,
    ...extra,
  };
}

/** 临时目录里的 guest-rooms.json，记着这几台；用完 cleanup */
export function guestStoreWith(records: GuestRecord[]): {
  store: GuestRoomsStore;
  file: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(path.join(tmpdir(), "hive-remote-peers-"));
  const file = path.join(dir, "guest-rooms.json");
  const store = new GuestRoomsStore(file);
  // update 把新的加在最前：倒着加，列表顺序和传进来的一样
  for (const entry of [...records].reverse()) store.update(entry.origin, () => entry);
  return { store, file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * 本机这边连对方用的 RemotePeers：请求和握手带 ANOTHER_COMPUTER。本机 Hive 自己的端口默认没有
 * （测试里没起本机 Hive）；要测「不连自己」时传 selfPorts
 */
export function remotePeersFor(
  store: GuestRoomsStore,
  options: Partial<RemotePeersOptions> = {},
): RemotePeers {
  return new RemotePeers({
    store,
    selfPorts: () => [],
    ...options,
    headers: { ...ANOTHER_COMPUTER, ...options.headers },
  });
}

/** 本机这台：一台真的 buildApp，guest-rooms.json 里记着给的这几台，连对方带 ANOTHER_COMPUTER */
export type LocalHive = {
  app: FastifyInstance;
  origin: string;
  port: number;
  /** 本机房主令牌（/api/local/session 给本机网页的那个，放 x-hive-owner 或 Bearer） */
  ownerToken: string;
  /** 本机的接入令牌（joinToken，本机 Agent 拿的就是它）：/remote/… 不认 */
  joinToken: string;
  /** 数据目录（guest-rooms.json、remote-cache 都在这里） */
  dir: string;
  close(): Promise<void>;
};

export const LOCAL_JOIN_TOKEN = "local-join-token";

/**
 * 起本机这台：内存数据库、随机端口，guest-rooms.json 在临时目录里，事先记好 records。
 * 后台连接（remote/links.ts）默认不开，免得它连对方、按对方的 meta 改记着的名字，搅了只测转接的用例；
 * 要测后台连接、remote.mention 的传 `remoteLinks: { timings }`
 */
export async function startLocalHive(
  records: GuestRecord[],
  options: Partial<BuildAppOptions> = {},
): Promise<LocalHive> {
  const dir = mkdtempSync(path.join(tmpdir(), "hive-remote-local-"));
  const file = path.join(dir, "guest-rooms.json");
  const store = new GuestRoomsStore(file);
  for (const entry of [...records].reverse()) store.update(entry.origin, () => entry);
  const app = await buildApp({
    databasePath: ":memory:",
    token: LOCAL_JOIN_TOKEN,
    staticDir: "/definitely-not-present",
    guestRoomsFile: file,
    remotePeers: { headers: { ...ANOTHER_COMPUTER } },
    remoteLinks: false,
    // 本机 Agent 用不到，但 /api/local/session 要有它才给本机房主令牌
    localAgents: {
      cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
      serverUrl: "http://127.0.0.1:8787",
      spawn: () => {
        throw new Error("测试里不起本机 Agent");
      },
      probe: async () => ({ installed: false, version: null }),
    },
    ...options,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  const localSecret = (app as unknown as { localSecret: string }).localSecret;
  const session = (
    await app.inject({
      method: "GET",
      url: "/api/local/session",
      headers: { "x-hive-owner": localSecret },
    })
  ).json() as {
    ownerToken?: string;
  };
  if (!session.ownerToken) throw new Error("本机没给房主令牌");
  let closed = false;
  return {
    app,
    origin: `http://127.0.0.1:${port}`,
    port,
    ownerToken: session.ownerToken,
    joinToken: LOCAL_JOIN_TOKEN,
    dir,
    close: async () => {
      if (closed) return;
      closed = true;
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
