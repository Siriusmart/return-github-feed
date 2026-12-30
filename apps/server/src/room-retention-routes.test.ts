import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RETENTION_KEEP_RECENT, type ServerEvent } from "@superhive/protocol";
import { buildApp } from "./app.js";
import type { AttachmentStore } from "./attachment-store.js";
import type { HiveDatabase } from "./database.js";
import type { RoomRetentionService } from "./room-retention.js";
import { Peer } from "./test-peer.js";

const DAY = 24 * 60 * 60_000;
const cli = { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] };

describe("消息保留的接口", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function setup() {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      roomRetention: false,
      localAgents: {
        cli,
        serverUrl: "http://127.0.0.1:8787",
        spawn: vi.fn(),
        probe: async () => ({ installed: false, version: null }),
        readCliEffort: () => undefined,
      },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => app.close());
    const port = (app.server.address() as AddressInfo).port;
    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": localSecret },
      })
    ).json() as {
      ownerToken: string;
    };
    const owner = { "x-hive-owner": session.ownerToken };
    const database = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
    const retention = (app as unknown as { roomRetention: RoomRetentionService }).roomRetention;
    const attachments = (app as unknown as { attachmentStore: AttachmentStore }).attachmentStore;
    const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    cleanups.push(() => peer.socket.close());
    peer.send({
      type: "participant.join",
      username: "rd",
      participantType: "human",
      roomId: "general",
      token: "join-token",
    });
    await peer.next((event) => event.type === "room.snapshot");
    const rd = database.findParticipant("general", "rd")!;
    let counter = 0;
    const say = (content: string, daysAgo = 0) => {
      const { message } = database.createMessage(rd, {
        content,
        clientMessageId: `c-${counter++}`,
      });
      if (daysAgo)
        database
          .connection()
          .prepare("UPDATE messages SET created_at = ? WHERE id = ?")
          .run(new Date(Date.now() - daysAgo * DAY).toISOString(), message.id);
      return message;
    };
    const call = (method: "GET" | "PUT" | "POST", url: string, payload?: object) =>
      app.inject({ method, url, headers: owner, ...(payload ? { payload } : {}) });
    return { app, port, owner, database, retention, attachments, peer, say, call };
  }

  it("本机 Agent 关着（--no-local-agents）：房主照样能看占用、改成永久、手动删、整理数据库，Agent 的接口还是关着", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      roomRetention: false,
    });
    cleanups.push(() => app.close());
    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": localSecret },
      })
    ).json() as {
      enabled: boolean;
      owner?: { mode: string; ownerToken?: string };
    };
    expect(session.enabled).toBe(false);
    expect(session.owner).toMatchObject({ mode: "local", ownerToken: expect.any(String) });
    const owner = { "x-hive-owner": session.owner!.ownerToken! };
    const call = (method: "GET" | "PUT" | "POST", url: string, payload?: object) =>
      app.inject({ method, url, headers: owner, ...(payload ? { payload } : {}) });

    expect((await call("GET", "/api/local/rooms/general/storage")).statusCode).toBe(200);
    const forever = await call("PUT", "/api/local/rooms/general/retention", {
      days: null,
      scope: "all",
    });
    expect(forever.statusCode).toBe(200);
    expect(forever.json()).toMatchObject({ retention: { days: null }, custom: true });
    expect(
      (await call("POST", "/api/local/rooms/general/prune-preview", { days: 7, scope: "all" }))
        .statusCode,
    ).toBe(200);
    expect((await call("GET", "/api/local/storage")).statusCode).toBe(200);
    expect((await call("POST", "/api/local/storage/compact")).statusCode).toBe(200);
    // 不带房主凭证的不行；本机 Agent 的接口照旧关着
    expect(
      (await app.inject({ method: "GET", url: "/api/local/rooms/general/storage" })).statusCode,
    ).toBe(401);
    expect((await call("GET", "/api/local/agents")).statusCode).toBe(404);
  });

  it("看占用、预览、手动删：只给房主，操作的人要是房间里的人；删完正在看的网页收到哪些没了", async () => {
    const t = await setup();
    const old = Array.from({ length: 8 }, (_, index) => t.say(`旧消息 ${index}`, 20));
    for (let index = 0; index < RETENTION_KEEP_RECENT; index += 1) t.say(`新消息 ${index}`);

    // 不是房主
    expect(
      (await t.app.inject({ method: "GET", url: "/api/local/rooms/general/storage" })).statusCode,
    ).toBe(401);
    expect(
      (
        await t.app.inject({
          method: "POST",
          url: "/api/local/rooms/general/prune",
          payload: { username: "rd", days: 7, scope: "all" },
        })
      ).statusCode,
    ).toBe(401);

    const storage = (await t.call("GET", "/api/local/rooms/general/storage")).json();
    expect(storage).toMatchObject({
      roomId: "general",
      retention: { days: 30, scope: "all" },
      custom: false,
      groupSync: false,
      attachments: 0,
    });
    expect(storage.messages).toBeGreaterThanOrEqual(8 + RETENTION_KEEP_RECENT);
    expect((await t.call("GET", "/api/local/rooms/nope/storage")).statusCode).toBe(404);

    const preview = await t.call("POST", "/api/local/rooms/general/prune-preview", {
      days: 7,
      scope: "all",
    });
    expect(preview.json()).toMatchObject({ messages: 8, attachments: 0, skipped: 0 });
    expect(
      (await t.call("POST", "/api/local/rooms/general/prune-preview", { days: 0, scope: "all" }))
        .statusCode,
    ).toBe(400);

    // 操作的人不在房间里：不删
    const stranger = await t.call("POST", "/api/local/rooms/general/prune", {
      username: "nobody",
      days: 7,
      scope: "all",
    });
    expect(stranger.statusCode).toBe(403);
    expect(stranger.json().code).toBe("NOT_A_MEMBER");

    const pruned = await t.call("POST", "/api/local/rooms/general/prune", {
      username: "rd",
      days: 7,
      scope: "all",
      before: preview.json().before,
    });
    expect(pruned.statusCode).toBe(200);
    expect(pruned.json()).toMatchObject({ messages: 8, freedBytes: expect.any(Number) });
    const event = (await t.peer.next((item) => item.type === "messages.pruned")) as Extract<
      ServerEvent,
      { type: "messages.pruned" }
    >;
    expect(event.seqs).toEqual(old.map((message) => message.seq));
    expect(event.notice).toMatchObject({ kind: "notice", seq: old.at(-1)!.seq });
    expect(event.notice?.content).toMatch(/^rd 删掉了 .+之前的 8 条消息$/);
    expect(t.database.getMessage(old[0]!.id)).toBeUndefined();

    // 跳到删掉的消息时网页要分得出是按保留设置删的：消息接口和新连上的快照都带删到了哪条
    const page = await t.app.inject({
      method: "GET",
      url: `/api/rooms/general/messages?afterSeq=${old[0]!.seq - 1}&limit=5`,
      headers: { authorization: "Bearer join-token" },
    });
    expect(page.json()).toMatchObject({ prunedThrough: event.notice!.seq });
    const late = await Peer.connect(`ws://127.0.0.1:${t.port}/ws`);
    try {
      late.send({
        type: "participant.join",
        username: "rd",
        participantType: "human",
        roomId: "general",
        token: "join-token",
      });
      expect(await late.next((item) => item.type === "room.snapshot")).toMatchObject({
        prunedThrough: event.notice!.seq,
      });
    } finally {
      late.socket.close();
    }
  });

  it("改保留设置：改短了马上按新设置删；reset 回到默认；不认识的天数不收", async () => {
    const t = await setup();
    for (let index = 0; index < 5; index += 1) t.say(`40 天前 ${index}`, 40);
    for (let index = 0; index < RETENTION_KEEP_RECENT; index += 1) t.say(`新消息 ${index}`);

    expect(
      (await t.call("PUT", "/api/local/rooms/general/retention", { days: 45, scope: "all" }))
        .statusCode,
    ).toBe(400);
    const set = await t.call("PUT", "/api/local/rooms/general/retention", {
      days: 30,
      scope: "all",
    });
    expect(set.json()).toMatchObject({ retention: { days: 30, scope: "all" }, custom: true });
    const event = await t.peer.next((item) => item.type === "messages.pruned");
    expect(event).toMatchObject({ type: "messages.pruned", roomId: "general" });
    expect((event as { seqs: number[] }).seqs).toHaveLength(5);
    expect(t.retention.storage("general").lastRun).toMatchObject({ messages: 5 });

    const reset = await t.call("PUT", "/api/local/rooms/general/retention", { reset: true });
    expect(reset.json()).toMatchObject({ retention: { days: 30, scope: "all" }, custom: false });
  });

  it("数据目录用量（内存库只数附件目录）", async () => {
    const t = await setup();
    const usage = (await t.call("GET", "/api/local/storage")).json();
    expect(usage).toMatchObject({
      dir: expect.any(String),
      database: { bytes: expect.any(Number), freeBytes: 0 },
      attachments: { bytes: 0, files: 0 },
      logs: { bytes: 0 },
    });
    expect((await t.app.inject({ method: "GET", url: "/api/local/storage" })).statusCode).toBe(401);
  });
});
