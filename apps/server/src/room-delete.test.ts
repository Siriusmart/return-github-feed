import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { ChatMessage, Invocation, RoomSummary, ServerEvent } from "@superhive/protocol";
import { buildApp } from "./app.js";
import { Peer } from "./test-peer.js";
import { WorktreeManager } from "./worktrees.js";

/**
 * 彻底删除房间（POST /api/local/rooms/:roomId/delete）：只有本机房主能删、只删已归档的、要输入房间名，
 * 删之前停掉调用、断开连接、作废访客链接，一个事务里删干净（逐表核对），附件文件按引用计数删
 */
describe("彻底删除房间", () => {
  let close: (() => Promise<void>) | undefined;
  let dir: string | undefined;
  const peers: Peer[] = [];
  afterEach(async () => {
    for (const peer of peers.splice(0)) peer.socket.close();
    await close?.();
    close = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const invocationOf = (event: ServerEvent): Invocation | undefined =>
    event.type === "invocation.updated" ? event.invocation : undefined;

  async function start() {
    dir = mkdtempSync(path.join(tmpdir(), "hive-room-delete-"));
    const databasePath = path.join(dir, "hive.sqlite");
    const app = await buildApp({
      databasePath,
      token: "test-token",
      staticDir: "/definitely-not-present",
      imKeyPath: path.join(dir, "im-secret.key"),
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        probe: async () => ({ installed: false, version: null }),
      },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    close = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const localSecret = (app as unknown as { localSecret: string }).localSecret;
    const { ownerToken } = (
      await app.inject({ url: "/api/local/session", headers: { "x-hive-owner": localSecret } })
    ).json() as {
      ownerToken: string;
    };
    const owner = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
    const api = async (
      method: string,
      url: string,
      body?: unknown,
      headers: Record<string, string> = owner,
    ) => {
      const response = await fetch(`${base}${url}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const local = { "x-hive-owner": ownerToken, "Content-Type": "application/json" };
    const createRoom = (id: string, extra: object = {}) =>
      api("POST", "/api/rooms", { id, name: id === "scratch" ? "试验 房间" : id, ...extra });
    const archive = (id: string, archived = true) => api("PATCH", `/api/rooms/${id}`, { archived });
    const preview = (id: string, headers: Record<string, string> = local) =>
      api("GET", `/api/local/rooms/${id}/delete-preview`, undefined, headers);
    const remove = (id: string, body: object, headers: Record<string, string> = local) =>
      api("POST", `/api/local/rooms/${id}/delete`, body, headers);
    const join = async (
      username: string,
      type: "human" | "agent",
      roomId: string,
      token = "test-token",
    ) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      peer.send({ type: "participant.join", username, participantType: type, roomId, token });
      await peer.next((event) => event.type === "room.snapshot");
      return peer;
    };
    const guestToken = async (roomId: string, username: string) => {
      const invite = await api("POST", `/api/rooms/${roomId}/invites`, {
        expiresInMinutes: 60,
        allowAgents: true,
      });
      const redeemed = await api(
        "POST",
        "/api/invites/redeem",
        { token: invite.body.token, username },
        { "Content-Type": "application/json" },
      );
      return redeemed.body.token as string;
    };
    const say = async (peer: Peer, content: string) => {
      peer.send({ type: "message.send", clientMessageId: randomUUID(), content });
      const created = await peer.next(
        (event) => event.type === "message.created" && event.message.content === content,
      );
      return (created as { message: ChatMessage }).message;
    };
    const rooms = async () =>
      ((await api("GET", "/api/rooms?includeArchived=true")).body.rooms as RoomSummary[]).map(
        (room) => room.id,
      );
    /** 另开一条连接直接看库（WAL 下和 Server 同时读写） */
    const peek = () => new Database(databasePath);
    return {
      app,
      api,
      base,
      dir: dir!,
      databasePath,
      createRoom,
      archive,
      preview,
      remove,
      join,
      guestToken,
      say,
      rooms,
      peek,
      local,
    };
  }

  it("只有本机房主能删；默认房间、名字不对、没有这个房间都不删", async () => {
    const { createRoom, remove, preview, join, say, guestToken, api } = await start();
    expect((await createRoom("scratch")).status).toBe(201);
    const alice = await join("Alice", "human", "scratch");
    await say(alice, "留着的消息");
    const confirm = { username: "rd", confirmName: "试验 房间" };

    // 默认房间：不能归档，也不能删
    const general = await remove("general", { username: "rd", confirmName: "general" });
    expect(general.status).toBe(409);
    expect(general.body.code).toBe("ROOM_PROTECTED");
    expect((await preview("general")).body.code).toBe("ROOM_PROTECTED");

    // 只有房主网页的令牌、访客令牌：都不是本机房主
    const ownerWeb = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
    expect((await remove("scratch", confirm, ownerWeb)).status).toBe(401);
    const guest = await guestToken("general", "Guest");
    expect((await remove("scratch", confirm, { Authorization: `Bearer ${guest}` })).status).toBe(
      401,
    );
    // 名字对不上、缺字段、没有这个房间
    const wrong = await remove("scratch", { username: "rd", confirmName: "scratch" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe("ROOM_DELETE_CONFIRM");
    expect((await remove("scratch", { username: "rd" })).status).toBe(400);
    expect((await remove("nowhere", { username: "rd", confirmName: "nowhere" })).status).toBe(404);

    const messages = await api("GET", "/api/rooms/scratch/messages");
    expect(messages.body.messages).toHaveLength(1);
  });

  it("旧设置弹窗迟到的保存不能修改同 ID 重建的房间", async () => {
    const { createRoom, remove, api, dir } = await start();
    const url = "/api/rooms/dev";
    const first = (await createRoom("dev", { workspace: dir })).body.room as RoomSummary;
    const draft = { name: "旧草稿", workspace: dir, expectedCreatedAt: first.createdAt };
    const changed = { status: 409, body: { code: "ROOM_CHANGED" } };
    expect((await remove("dev", { username: "rd", confirmName: "dev" })).status).toBe(200);
    const deleted = await api("PATCH", url, draft);
    expect((await api("PATCH", url, { name: "旧客户端" })).status).toBe(404);

    const next = (await createRoom("dev", { name: "新房间" })).body.room as RoomSummary;
    expect(next.createdAt).not.toBe(first.createdAt);
    expect(await api("PATCH", url, draft)).toMatchObject(changed);
    expect(deleted).toMatchObject(changed);
    expect(await api("PATCH", url, { ...draft, leadAgent: "absent" })).toMatchObject(changed);
    const rooms = (await api("GET", "/api/rooms")).body.rooms as RoomSummary[];
    const current = rooms.find((room) => room.id === "dev");
    expect(current?.name).toBe("新房间");
    expect(current?.workspace).toBeUndefined();

    expect(
      await api("PATCH", url, { name: "已保存", expectedCreatedAt: next.createdAt }),
    ).toMatchObject({ status: 200, body: { room: { name: "已保存" } } });
    expect((await api("PATCH", url, { name: "旧客户端" })).status).toBe(200);
  });

  /** 让下一次仓库识别停住，好在这期间删掉、重建房间 */
  function holdHandoff() {
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = WorktreeManager.prototype.roomHandoff;
    const spy = vi
      .spyOn(WorktreeManager.prototype, "roomHandoff")
      .mockImplementationOnce(async function (this: WorktreeManager, ...args) {
        entered();
        await gate;
        return original.apply(this, args);
      });
    onTestFinished(() => spy.mockRestore());
    return { waiting, release };
  }

  it("旧弹窗的清空、删除不能作用到同 ID 重建的房间", async () => {
    const { createRoom, remove, api, join, local } = await start();
    const clear = (body: object) => api("POST", "/api/local/rooms/dev/clear", body, local);
    const changed = { status: 409, body: { code: "ROOM_CHANGED" } };
    const first = (await createRoom("dev")).body.room as RoomSummary;
    const stale = { username: "rd", expectedCreatedAt: first.createdAt };
    expect((await remove("dev", { ...stale, confirmName: "dev" })).status).toBe(200);
    // 还没重建：原房间已经没了，同样按「原房间变了」处理
    expect(await clear(stale)).toMatchObject(changed);
    expect(await remove("dev", { ...stale, confirmName: "dev" })).toMatchObject(changed);

    const next = (await createRoom("dev")).body.room as RoomSummary;
    const peer = await join("rd", "human", "dev");
    peer.send({ type: "message.send", clientMessageId: "keep", content: "新房间的消息" });
    await peer.next((event) => event.type === "message.created");
    expect(await clear(stale)).toMatchObject(changed);
    expect(await clear({ ...stale, whiteboard: "keep" })).toMatchObject(changed);
    expect(await remove("dev", { ...stale, confirmName: "dev" })).toMatchObject(changed);
    for (const expectedCreatedAt of [null, 0, "", "not-a-date"]) {
      expect((await clear({ username: "rd", expectedCreatedAt })).status).toBe(400);
      const body = { username: "rd", confirmName: "dev", expectedCreatedAt };
      expect((await remove("dev", body)).status).toBe(400);
    }
    const messages = async () =>
      (await api("GET", "/api/rooms/dev/messages")).body.messages as { content: string }[];
    expect((await messages()).map((message) => message.content)).toEqual(["新房间的消息"]);

    // 当前房间的弹窗照常能清空、删除，不带创建时间的旧客户端也照旧
    const fresh = { username: "rd", expectedCreatedAt: next.createdAt };
    expect((await clear(fresh)).status).toBe(200);
    expect((await clear({ username: "rd" })).status).toBe(200);
    expect((await messages()).some((message) => message.content === "新房间的消息")).toBe(false);
    expect((await remove("dev", { ...fresh, confirmName: "dev" })).status).toBe(200);
  });

  it("旧弹窗的删除统计、消息保留、附件清理不看也不改同 ID 重建的房间", async () => {
    const { createRoom, remove, api, local, preview } = await start();
    const first = (await createRoom("dev")).body.room as RoomSummary;
    const url = (path: string) => `/api/local/rooms/dev/${path}`;
    const prune = { days: 7, before: new Date(0).toISOString(), revision: "a".repeat(64) };
    const read = (path: string) => (expected: object) =>
      api("GET", `${url(path)}?${new URLSearchParams({ ...expected })}`, undefined, local);
    const write = (method: string, path: string, body: object) => (expected: object) =>
      api(method, url(path), { ...body, ...expected }, local);
    const actions = {
      统计: read("delete-preview"),
      占用: read("storage"),
      保留: write("PUT", "retention", { days: 7, scope: "all" }),
      恢复默认保留: write("PUT", "retention", { reset: true }),
      删消息预览: write("POST", "prune-preview", { days: 7, scope: "all" }),
      删消息: write("POST", "prune", { username: "rd", days: 7, scope: "all" }),
      附件上限: write("PUT", "attachment-quota", { quotaBytes: 1024 * 1024 }),
      附件滚动: write("PUT", "attachment-rolling", { enabled: true }),
      附件提醒暂缓: write("POST", "attachment-notice/dismiss", { id: randomUUID() }),
      附件预览: write("POST", "attachments-preview", { days: 7 }),
      清附件: write("POST", "attachments-prune", prune),
    };
    const statuses = async (expected: object) => {
      const results: Record<string, unknown> = {};
      for (const [name, act] of Object.entries(actions)) {
        const { status, body } = await act(expected);
        results[name] = body.code === "ROOM_CHANGED" ? body.code : status;
      }
      return results;
    };
    const every = (value: unknown) =>
      Object.fromEntries(Object.keys(actions).map((name) => [name, value]));
    const stale = { expectedCreatedAt: first.createdAt };
    const body = { username: "rd", confirmName: "dev" };
    expect((await remove("dev", body)).status).toBe(200);
    // 还没重建：原房间已经没了，同样按「原房间变了」处理
    expect(await statuses(stale)).toEqual(every("ROOM_CHANGED"));

    const next = (await createRoom("dev")).body.room as RoomSummary;
    const before = (await actions.占用({})).body;
    expect(await statuses(stale)).toEqual(every("ROOM_CHANGED"));
    expect(await statuses({ expectedCreatedAt: "not-a-date" })).toEqual(every(400));
    expect((await actions.占用({})).body).toEqual(before);

    // 当前房间的弹窗、不带创建时间的旧客户端照旧。没有可清的附件或提醒（409）、没有这个成员（403）是各自原有的检查
    const usual = { ...every(200), 删消息: 403, 清附件: 409, 附件提醒暂缓: 409 };
    expect(await statuses({ expectedCreatedAt: next.createdAt })).toEqual(usual);
    expect(await statuses({})).toEqual(usual);
    const changed = (await actions.保留({ expectedCreatedAt: next.createdAt })).body;
    expect(changed.retention).toEqual({ days: 7, scope: "all" });
    expect((await preview("dev")).body).not.toHaveProperty("expectedCreatedAt");
  });

  it.each([true, false])(
    "统计时等仓库识别，期间房间被删掉重建，不拿新房间的数当原来的（带创建时间 %s）",
    async (withCreatedAt) => {
      const { createRoom, remove, api, local } = await start();
      const first = (await createRoom("dev")).body.room as RoomSummary;
      const gate = holdHandoff();
      const query = withCreatedAt ? `?expectedCreatedAt=${first.createdAt}` : "";
      const slow = api("GET", `/api/local/rooms/dev/delete-preview${query}`, undefined, local);
      await gate.waiting;
      expect((await remove("dev", { username: "rd", confirmName: "dev" })).status).toBe(200);
      await createRoom("dev");
      gate.release();
      expect(await slow).toMatchObject({ status: 409, body: { code: "ROOM_CHANGED" } });
    },
  );

  it.each([true, false])(
    "删除时等仓库识别，期间房间被删掉重建，不能接着删新房间（带创建时间 %s）",
    async (withCreatedAt) => {
      const { createRoom, remove, api } = await start();
      const first = (await createRoom("dev")).body.room as RoomSummary;
      const { waiting, release } = holdHandoff();
      const body = { username: "rd", confirmName: "dev" };
      const slow = remove("dev", {
        ...body,
        ...(withCreatedAt ? { expectedCreatedAt: first.createdAt } : {}),
      });
      await waiting;
      expect((await remove("dev", body)).status).toBe(200);
      const next = (await createRoom("dev")).body.room as RoomSummary;
      release();
      expect(await slow).toMatchObject({ status: 409, body: { code: "ROOM_CHANGED" } });
      const rooms = (await api("GET", "/api/rooms")).body.rooms as RoomSummary[];
      expect(rooms.find((room) => room.id === "dev")?.createdAt).toBe(next.createdAt);
    },
  );

  it("房间创建时间格式不合法或没有实际修改时拒绝保存", async () => {
    const { api, createRoom } = await start();
    const { createdAt } = (await createRoom("dev")).body.room as RoomSummary;
    for (const expectedCreatedAt of [null, 0, "", "not-a-date"]) {
      expect(
        (await api("PATCH", "/api/rooms/dev", { name: "无效", expectedCreatedAt })).status,
      ).toBe(400);
    }
    expect((await api("PATCH", "/api/rooms/dev", { expectedCreatedAt: createdAt })).status).toBe(
      400,
    );
  });

  it("没归档的房间直接删：不用先归档，房间里在线的 Agent、成员收到房间已删除后断开", async () => {
    const t = await start();
    await t.createRoom("scratch");
    const observer = await t.join("rd", "human", "general");
    const alice = await t.join("Alice", "human", "scratch");
    const worker = await t.join("worker", "agent", "scratch");
    await t.say(alice, "没归档也能删");

    const preview = await t.preview("scratch");
    expect(preview.status).toBe(200);
    expect(preview.body.counts).toMatchObject({ messages: 1, members: 2 });
    const response = await t.remove("scratch", { username: "rd", confirmName: "试验 房间" });
    expect(response.status).toBe(200);
    expect(response.body.deleted).toMatchObject({ messages: 1, members: 2 });

    expect(await worker.next((event) => event.type === "room.deleted")).toMatchObject({
      roomId: "scratch",
      fallbackRoomId: "general",
    });
    await worker.waitClosed();
    await alice.waitClosed();
    expect(await observer.next((event) => event.type === "room.deleted")).toMatchObject({
      roomId: "scratch",
    });
    expect(await t.rooms()).toEqual(["general"]);
  });

  it("删掉访客第一次加入的房间：他在别的房间的已读位置和看过的提醒都留着，只在这个房间的人一起清掉", async () => {
    const t = await start();
    await t.createRoom("home");
    await t.createRoom("other");
    const alice = await t.guestToken("home", "alice");
    const bob = await t.guestToken("home", "bob");
    const otherInvite = await t.api("POST", "/api/rooms/other/invites", {
      expiresInMinutes: 60,
      allowAgents: false,
    });
    const added = await t.api(
      "POST",
      "/api/invites/redeem",
      { token: otherInvite.body.token, username: "alice", currentToken: alice },
      { "Content-Type": "application/json" },
    );
    expect(added.body.token).toBe(alice);
    const owner = await t.join("rd", "human", "other");
    const { seq } = await t.say(owner, "看到这里");
    const guest = (token: string) => ({
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    });
    const seenAt = new Date().toISOString();
    await t.api(
      "PUT",
      "/api/read-state",
      { rooms: { other: seq }, schedulesSeenAt: seenAt, seenInvocations: ["call-1"] },
      guest(alice),
    );
    await t.api("PUT", "/api/read-state", { schedulesSeenAt: seenAt }, guest(bob));

    expect((await t.remove("home", { username: "rd", confirmName: "home" })).status).toBe(200);

    expect((await t.api("GET", "/api/access", undefined, guest(alice))).body).toMatchObject({
      role: "guest",
      roomId: "other",
    });
    expect((await t.api("GET", "/api/read-state", undefined, guest(alice))).body).toEqual({
      rooms: { other: seq },
      schedulesSeenAt: seenAt,
      seenInvocations: ["call-1"],
    });
    // 改记到剩下的房间名下；只在被删房间里的 bob 什么都不留
    const db = t.peek();
    const readers = db.prepare("SELECT DISTINCT reader FROM read_positions").all() as Array<{
      reader: string;
    }>;
    const settings = db
      .prepare("SELECT key FROM meta WHERE key LIKE 'setting:%guest:%' ORDER BY key")
      .all() as Array<{ key: string }>;
    db.close();
    expect(readers.map((row) => row.reader)).toEqual(["guest:other:alice"]);
    expect(settings.map((row) => row.key)).toEqual([
      "setting:schedules-seen-at:guest:other:alice",
      "setting:seen-invocations:guest:other:alice",
    ]);
  });

  it("最后一个没归档的房间不能删", async () => {
    const { createRoom, remove, peek } = await start();
    await createRoom("scratch");
    // 默认房间不能归档；直接在库里把它标成归档，模拟只剩这一个没归档的房间的情况
    const db = peek();
    db.prepare("UPDATE rooms SET archived_at = ? WHERE id = 'general'").run(
      new Date().toISOString(),
    );
    db.close();
    const last = await remove("scratch", { username: "rd", confirmName: "试验 房间" });
    expect(last.status).toBe(409);
    expect(last.body.code).toBe("ROOM_LAST");
  });

  it("一个事务里删干净：带 room_id 的表逐张核对，别的房间不受影响，附件按引用计数删", async () => {
    const t = await start();
    await t.createRoom("scratch", { workspace: t.dir });
    await t.createRoom("keep");
    const observer = await t.join("rd", "human", "keep");
    const alice = await t.join("Alice", "human", "scratch");
    const worker = await t.join("worker", "agent", "scratch");
    const kept = await t.say(observer, "别的房间的消息");
    const secret = await t.say(alice, "scratchsecret 这段话删了以后搜不到");
    const mention = await t.say(alice, "@worker 帮我看看");
    await worker.next((event) => event.type === "agent.mentioned");
    worker.send({ type: "invocation.report", messageId: mention.id, status: "running" });
    const running = invocationOf(
      await alice.next((event) => invocationOf(event)?.status === "running"),
    )!;
    const guest = await t.guestToken("scratch", "Guest");
    const guestPeer = await t.join("Guest", "human", "scratch", guest);
    expect(
      (await t.api("PUT", "/api/room-pins", { roomIds: ["keep", "scratch", "general"] })).status,
    ).toBe(200);

    // 附件：shared 两个房间都引用同一个文件，only 只有这个房间用
    const sha = (char: string) => char.repeat(64);
    const blob = (char: string) => `${char}${char}/${sha(char)}.txt`;
    const attachmentDir = path.join(t.dir, "attachments");
    for (const char of ["a", "b"]) {
      mkdirSync(path.join(attachmentDir, `${char}${char}`), { recursive: true });
      writeFileSync(path.join(attachmentDir, blob(char)), char);
    }
    const now = new Date().toISOString();
    const db = t.peek();
    const insert = (sql: string, ...params: unknown[]) => db.prepare(sql).run(...params);
    const attachment = (roomId: string, char: string, messageId: string | null) =>
      insert(
        `INSERT INTO attachments(id, room_id, uploader, name, mime, kind, size, sha256, blob, created_at, expires_at, message_id)
         VALUES(?, ?, 'admin', 'a.txt', 'text/plain', 'text', 1, ?, ?, ?, ?, ?)`,
        randomUUID(),
        roomId,
        sha(char),
        blob(char),
        now,
        now,
        messageId,
      );
    attachment("scratch", "a", secret.id);
    attachment("scratch", "b", null);
    attachment("keep", "a", kept.id);
    const ids = {
      member: (
        db.prepare("SELECT id FROM participants WHERE room_id = 'scratch' LIMIT 1").get() as {
          id: string;
        }
      ).id,
      keptMember: (
        db.prepare("SELECT id FROM participants WHERE room_id = 'keep' LIMIT 1").get() as {
          id: string;
        }
      ).id,
    };
    for (const [participantId, roomId] of [
      [ids.member, "scratch"],
      [ids.keptMember, "keep"],
    ] as const) {
      insert(
        `INSERT INTO participant_quotas(participant_id, room_id, provider, quota, updated_at)
         VALUES(?, ?, 'codex', '[]', ?)`,
        participantId,
        roomId,
        now,
      );
    }
    insert(
      `INSERT INTO whiteboard_entries(id, room_id, key, slot, summary, author_id, author_name, created_at, updated_at, archived_at)
       VALUES(?, 'scratch', 'old', 'ready', 'old', ?, 'worker', ?, ?, ?)`,
      randomUUID(),
      ids.member,
      now,
      now,
      now,
    );
    insert("INSERT INTO room_todos(id, room_id, data) VALUES(?, 'scratch', '{}')", randomUUID());
    // 替房主从别的房间转来的派活记录
    insert(
      `INSERT INTO room_relays(message_id, room_id, owner_id, owner_name, source_room_id, source_message_id,
         source_invocation_id, source_owner_id, created_at)
       VALUES(?, 'scratch', ?, 'Alice', 'keep', ?, ?, ?, ?)`,
      mention.id,
      ids.member,
      kept.id,
      randomUUID(),
      randomUUID(),
      now,
    );
    insert(
      `INSERT INTO schedules(id, room_id, agent_id, agent_name, requester_id, requester_name, origin_message_id, origin_seq,
         client_id, task, run_at, time_zone, status, created_at, updated_at)
       VALUES(?, 'scratch', ?, 'worker', ?, 'Alice', ?, ?, ?, 'later', ?, 'Asia/Shanghai', 'scheduled', ?, ?)`,
      randomUUID(),
      ids.member,
      ids.member,
      mention.id,
      mention.seq,
      randomUUID(),
      new Date(Date.now() + 3_600_000).toISOString(),
      now,
      now,
    );
    insert(
      "INSERT INTO github_connections(id, repository_id, repository) VALUES('gh', 1, 'org/repo')",
    );
    insert(`INSERT INTO github_grants(id,connection_id,room_id,room_created_at)
      SELECT id, 'gh', id, created_at FROM rooms WHERE id IN ('scratch','keep')`);
    // 仍在等待的 Actions 跟踪必须跟随原消息删除，避免之后继续查询或发回执。
    insert(
      `INSERT INTO actions_watches(id, room_id, scope, requester_id, agent_id, origin_id, run_key, data, next_at, grant_id)
       VALUES(?, 'scratch', 'main', ?, ?, ?, '1/2/1', '{}', ?, 'scratch')`,
      randomUUID(),
      mention.senderId,
      running.agentId,
      mention.id,
      Date.now() + 3_600_000,
    );
    insert(
      `INSERT INTO agent_usage(turn_key, invocation_id, room_id, message_id, agent_id, agent_name, usage, created_at)
       VALUES(?, ?, 'scratch', ?, ?, 'worker', '{}', ?)`,
      randomUUID(),
      running.id,
      mention.id,
      running.agentId,
      now,
    );
    insert(
      "INSERT INTO read_positions(reader, room_id, seq, updated_at) VALUES('owner', 'scratch', 1, ?)",
      now,
    );
    // 话题收件箱按外键级联，已读位置用「房间/话题」复合键，单查 room_id 覆盖不到。
    const removedSession = randomUUID();
    const keptSession = randomUUID();
    for (const [roomId, sessionId] of [
      ["scratch", removedSession],
      ["keep", keptSession],
    ] as const) {
      insert(
        "INSERT INTO room_sessions(id, room_id, title) VALUES(?, ?, '同名话题')",
        sessionId,
        roomId,
      );
      insert(
        "INSERT INTO session_inbox(agent_id, session_id, seq) SELECT id, ?, 1 FROM participants WHERE room_id = ? LIMIT 1",
        sessionId,
        roomId,
      );
      insert(
        "INSERT INTO read_positions(reader, room_id, seq, updated_at) VALUES('owner', ?, 1, ?)",
        roomId + "/" + sessionId,
        now,
      );
    }
    expect(
      db
        .prepare("SELECT count(*) AS n FROM session_inbox WHERE session_id IN (?, ?)")
        .get(removedSession, keptSession),
    ).toEqual({ n: 2 });
    insert(
      "INSERT INTO meta(key, value) VALUES('setting:schedules-seen-at:guest:scratch:guest', ?)",
      now,
    );
    insert(
      "INSERT INTO meta(key, value) VALUES('setting:seen-invocations:guest:scratch:guest', ?)",
      "{}",
    );
    // IM：推送队列、推送记录、消息对应、随卡片发的文件、IM 访客、绑定的群
    insert(
      `INSERT INTO im_links(message_id, connection_id, chat_id, external_id, direction, created_at)
       VALUES(?, 'conn', 'chat', 'ext-1', 'out', ?)`,
      secret.id,
      now,
    );
    insert(
      `INSERT INTO im_outbox(id, connection_id, message_id, chat_id, text, status, next_at, created_at)
       VALUES(?, 'conn', ?, 'chat', 'x', 'sent', ?, ?)`,
      randomUUID(),
      secret.id,
      now,
      now,
    );
    insert(
      `INSERT INTO im_deliveries(id, connection_id, event_key, message_id, chat_id, text, status, next_at, created_at, updated_at, room_id)
       VALUES(?, 'conn', 'card:1', NULL, 'chat', 'x', 'pending', ?, ?, ?, 'scratch')`,
      randomUUID(),
      now,
      now,
      now,
    );
    insert(
      `INSERT INTO im_deliveries(id, connection_id, event_key, message_id, chat_id, text, status, next_at, created_at, updated_at)
       VALUES(?, 'conn', 'msg:1', ?, 'chat', 'x', 'sent', ?, ?, ?)`,
      randomUUID(),
      secret.id,
      now,
      now,
      now,
    );
    insert(
      "INSERT INTO im_external_rooms(connection_id, external_id, room_id, created_at) VALUES('conn', 'ext-2', 'scratch', ?)",
      now,
    );
    insert(
      "INSERT INTO im_guests(connection_id, room_id, open_id, username, name, created_at) VALUES('conn', 'scratch', 'ou_1', 'g', 'G', ?)",
      now,
    );
    insert(
      `INSERT INTO im_groups(connection_id, chat_id, name, room_id, status, created_at, updated_at)
       VALUES('conn', 'oc_1', 'Team', 'scratch', 'bound', ?, ?)`,
      now,
      now,
    );
    // 故障派修、规则提议（已批准的是全局规则，留着）
    insert(
      `INSERT INTO incident_dispatches(id, incident_id, attempt, room_id, agent_name, at, outcome)
       VALUES(?, ?, 1, 'scratch', 'worker', ?, 'failed')`,
      randomUUID(),
      randomUUID(),
      now,
    );
    for (const status of ["pending", "approved"])
      insert(
        `INSERT INTO rule_proposals(id, room_id, agent_name, text, reason, status, created_at)
         VALUES(?, 'scratch', 'worker', ?, 'r', ?, ?)`,
        randomUUID(),
        `rule ${status}`,
        status,
        now,
      );
    // 接入的远端 Agent 待在这个房间：配对留着，只是不再待在房间里（等房主另选房间）
    insert(
      `INSERT INTO agent_tunnels(id, host, port, key_sealed, name, room_id, session_id, token_sealed, created_at, updated_at)
       VALUES('tunnel', '203.0.113.9', 7443, 'sealed', 'remote', 'scratch', ?, 'sealed', ?, ?)`,
      randomUUID(),
      now,
      now,
    );
    // 任务目录：聚焦、清理偏好、清理批次和清理记录、调用绑定
    const worktreeId = randomUUID();
    insert(
      "INSERT INTO managed_worktree_focus(room_id, agent_name, worktree_id) VALUES('scratch', 'worker', ?)",
      worktreeId,
    );
    insert(
      "INSERT INTO managed_worktree_session_focus(room_id, agent_name, session_scope, worktree_id) VALUES('scratch', 'worker', 'sess-1', ?)",
      worktreeId,
    );
    insert("UPDATE managed_worktree_preferences SET auto_cleanup = 0 WHERE room_id = 'scratch'");
    insert(
      "INSERT INTO managed_worktree_cleanup(id, record) VALUES(?, ?)",
      randomUUID(),
      JSON.stringify({ roomId: "scratch", items: [] }),
    );
    insert(
      "INSERT INTO managed_worktree_removals(id, repo, record) VALUES(?, '/repo', ?)",
      randomUUID(),
      JSON.stringify({ roomId: "scratch" }),
    );
    insert(
      "INSERT INTO managed_worktree_bindings(invocation_id, worktree_id) VALUES(?, ?)",
      running.id,
      worktreeId,
    );
    // 邮箱连接器：只在这里可用的断开；提醒发在这里的改成不提醒、挂到别的可用房间；只是可用房间之一的去掉这个房间
    const mailbox = (address: string, roomId: string, rooms: unknown, notify = "all") =>
      insert(
        `INSERT INTO mail_mailboxes(id, room_id, rooms, channel, address, owner_name, notify, status, secret, created_at)
         VALUES(?, ?, ?, 'qqmail', ?, 'rd', ?, 'connected', 'sealed', ?)`,
        randomUUID(),
        roomId,
        JSON.stringify(rooms),
        address,
        notify,
        now,
      );
    mailbox("only@qq.com", "scratch", []);
    mailbox("notice@qq.com", "scratch", ["keep"]);
    mailbox("everywhere@qq.com", "scratch", "all");
    mailbox("also@qq.com", "keep", ["scratch"]);
    mailbox("elsewhere@qq.com", "keep", []);
    // 本来就不提醒的：预览里只算「不再在这里可用」，不写「会改成不提醒」
    mailbox("quiet@qq.com", "scratch", ["keep"], "off");
    db.close();

    await t.archive("scratch");
    const preview = await t.preview("scratch");
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      counts: {
        messages: 2,
        attachments: 2,
        invocations: 1,
        whiteboard: 1,
        todos: 1,
        schedules: 1,
        members: 3,
        invites: 2,
        imGroups: 1,
      },
      active: 1,
      worktrees: { moved: 0, released: 0 },
      imConnections: { count: 0 },
      mailboxes: {
        unlinked: 2,
        notifyOff: ["notice@qq.com", "everywhere@qq.com"],
        disconnected: ["only@qq.com"],
      },
    });

    const response = await t.remove("scratch", { username: "rd", confirmName: " 试验 房间 " });
    expect(response.status).toBe(200);
    expect(response.body.deleted).toMatchObject({
      messages: 2,
      attachments: 2,
      invocations: 1,
      whiteboard: 1,
      todos: 1,
      schedules: 1,
      members: 3,
      invites: 2,
      imGroups: 1,
      files: 1,
    });

    // 在跑的调用先请 Agent 停下，然后这个房间的连接都收到房间已删除、被断开
    const stop = await worker.next((event) => event.type === "agent.cancel");
    expect(stop.type === "agent.cancel" && stop.messageId).toBe(mention.id);
    expect(await worker.next((event) => event.type === "room.deleted")).toMatchObject({
      roomId: "scratch",
      fallbackRoomId: "general",
    });
    await worker.waitClosed();
    await alice.waitClosed();
    // 访客：链接作废，按「被移除」断开
    expect(await guestPeer.next((event) => event.type === "error")).toMatchObject({
      code: "SESSION_REVOKED",
    });
    // 别的房间的人：从列表里拿掉
    expect(await observer.next((event) => event.type === "room.deleted")).toMatchObject({
      roomId: "scratch",
    });

    const after = t.peek();
    const tables = (
      after.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    )
      .map((row) => row.name)
      .filter((name) =>
        (
          after.prepare("SELECT name FROM pragma_table_info(?)").all(name) as Array<{
            name: string;
          }>
        ).some((column) => column.name === "room_id"),
      );
    // 带 room_id 的表一张都不能漏
    expect(tables.sort()).toEqual(
      [
        "access_sessions",
        "actions_watches",
        "agent_tunnels",
        "agent_usage",
        "attachments",
        "github_grants",
        "im_connections",
        "im_deliveries",
        "im_external_rooms",
        "im_groups",
        "im_guests",
        "incident_dispatches",
        "invites",
        "invocations",
        "mail_mailboxes",
        "managed_worktree_focus",
        "managed_worktree_preferences",
        "managed_worktree_session_focus",
        "messages",
        "participant_quotas",
        "participants",
        "read_positions",
        "room_deletions",
        "room_relays",
        "room_sessions",
        "room_todos",
        "rule_proposals",
        "schedules",
        "whiteboard_entries",
      ].sort(),
    );
    const left = Object.fromEntries(
      tables.map((name) => [
        name,
        (
          after
            .prepare(`SELECT COUNT(*) AS count FROM "${name}" WHERE room_id = 'scratch'`)
            .get() as {
            count: number;
          }
        ).count,
      ]),
    );
    expect(after.prepare("SELECT room_id FROM github_grants").all()).toEqual([{ room_id: "keep" }]);
    expect(after.prepare("SELECT room_id FROM participant_quotas").all()).toEqual([
      { room_id: "keep" },
    ]);
    expect(left).toEqual({
      ...Object.fromEntries(tables.map((name) => [name, 0])),
      // 删除日志只剩这一条；已批准的规则对所有 Agent 生效，不属于这个房间
      room_deletions: 1,
      rule_proposals: 1,
    });
    expect(
      after
        .prepare("SELECT session_id FROM session_inbox WHERE session_id IN (?, ?)")
        .all(removedSession, keptSession),
    ).toEqual([{ session_id: keptSession }]);
    expect(
      after
        .prepare("SELECT room_id FROM read_positions WHERE room_id IN (?, ?)")
        .all("scratch/" + removedSession, "keep/" + keptSession),
    ).toEqual([{ room_id: "keep/" + keptSession }]);
    expect(after.prepare("SELECT status FROM rule_proposals").all()).toEqual([
      { status: "approved" },
    ]);
    expect(
      after.prepare("SELECT id, room_id, session_id, token_sealed FROM agent_tunnels").all(),
    ).toEqual([{ id: "tunnel", room_id: null, session_id: null, token_sealed: null }]);
    expect(after.prepare("SELECT room_id, status FROM im_groups").get()).toEqual({
      room_id: null,
      status: "unbound",
    });
    const count = (sql: string) => (after.prepare(sql).get() as { count: number }).count;
    expect(count("SELECT COUNT(*) AS count FROM rooms WHERE id = 'scratch'")).toBe(0);
    expect(count("SELECT COUNT(*) AS count FROM im_links")).toBe(0);
    expect(count("SELECT COUNT(*) AS count FROM im_outbox")).toBe(0);
    expect(count("SELECT COUNT(*) AS count FROM managed_worktree_bindings")).toBe(0);
    expect(count("SELECT COUNT(*) AS count FROM managed_worktree_cleanup")).toBe(0);
    expect(count("SELECT COUNT(*) AS count FROM managed_worktree_removals")).toBe(0);
    expect(
      count(
        "SELECT COUNT(*) AS count FROM meta WHERE key LIKE 'setting:schedules-seen-at:guest:scratch:%'",
      ),
    ).toBe(0);
    expect(
      count(
        "SELECT COUNT(*) AS count FROM meta WHERE key LIKE 'setting:seen-invocations:guest:scratch:%'",
      ),
    ).toBe(0);
    // 全文索引跟着删
    expect(
      count("SELECT COUNT(*) AS count FROM messages_fts WHERE messages_fts MATCH 'scratchsecret'"),
    ).toBe(0);
    expect(
      after
        .prepare("SELECT address, room_id, rooms, notify FROM mail_mailboxes ORDER BY address")
        .all(),
    ).toEqual([
      { address: "also@qq.com", room_id: "keep", rooms: JSON.stringify(["keep"]), notify: "all" },
      { address: "elsewhere@qq.com", room_id: "keep", rooms: "[]", notify: "all" },
      // 开给所有房间的：提醒房间换成删除后的去处（默认房间），不提醒
      { address: "everywhere@qq.com", room_id: "general", rooms: '"all"', notify: "off" },
      { address: "notice@qq.com", room_id: "keep", rooms: JSON.stringify(["keep"]), notify: "off" },
      { address: "quiet@qq.com", room_id: "keep", rooms: JSON.stringify(["keep"]), notify: "off" },
    ]);
    // 别的房间原样
    expect(count("SELECT COUNT(*) AS count FROM messages WHERE room_id = 'keep'")).toBe(1);
    expect(count("SELECT COUNT(*) AS count FROM attachments WHERE room_id = 'keep'")).toBe(1);
    const deletion = after.prepare("SELECT * FROM room_deletions").get() as Record<string, string>;
    expect(deletion).toMatchObject({
      room_id: "scratch",
      room_name: "试验 房间",
      deleted_by: "rd",
    });
    expect(deletion.via).toBe("local");
    expect(JSON.parse(deletion.counts!)).toMatchObject({ messages: 2, members: 3 });
    expect(
      JSON.parse(
        (
          after.prepare("SELECT value FROM meta WHERE key = 'setting:room-pins'").get() as {
            value: string;
          }
        ).value,
      ),
    ).toEqual(["keep", "general"]);
    after.close();
    // 两个房间共用的文件留着，只有这个房间用的删掉
    expect(existsSync(path.join(attachmentDir, blob("a")))).toBe(true);
    expect(existsSync(path.join(attachmentDir, blob("b")))).toBe(false);
    // 工作区目录不动
    expect(existsSync(t.dir)).toBe(true);

    expect(await t.rooms()).not.toContain("scratch");
    // 旧标签页、只认这个房间的 Agent 再来加入：不会把房间悄悄建回来
    const stale = await Peer.connect(t.base.replace("http", "ws") + "/ws");
    peers.push(stale);
    stale.send({
      type: "participant.join",
      username: "worker",
      participantType: "agent",
      roomId: "scratch",
      token: "test-token",
    });
    expect(await stale.next((event) => event.type === "error")).toMatchObject({
      code: "ROOM_DELETED",
    });
    expect(await t.rooms()).not.toContain("scratch");
    // 房主明确新建可以再用这个 ID，是一个全新的空房间
    expect((await t.createRoom("scratch")).status).toBe(201);
    expect((await t.api("GET", "/api/rooms/scratch/messages")).body.messages).toEqual([]);
  });

  it("排队中、Agent 不在线的任务直接取消；删除后定时任务、调用都不会再出现", async () => {
    const t = await start();
    await t.createRoom("scratch");
    const alice = await t.join("Alice", "human", "scratch");
    const worker = await t.join("worker", "agent", "scratch");
    worker.socket.close();
    await worker.waitClosed();
    await t.say(alice, "@worker 排着的事");
    await alice.next((event) => invocationOf(event)?.status === "queued");
    await t.archive("scratch");
    expect((await t.preview("scratch")).body.active).toBe(1);
    const observer = await t.join("rd", "human", "general");
    expect((await t.remove("scratch", { username: "rd", confirmName: "试验 房间" })).status).toBe(
      200,
    );
    // 取消排队的那一条先推给所有人（「Agent 任务」面板），随后整房间删掉
    const cancelled = invocationOf(
      await observer.next((event) => invocationOf(event)?.status === "cancelled"),
    )!;
    expect(cancelled.roomId).toBe("scratch");
    await observer.next((event) => event.type === "room.deleted");
    const invocations = await t.api("GET", "/api/invocations?scope=all");
    expect(
      ((invocations.body.invocations ?? []) as Invocation[]).some(
        (item) => item.roomId === "scratch",
      ),
    ).toBe(false);
  });
});
