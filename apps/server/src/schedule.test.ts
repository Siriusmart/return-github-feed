import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  LIMITS,
  approvalRequestEventSchema,
  parseMentions,
  questionBodyText,
  renderServerText,
  serverEventSchema,
  type ChatMessage,
  type Schedule,
  type ServerEvent,
} from "@superhive/protocol";
import type { FetchFn } from "./proxy-fetch.js";
import { buildApp, type BuildAppOptions } from "./app.js";
import { HiveDatabase } from "./database.js";
import { Peer } from "./test-peer.js";

/** 测试时钟的起点取真实时间（取整到分钟）：调用的超时判断按真实写入时间算，差太多会被当成卡住 */
const BASE = Math.floor(Date.now() / 60_000) * 60_000;
const utc = (minutes: number) => new Date(BASE + minutes * 60_000).toISOString();
/** 同一时刻写成东八区偏移，例如 2026-11-04T00:07:00+08:00 */
const local8 = (minutes: number) =>
  `${new Date(BASE + minutes * 60_000 + 8 * 3_600_000).toISOString().slice(0, 19)}+08:00`;
const shanghai = (minutes: number) =>
  `${new Date(BASE + minutes * 60_000 + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ")}（Asia/Shanghai）`;

let cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

/** 时钟可拨：定时任务按 now() 判断到点；拨过去后调用 runSchedules() 让扫描立刻跑一次 */
async function startRoom(
  options: {
    databasePath?: string;
    now?: () => number;
    sandbox?: boolean;
    actionsFetch?: FetchFn;
  } = {},
) {
  let time = BASE;
  const app = await buildApp({
    databasePath: options.databasePath ?? ":memory:",
    ...(options.sandbox ? { sandbox: true } : {}),
    ...(options.actionsFetch ? { actionsFetch: options.actionsFetch } : {}),
    token: "test-token",
    staticDir: "/definitely-not-present",
    now: options.now ?? (() => time),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.close();
  };
  cleanup.push(close);
  const port = (app.server.address() as AddressInfo).port;
  const join = async (
    username: string,
    participantType: "human" | "agent",
    token = "test-token",
  ) => {
    const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    cleanup.push(() => peer.socket.close());
    peer.send({
      type: "participant.join",
      username,
      participantType,
      roomId: "general",
      token,
    });
    const snapshot = await peer.next((event) => event.type === "room.snapshot");
    return { peer, snapshot: snapshot as Extract<ServerEvent, { type: "room.snapshot" }> };
  };
  const mcp = async (agentName: string, options: { token?: string; compact?: boolean } = {}) => {
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {
        headers: {
          Authorization: "Bearer " + (options.token ?? "test-token"),
          ...(options.compact ? { "X-Hive-Tools": "compact" } : {}),
          "X-Hive-Room": "general",
          "X-Hive-Agent-Name": agentName,
        },
      },
    });
    const client = new Client({ name: "hive-schedule-test", version: "0.1.0" });
    await client.connect(transport as unknown as Transport);
    cleanup.push(() => client.close());
    return client;
  };
  return {
    app,
    port,
    join,
    mcp,
    close,
    /** 拨快时钟并立刻跑一次定时扫描 */
    advance: (ms: number) => {
      time += ms;
      (app as unknown as { runSchedules: () => void }).runSchedules();
    },
    now: () => time,
  };
}

const scheduleOf = (event: ServerEvent): Schedule =>
  (event as Extract<ServerEvent, { type: "schedule.updated" }>).schedule;
const messageOf = (event: ServerEvent): ChatMessage =>
  (event as Extract<ServerEvent, { type: "message.created" }>).message;

/** Alice @ helper，helper 开工；返回 helper 的 MCP 客户端与创建定时任务的快捷方法 */
async function executingRoom(
  options: Pick<BuildAppOptions, "sandbox" | "actionsFetch" | "now"> = {},
) {
  const started = await startRoom(options);
  const { peer: alice } = await started.join("Alice", "human");
  const { peer: helper } = await started.join("helper", "agent");
  alice.send({ type: "message.send", clientMessageId: "root", content: "@helper 今晚 0 点提醒我" });
  const mentioned = await helper.next((event) => event.type === "agent.mentioned");
  const trigger = (mentioned as Extract<ServerEvent, { type: "agent.mentioned" }>).message;
  helper.send({ type: "invocation.report", messageId: trigger.id, status: "running" });
  await alice.next(
    (event) => event.type === "invocation.updated" && event.invocation.status === "running",
  );
  const client = await started.mcp("helper");
  const create = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: "hive_schedule_create", arguments: args });
    return result as { isError?: boolean; structuredContent?: Record<string, unknown> } & {
      content: Array<{ text: string }>;
    };
  };
  return { ...started, alice, helper, trigger, client, create };
}

const githubHeaders = { authorization: "Bearer test-token" };
const githubPath = "/api/github/connections";
const githubRepo = { id: 12, full_name: "org/repo", private: false };
async function connectRepo(
  app: Awaited<ReturnType<typeof buildApp>>,
  actionsFetch: ReturnType<typeof vi.fn<FetchFn>>,
  roomId = "general",
) {
  const { id, createdAt } = (await app.inject({ url: "/api/rooms", headers: githubHeaders }))
    .json()
    .rooms.find((room: { id: string }) => room.id === roomId);
  actionsFetch.mockResolvedValueOnce(Response.json(githubRepo));
  const res = await app.inject({
    method: "POST",
    url: githubPath,
    headers: githubHeaders,
    payload: { repository: "org/repo", rooms: [{ id, createdAt }] },
  });
  expect(res.statusCode).toBe(201);
  expect(actionsFetch).toHaveBeenCalledWith(
    "https://api.github.com/repos/org/repo",
    expect.objectContaining({ redirect: "error" }),
  );
  actionsFetch.mockClear();
  return res.json();
}

const watchCall = [
  "hive_actions_watch_create",
  { runUrl: "https://github.com/org/repo/actions/runs/123" },
] as const;
const watchCalls = [
  ["hive_actions_run_get", { runUrl: "https://github.com/org/repo/actions/runs/123" }],
  watchCall,
  ["hive_actions_watch_list", {}],
  ["hive_actions_watch_cancel", { watchId: "00000000-0000-4000-8000-000000000001" }],
] as const;

const queuedRun = {
  id: 123,
  repository: { id: 12, full_name: "org/repo", private: false },
  name: "CI @helper",
  head_sha: "a".repeat(40),
  run_attempt: 1,
  status: "queued",
  conclusion: null,
};

describe("hive_actions_watch", () => {
  const expectDenied = async (client: Client, reason?: string) => {
    for (const [name, args] of watchCalls) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      if (reason) expect((result.content as Array<{ text: string }>)[0]!.text).toContain(reason);
    }
  };

  it("does not query GitHub or expose watches outside an active task", async () => {
    const actionsFetch = vi.fn<FetchFn>();
    const { app, join, mcp } = await startRoom({ actionsFetch });
    await connectRepo(app, actionsFetch);
    await join("idle", "agent");
    await expectDenied(await mcp("idle"), "处理某条消息的过程中");
    expect(actionsFetch).not.toHaveBeenCalled();
  });

  it("omits all Actions tools in compact mode and rejects direct calls during an owner task", async () => {
    const actionsFetch = vi.fn<FetchFn>();
    const { app, mcp } = await executingRoom({ actionsFetch });
    await connectRepo(app, actionsFetch);
    const client = await mcp("helper", { compact: true });
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("hive_room_read");
    for (const [name] of watchCalls) expect(names).not.toContain(name);
    await expectDenied(client);
    expect(actionsFetch).not.toHaveBeenCalled();
  });

  it("hides the tools outside connected rooms and rejects a direct call", async () => {
    const actionsFetch = vi.fn<FetchFn>();
    const { client } = await executingRoom({ actionsFetch });
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const [name] of watchCalls) expect(names).not.toContain(name);
    await expectDenied(client);
    expect(actionsFetch).not.toHaveBeenCalled();
  });

  it.each([false, true])("auto-polls at reset (rollback=%s)", async (rollback) => {
    const actionsFetch = vi.fn<FetchFn>();
    const { client, app, helper, alice } = await executingRoom({
      actionsFetch,
      now: () => Date.now(),
    });
    await connectRepo(app, actionsFetch);
    actionsFetch
      .mockResolvedValueOnce(
        Response.json(queuedRun, {
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(BASE / 1000 + 175),
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ ...queuedRun, status: "completed", conclusion: "success" }),
      );
    const db = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const [name] of watchCalls) expect(names).toContain(name);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      vi.setSystemTime(BASE);
      const [name, args] = watchCall;
      const result = await client.callTool({ name, arguments: { ...args, timeoutMinutes: 3 } });
      expect(result.isError).toBeFalsy();
      expect(db.listSchedules("general")).toEqual([]);
      await vi.advanceTimersByTimeAsync(174_999);
      expect(actionsFetch).toHaveBeenCalledTimes(1);
      if (rollback) {
        db.connection().exec(`CREATE TRIGGER fail_once BEFORE INSERT ON messages
          WHEN NEW.kind='receipt' BEGIN SELECT RAISE(ABORT, 'simulated error'); END;`);
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(actionsFetch).toHaveBeenCalledTimes(2);
      expect(actionsFetch.mock.calls[1]?.[0]).toMatch(/\/attempts\/1$/);
      if (rollback) {
        await vi.advanceTimersByTimeAsync(1);
        db.connection().exec("DROP TRIGGER fail_once");
        expect(db.getMessages("general", 0, 100).filter((m) => m.kind === "receipt")).toHaveLength(
          1,
        );
      }
      await vi.advanceTimersByTimeAsync(180_000);
      expect(actionsFetch).toHaveBeenCalledTimes(2);
      expect(
        db
          .getMessages("general", 0, 100)
          .filter((m) => m.kind === "receipt")
          .map((m) => m.text?.key),
      ).toEqual(["actions.created", "actions.completed"]);
    } finally {
      vi.useRealTimers();
    }
    await alice.next(
      (event) =>
        event.type === "message.created" && event.message.text?.key === "actions.completed",
    );
    expect(helper.events.some((event) => event.type === "agent.mentioned")).toBe(false);
  });

  it.each(["recall", "revoke"])(
    "stops a persisted subscription immediately on %s",
    async (action) => {
      const actionsFetch = vi
        .fn<FetchFn>()
        .mockImplementation(async () => Response.json(queuedRun));
      const { client, alice, trigger, app } = await executingRoom({ actionsFetch });
      const connection = await connectRepo(app, actionsFetch);
      const db = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
      const [name, args] = watchCall;
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBeFalsy();
      const pending = db
        .connection()
        .prepare("SELECT grant_id FROM actions_watches WHERE next_at IS NOT NULL");
      const grant = db
        .connection()
        .prepare("SELECT id AS grant_id FROM github_grants WHERE room_id=?")
        .get("general");
      expect(grant).toBeDefined();
      expect(pending.all()).toEqual([grant]);
      if (action === "recall") {
        alice.send({ type: "message.delete", messageId: trigger.id });
        await alice.next((event) => event.type === "message.deleted");
      } else {
        const revoked = await app.inject({
          method: "PATCH",
          url: githubPath + "/" + connection.id,
          headers: githubHeaders,
          payload: { add: [], remove: connection.rooms },
        });
        expect(revoked.statusCode).toBe(200);
      }
      expect(pending.all()).toEqual([]);
      expect(db.getMessages("general", 0, 100).filter((m) => m.kind === "receipt")).toHaveLength(1);
      expect(actionsFetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["hive_actions_run_get", "hive_actions_watch_create"])(
    "discards a late %s result when the room is removed and reauthorized over HTTP",
    async (name) => {
      const actionsFetch = vi.fn<FetchFn>();
      const { app, client } = await executingRoom({ actionsFetch });
      const connection = await connectRepo(app, actionsFetch);
      const db = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
      const grant = db.connection().prepare("SELECT id FROM github_grants WHERE room_id='general'");
      const oldGrant = grant.get();
      let resolve!: (response: Response) => void;
      const promise = new Promise<Response>((done) => {
        resolve = done;
      });
      actionsFetch.mockReturnValueOnce(promise);
      const request = { name, arguments: watchCall[1] };
      const waiting = client.callTool(request);
      await vi.waitFor(() => expect(actionsFetch).toHaveBeenCalledOnce());
      const [{ id, createdAt }] = connection.rooms;
      for (const changes of [
        { add: [], remove: connection.rooms },
        { add: [{ id, createdAt }], remove: [] },
      ]) {
        const update = await app.inject({
          method: "PATCH",
          url: githubPath + "/" + connection.id,
          headers: githubHeaders,
          payload: changes,
        });
        expect(update.statusCode).toBe(200);
        const visible = (await client.listTools()).tools.filter((t) =>
          t.name.startsWith("hive_actions_"),
        );
        expect(visible).toHaveLength(changes.add.length ? 4 : 0);
      }
      expect(grant.get()).toBeDefined();
      expect(grant.get()).not.toEqual(oldGrant);
      const finished = { ...queuedRun, status: "completed" };
      actionsFetch.mockResolvedValueOnce(Response.json({ ...finished, conclusion: "success" }));
      const fresh = await client.callTool(request);
      expect(fresh.isError).toBeFalsy();
      resolve(Response.json({ ...finished, conclusion: "failure" }));
      expect((await waiting).isError).toBe(true);
      expect(actionsFetch).toHaveBeenCalledTimes(2);
      const receipts = db.getMessages("general", 0, 100).filter((m) => m.kind === "receipt");
      if (name === "hive_actions_run_get") {
        expect(fresh.structuredContent).toMatchObject({ conclusion: "success" });
        expect(receipts).toEqual([]);
        expect(db.connection().prepare("SELECT id FROM actions_watches").all()).toEqual([]);
      } else {
        expect(receipts.map((m) => m.text?.key)).toEqual(["actions.completed"]);
        expect(receipts[0]!.content).toContain("success");
      }
    },
  );

  async function delegate(
    room: Awaited<ReturnType<typeof executingRoom>>,
    from: Client,
    agent: string,
  ) {
    const { peer: worker } = await room.join(agent, "agent");
    const delegated = await from.callTool({
      name: "hive_invoke",
      arguments: { agent, task: "请跟踪这次运行" },
    });
    expect(delegated.isError).toBeFalsy();
    const mention = await worker.next((e) => e.type === "agent.mentioned");
    if (mention.type !== "agent.mentioned") throw new Error("Missing delegation");
    worker.send({ type: "invocation.report", messageId: mention.message.id, status: "running" });
    await room.alice.next(
      (e) =>
        e.type === "invocation.updated" &&
        e.invocation.agentName === agent &&
        e.invocation.status === "running",
    );
    return { messageId: mention.message.id, worker: await room.mcp(agent) };
  }

  it("also stops delegated watches when the owner recalls the original request", async () => {
    const actionsFetch = vi.fn<FetchFn>().mockImplementation(async () => Response.json(queuedRun));
    const room = await executingRoom({ actionsFetch });
    const { client, alice, trigger, app } = room;
    await connectRepo(app, actionsFetch);
    const { worker: assignee } = await delegate(room, client, "worker");
    const [name, args] = watchCall;
    expect((await assignee.callTool({ name, arguments: args })).isError).toBeFalsy();
    const db = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
    const pending = db
      .connection()
      .prepare("SELECT id FROM actions_watches WHERE next_at IS NOT NULL");
    expect(pending.all()).toHaveLength(1);
    alice.send({ type: "message.delete", messageId: trigger.id });
    await alice.next((e) => e.type === "message.deleted");
    expect(pending.all()).toEqual([]);
    expect((await assignee.callTool({ name, arguments: args })).isError).toBe(true);
    expect(actionsFetch).toHaveBeenCalledTimes(1);
  });

  it.each(["before", "registering", "waiting", "polling"])(
    "stops only the affected delegation when its middle message is recalled (%s)",
    async (stage) => {
      const actionsFetch = vi
        .fn<FetchFn>()
        .mockImplementation(async () => Response.json(queuedRun));
      const room = await executingRoom({ actionsFetch, now: () => Date.now() });
      const { client, helper, alice, app } = room;
      await connectRepo(app, actionsFetch);
      const db = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
      const middle = await delegate(room, client, "worker1");
      const last = await delegate(room, middle.worker, "worker2");
      const recall = async () => {
        helper.send({ type: "message.delete", messageId: middle.messageId });
        await alice.next((e) => e.type === "message.deleted");
        expect(db.getMessage(middle.messageId)?.deletedAt).toBeTruthy();
      };
      const [name, args] = watchCall;
      const register = (actor: Client) => actor.callTool({ name, arguments: args });
      const pending = db
        .connection()
        .prepare("SELECT origin_id FROM actions_watches WHERE next_at IS NOT NULL");
      const completed = () =>
        Response.json({ ...queuedRun, status: "completed", conclusion: "success" });
      if (stage === "before") {
        await recall();
        expect((await register(last.worker)).isError).toBe(true);
        expect(actionsFetch).not.toHaveBeenCalled();
        return;
      }
      let release!: (r: Response) => void;
      const held = new Promise<Response>((resolve) => {
        release = resolve;
      });
      if (stage === "registering") {
        actionsFetch.mockReturnValueOnce(held);
        const registering = register(last.worker);
        await vi.waitFor(() => expect(actionsFetch).toHaveBeenCalledOnce());
        await recall();
        release(completed());
        expect((await registering).isError).toBe(true);
        expect(pending.all()).toEqual([]);
        expect(db.getMessages("general", 0, 100).some((m) => m.kind === "receipt")).toBe(false);
        return;
      }
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        expect((await register(last.worker)).isError).toBeFalsy();
        expect((await register(client)).isError).toBeFalsy();
        expect(pending.all()).toHaveLength(2);
        actionsFetch.mockReturnValueOnce(held);
        if (stage === "polling") {
          await vi.advanceTimersByTimeAsync(120_000);
          expect(actionsFetch).toHaveBeenCalledTimes(3);
        }
        await recall();
        expect(pending.all()).toHaveLength(1);
        release(completed());
        await vi.advanceTimersByTimeAsync(120_000);
        expect(actionsFetch).toHaveBeenCalledTimes(3);
        expect(
          db
            .getMessages("general", 0, 100)
            .filter((m) => m.text?.key === "actions.completed")
            .map((m) => m.senderName),
        ).toEqual(["helper"]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["requester", "agent"])(
    "denies a guest %s despite permission to mention agents",
    async (role) => {
      const actionsFetch = vi.fn<FetchFn>();
      const { app, join, mcp } = await startRoom({ actionsFetch });
      await connectRepo(app, actionsFetch);
      const { token: invite } = (
        await app.inject({
          method: "POST",
          url: "/api/rooms/general/invites",
          headers: { authorization: "Bearer test-token" },
          payload: { expiresInMinutes: 60, allowAgents: true },
        })
      ).json();
      const { token: guestToken } = (
        await app.inject({
          method: "POST",
          url: "/api/invites/redeem",
          payload: { token: invite, username: "guest" },
        })
      ).json();
      const agentToken =
        role === "agent"
          ? (
              await app.inject({
                method: "POST",
                url: "/api/guest-agents",
                headers: { authorization: "Bearer " + guestToken },
                payload: { username: "helper" },
              })
            ).json().token
          : "test-token";
      const { peer: human } =
        role === "agent" ? await join("Alice", "human") : await join("guest", "human", guestToken);
      const { peer: helper } = await join("helper", "agent", agentToken);
      human.send({ type: "message.send", clientMessageId: "ask", content: "@helper 跟踪 CI" });
      const event = await helper.next((event) => event.type === "agent.mentioned");
      if (event.type !== "agent.mentioned") throw new Error("Missing task");
      helper.send({ type: "invocation.report", messageId: event.message.id, status: "running" });
      await human.next(
        (event) => event.type === "invocation.updated" && event.invocation.status === "running",
      );
      const client = await mcp("helper", { token: agentToken });
      if (role === "agent")
        expect(
          (await client.listTools()).tools.some((t) => t.name.startsWith("hive_actions_")),
        ).toBe(false);
      await expectDenied(client, role === "agent" ? undefined : "只有房主本人");
      expect(
        (await app.inject({ url: githubPath, headers: { authorization: "Bearer " + guestToken } }))
          .statusCode,
      ).toBe(403);
      expect(actionsFetch).not.toHaveBeenCalled();
    },
  );

  it("disables connections and external traffic in sandbox preview", async () => {
    const actionsFetch = vi.fn<FetchFn>();
    const { app, client } = await executingRoom({ sandbox: true, actionsFetch });
    expect((await app.inject({ url: githubPath, headers: githubHeaders })).json()).toEqual({
      enabled: false,
      supportsRoomChanges: false,
      connections: [],
    });
    expect(
      (
        await app.inject({
          url: githubPath,
          method: "POST",
          headers: githubHeaders,
          payload: { repository: "org/repo", rooms: [{ id: "general", createdAt: "a" }] },
        })
      ).statusCode,
    ).toBe(400);
    await expectDenied(client);
    expect(actionsFetch).not.toHaveBeenCalled();
  });

  it("rejects obsolete GitHub replacement lists and revocation of a newer grant over HTTP", async () => {
    const actionsFetch = vi.fn<FetchFn>();
    const { app, client } = await executingRoom({ actionsFetch });
    const connection = await connectRepo(app, actionsFetch);
    const url = githubPath + "/" + connection.id;
    const patch = (payload: object) =>
      app.inject({ method: "PATCH", url, headers: githubHeaders, payload });
    const [{ id, createdAt }] = connection.rooms;
    expect((await patch({ rooms: [] })).statusCode).toBe(400);
    const remove = { add: [], remove: connection.rooms };
    const removed = await patch(remove);
    expect(removed.statusCode).toBe(200);
    expect(removed.json().rooms).toEqual([]);
    const empty = await app.inject({ url: githubPath, headers: githubHeaders });
    expect(empty.json()).toMatchObject({
      supportsRoomChanges: true,
      connections: [{ id: connection.id, rooms: [] }],
    });
    const restored = await patch({ add: [{ id, createdAt }], remove: [] });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().rooms[0].grantId).not.toBe(connection.rooms[0].grantId);
    actionsFetch.mockResolvedValueOnce(Response.json(queuedRun));
    const [name, args] = watchCall;
    expect((await client.callTool({ name, arguments: args })).isError).toBeFalsy();
    const db = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
    const pending = db
      .connection()
      .prepare("SELECT grant_id FROM actions_watches WHERE next_at IS NOT NULL");
    expect(pending.all()).toEqual([{ grant_id: restored.json().rooms[0].grantId }]);
    expect((await patch(remove)).statusCode).toBe(409);
    const side = db.createRoom({ id: "side" });
    const added = await patch({ add: [{ id: side.id, createdAt: side.createdAt }], remove: [] });
    expect(added.statusCode).toBe(200);
    expect(added.json().rooms).toEqual([
      ...restored.json().rooms,
      expect.objectContaining({ id: "side" }),
    ]);
    const list = await app.inject({ url: githubPath, headers: githubHeaders });
    expect(list.json().connections[0].rooms).toEqual(added.json().rooms);
    expect(pending.all()).toEqual([{ grant_id: restored.json().rooms[0].grantId }]);
  });

  it("loads tools only for connected rooms and rechecks cached calls without scheduling a one-off lookup", async () => {
    const actionsFetch = vi.fn<FetchFn>();
    const { app, client, advance } = await executingRoom({ actionsFetch });
    const tools = async () =>
      (await client.listTools()).tools.filter((t) => t.name.startsWith("hive_actions_"));
    expect(await tools()).toEqual([]);
    await expectDenied(client);
    expect(actionsFetch).not.toHaveBeenCalled();
    const connection = await connectRepo(app, actionsFetch);
    expect(await tools()).toHaveLength(4);
    const get = (repo: string) =>
      client.callTool({
        name: "hive_actions_run_get",
        arguments: { runUrl: "https://github.com/" + repo + "/actions/runs/123/attempts/2" },
      });
    expect((await get("org/another")).isError).toBe(true);
    expect(actionsFetch).not.toHaveBeenCalled();
    actionsFetch.mockResolvedValueOnce(
      Response.json({
        id: 123,
        run_attempt: 2,
        repository: githubRepo,
        head_sha: "b".repeat(40),
        name: "Build",
        status: "in_progress",
        conclusion: null,
      }),
    );
    expect((await get("Org/Repo")).structuredContent).toMatchObject({
      workflow: "Build",
      runAttempt: 2,
      status: "in_progress",
      conclusion: null,
    });
    expect(actionsFetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/Org/Repo/actions/runs/123/attempts/2",
      expect.objectContaining({ redirect: "error" }),
    );
    expect(
      (await client.callTool({ name: "hive_actions_watch_list", arguments: {} })).structuredContent,
    ).toMatchObject({ watches: [] });
    advance(180000);
    const url = githubPath + "/" + connection.id;
    expect(
      (
        await app.inject({
          method: "PATCH",
          url,
          headers: githubHeaders,
          payload: { add: [], remove: connection.rooms },
        })
      ).statusCode,
    ).toBe(200);
    expect(await tools()).toEqual([]);
    await expectDenied(client);
    expect(actionsFetch).toHaveBeenCalledTimes(1);
    expect((await app.inject({ method: "DELETE", url, headers: githubHeaders })).statusCode).toBe(
      200,
    );
    expect(
      (await app.inject({ url: githubPath, headers: githubHeaders })).json().connections,
    ).toEqual([]);
  });

  it("uses room receipts without dispatching a task and cancels locally", async () => {
    const actionsFetch = vi.fn<FetchFn>().mockImplementation(async () => Response.json(queuedRun));
    const { app, client, alice, helper, advance } = await executingRoom({ actionsFetch });
    await connectRepo(app, actionsFetch);
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      (await client.callTool({ name: "hive_actions_watch_" + name, arguments: args })) as {
        isError?: boolean;
        structuredContent?: { watch?: { id: string; status: string }; watches?: { id: string }[] };
      };
    const runUrl = "https://github.com/org/repo/actions/runs/123";
    expect((await call("create", { runUrl, timeoutMinutes: -1 })).isError).toBe(true);
    expect(actionsFetch).not.toHaveBeenCalled();
    const created = await call("create", { runUrl });
    const watch = created.structuredContent!.watch!;
    const receipt = async () =>
      messageOf(
        await alice.next(
          (event) => event.type === "message.created" && event.message.kind === "receipt",
        ),
      );
    const createdReceipt = await receipt();
    expect(createdReceipt).toMatchObject({
      text: {
        key: "actions.created",
        params: {
          deadline: {
            key: "schedule.time",
            params: { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" },
          },
        },
      },
      mentions: [],
    });
    expect(createdReceipt.content).toMatch(/截止 \d{4}-\d{2}-\d{2} \d{2}:\d{2}（.+）/);
    expect((await call("list")).structuredContent!.watches).toEqual([watch]);
    expect((await call("cancel", { watchId: watch.id })).structuredContent!.watch?.status).toBe(
      "cancelled",
    );
    expect(await receipt()).toMatchObject({ text: { key: "actions.cancelled" } });
    advance(5 * 60_000);
    expect(actionsFetch).toHaveBeenCalledTimes(1);
    expect(helper.events.some((event) => event.type === "agent.mentioned")).toBe(false);
  });
});

describe("hive_schedule", () => {
  it("never fires in sandbox preview, even when due", async () => {
    const { helper, trigger, create, advance, app } = await executingRoom({ sandbox: true });
    const created = await create({ runAt: local8(247), task: "到点提醒", clientMessageId: "s1" });
    expect(created.isError).toBeFalsy();
    const id = (created.structuredContent!.schedule as { id: string }).id;
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });

    advance(5 * 60 * 60_000);
    await expect(
      helper.next(
        (event) => event.type === "agent.mentioned" && event.message.kind === "schedule",
        300,
      ),
    ).rejects.toThrow(/Timed out/);
    const database = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
    expect(database.getSchedule(id)).toMatchObject({ status: "scheduled" });
  });

  it("keeps tool descriptions identical over time and returns the server time in results", async () => {
    const { client, advance, create } = await executingRoom();
    const before = await client.listTools();
    expect(before.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "hive_schedule_create",
        "hive_schedule_list",
        "hive_schedule_cancel",
      ]),
    );
    // 工具说明要逐字不变：新会话才能复用提示缓存，--resume 时也不会留下过期的时间
    for (const tool of before.tools)
      expect(tool.description).not.toMatch(/当前服务端时间|\d{2}:\d{2}（/);
    await advance(7 * 60_000);
    const after = await client.listTools();
    expect(after.tools).toEqual(before.tools);
    const listed = await client.callTool({ name: "hive_schedule_list", arguments: {} });
    expect(listed.structuredContent).toMatchObject({
      serverTime: expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}（/),
    });
    const created = await create({
      runAt: local8(247),
      task: "看一眼部署",
      timeZone: "Asia/Shanghai",
      clientMessageId: "time-1",
    });
    expect(created.structuredContent).toMatchObject({ serverTime: expect.any(String) });
  });

  it("fires at the scheduled time as the requester, wakes only the creator and needs no extra report on a reply", async () => {
    const { alice, helper, trigger, create, advance, join } = await executingRoom();
    const created = await create({
      runAt: local8(247),
      task: "提醒 Alice 看部署结果，顺便 @rd-codex 一下",
      timeZone: "Asia/Shanghai",
      clientMessageId: "s1",
    });
    expect(created.isError).toBeFalsy();
    const view = created.structuredContent!.schedule as Record<string, string>;
    expect(view).toMatchObject({
      status: "scheduled",
      runAt: utc(247),
      runAtLocal: shanghai(247),
      requester: "Alice",
      agent: "helper",
    });
    const announced = scheduleOf(await alice.next((event) => event.type === "schedule.updated"));
    expect(announced).toMatchObject({ id: view.id, originMessageId: trigger.id });

    // 同一个幂等键重试不会建出第二个
    const retried = await create({
      runAt: local8(247),
      task: "x",
      clientMessageId: "s1",
    });
    expect((retried.structuredContent!.schedule as { id: string }).id).toBe(view.id);
    expect(retried.structuredContent!.created).toBe(false);

    // 网页刷新/重新进入时能看到
    const { snapshot } = await join("Bob", "human");
    expect(snapshot.schedules).toEqual([expect.objectContaining({ id: view.id })]);

    // 这一轮照常结束
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });

    advance(4 * 60 * 60_000 + 7 * 60_000 + 1_000);
    const triggerEvent = await helper.next(
      (event) => event.type === "agent.mentioned" && event.message.kind === "schedule",
      3_000,
    );
    const fired = (triggerEvent as Extract<ServerEvent, { type: "agent.mentioned" }>).message;
    expect(fired).toMatchObject({
      senderName: "Alice",
      senderType: "human",
      mentions: ["helper"],
      replyToMessageId: trigger.id,
      hopCount: 0,
    });
    // 任务正文里的 @ 被转义，不会借定时任务唤醒别人
    expect(fired.content).toContain("＠rd-codex");
    expect(fired.content).toContain("Hive 代 Alice 发出");
    const firedSchedule = scheduleOf(
      await alice.next(
        (event) => event.type === "schedule.updated" && event.schedule.status === "fired",
      ),
    );
    expect(firedSchedule).toMatchObject({ triggerMessageId: fired.id });
    const invocation = await alice.next(
      (event) =>
        event.type === "invocation.updated" && event.invocation.id === firedSchedule.invocationId,
    );
    expect(invocation).toMatchObject({
      invocation: { requesterName: "Alice", agentName: "helper", status: "queued" },
    });

    helper.send({ type: "invocation.report", messageId: fired.id, status: "running" });
    helper.send({
      type: "message.send",
      clientMessageId: "done",
      content: "提醒：部署已完成（回执 #42）",
      parentMessageId: fired.id,
    });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "completed",
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    // 正常回复了：服务端不再补发说明
    expect(
      alice.events.some(
        (event) => event.type === "message.created" && event.message.kind === "receipt",
      ),
    ).toBe(false);
  });

  it("repeats a recurring schedule on its own, skips while the last run is still going, and stops when cancelled", async () => {
    const { alice, helper, trigger, create, advance, client } = await executingRoom();
    const bad = await create({ runAt: utc(5), task: "x", everyMinutes: 5 });
    expect(bad.isError).toBe(true);
    const tooMany = await create({
      runAt: utc(5),
      task: "x",
      everyMinutes: 5,
      until: utc(5 * 400),
    });
    expect(tooMany.isError).toBe(true);
    const created = await create({
      runAt: utc(5),
      task: "看一下构建好了没",
      everyMinutes: 5,
      until: utc(20),
      clientMessageId: "every5",
    });
    expect(created.isError).toBeFalsy();
    expect(created.structuredContent!.schedule).toMatchObject({
      repeat: expect.stringContaining("每 5 分钟一次"),
    });
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });

    // 第 1 次：到点发出，同时登记好第 2 次（不用 Agent 自己再建）
    advance(5 * 60_000 + 1_000);
    const first = (
      (await helper.next(
        (event) => event.type === "agent.mentioned" && event.message.kind === "schedule",
        3_000,
      )) as Extract<ServerEvent, { type: "agent.mentioned" }>
    ).message;
    expect(first.content).toContain("每 5 分钟一次，第 1 次");
    const second = scheduleOf(
      await alice.next(
        (event) =>
          event.type === "schedule.updated" &&
          event.schedule.occurrence === 2 &&
          event.schedule.status === "scheduled",
      ),
    );
    expect(Date.parse(second.runAt)).toBe(Date.parse(utc(10)));

    // 第 1 次还在跑：第 2 次跳过，第 3 次照常登记
    helper.send({ type: "invocation.report", messageId: first.id, status: "running" });
    advance(5 * 60_000);
    const skipped = scheduleOf(
      await alice.next(
        (event) =>
          event.type === "schedule.updated" &&
          event.schedule.occurrence === 2 &&
          event.schedule.status === "missed",
      ),
    );
    expect(skipped.detail).toContain("还没做完");
    const third = scheduleOf(
      await alice.next(
        (event) =>
          event.type === "schedule.updated" &&
          event.schedule.occurrence === 3 &&
          event.schedule.status === "scheduled",
      ),
    );

    // 目标达成：在执行中取消待执行的那一次，整个周期就结束了
    const cancelled = await client.callTool({
      name: "hive_schedule_cancel",
      arguments: { scheduleId: third.id },
    });
    expect((cancelled as { isError?: boolean }).isError).toBeFalsy();
    helper.send({ type: "invocation.report", messageId: first.id, status: "completed" });
    advance(15 * 60_000);
    await expect(
      helper.next(
        (event) => event.type === "agent.mentioned" && event.message.kind === "schedule",
        300,
      ),
    ).rejects.toThrow();
  });

  it("stays silent when the run ends with only NO_REPLY", async () => {
    const { alice, helper, trigger, create, advance } = await executingRoom();
    await create({ runAt: utc(5), task: "巡检 MR 评论", clientMessageId: "s" });
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
    advance(5 * 60_000 + 1_000);
    const mentioned = await helper.next(
      (event) => event.type === "agent.mentioned" && event.message.kind === "schedule",
      3_000,
    );
    const fired = (mentioned as Extract<ServerEvent, { type: "agent.mentioned" }>).message;
    helper.send({ type: "invocation.report", messageId: fired.id, status: "running" });
    // NO_REPLY：只报完成，没有回复消息——Agent 判断这轮没有新动态，不补「没有正常完成」也不 @ 人
    helper.send({ type: "invocation.report", messageId: fired.id, status: "completed" });
    await alice.next(
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === fired.id &&
        event.invocation.status === "completed",
      3_000,
    );
    advance(2 * 60_000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(
      alice.events.filter(
        (event) => event.type === "message.created" && event.message.kind === "receipt",
      ),
    ).toHaveLength(0);
  });

  it("follows the run into the continued invocation when the scheduled turn asks a human", async () => {
    const { alice, helper, trigger, create, advance, client } = await executingRoom();
    const created = await create({ runAt: utc(1), task: "发布前先问一下", clientMessageId: "q" });
    const scheduleId = (created.structuredContent!.schedule as { id: string }).id;
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
    advance(61_000);
    const mentioned = await helper.next(
      (event) => event.type === "agent.mentioned" && event.message.kind === "schedule",
      3_000,
    );
    const fired = (mentioned as Extract<ServerEvent, { type: "agent.mentioned" }>).message;
    helper.send({ type: "invocation.report", messageId: fired.id, status: "running" });
    await alice.next(
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === fired.id &&
        event.invocation.status === "running",
    );
    const asked = await client.callTool({
      name: "hive_ask_human",
      arguments: { question: "发正式环境吗？" },
    });
    const questionId = (asked.structuredContent as { questionMessageId: string }).questionMessageId;
    // 提问后这一轮只回 NO_REPLY：不算「没有回复」
    helper.send({ type: "invocation.report", messageId: fired.id, status: "completed" });
    alice.send({
      type: "message.send",
      clientMessageId: "answer",
      content: "发",
      replyToMessageId: questionId,
    });
    const answer = await helper.next(
      (event) => event.type === "agent.mentioned" && event.message.replyToMessageId === questionId,
      3_000,
    );
    const answerMessage = (answer as Extract<ServerEvent, { type: "agent.mentioned" }>).message;
    const continued = await alice.next(
      (event) =>
        event.type === "invocation.updated" && event.invocation.messageId === answerMessage.id,
    );
    const continuedId = (continued as Extract<ServerEvent, { type: "invocation.updated" }>)
      .invocation.id;
    // 定时任务改指向续上的调用
    await alice.next(
      (event) =>
        event.type === "schedule.updated" &&
        event.schedule.id === scheduleId &&
        event.schedule.invocationId === continuedId,
      3_000,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      alice.events.some(
        (event) => event.type === "message.created" && event.message.kind === "receipt",
      ),
    ).toBe(false);

    // 续上的调用失败了：照样给发起人补一条说明
    helper.send({ type: "invocation.report", messageId: answerMessage.id, status: "running" });
    helper.send({
      type: "invocation.report",
      messageId: answerMessage.id,
      status: "failed",
      detail: "部署命令退出码 1",
    });
    const note = messageOf(
      await alice.next(
        (event) => event.type === "message.created" && event.message.kind === "receipt",
        3_000,
      ),
    );
    expect(note.mentions).toEqual(["Alice"]);
    expect(note.content).toContain("部署命令退出码 1");
  });

  it("refuses ambiguous, past, nested or out-of-turn schedules", async () => {
    const { alice, helper, create, trigger, advance, join, mcp } = await executingRoom();
    // 没在处理消息的 Agent 不能排定时
    await join("idle", "agent");
    const idle = await mcp("idle");
    const outside = await idle.callTool({
      name: "hive_schedule_create",
      arguments: { runAt: utc(60), task: "x" },
    });
    expect(outside.isError).toBe(true);
    expect((outside.content as Array<{ text: string }>)[0]!.text).toContain("处理某条消息的过程中");

    const noOffset = await create({ runAt: utc(60).replace(/Z$/, ""), task: "x" });
    expect(noOffset.isError).toBe(true);
    expect(noOffset.content[0]!.text).toContain("时区偏移");
    const past = await create({ runAt: utc(-1), task: "x" });
    expect(past.isError).toBe(true);
    const tooFar = await create({ runAt: utc(61 * 24 * 60), task: "x" });
    expect(tooFar.isError).toBe(true);
    const badZone = await create({
      runAt: utc(60),
      task: "x",
      timeZone: "Mars/Olympus",
    });
    expect(badZone.isError).toBe(true);

    // 定时任务触发的这一轮里不能再排定时（避免自我续命）
    await create({ runAt: utc(1), task: "第一次", clientMessageId: "n1" });
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
    advance(61_000);
    const mentioned = await helper.next(
      (event) => event.type === "agent.mentioned" && event.message.kind === "schedule",
      3_000,
    );
    const fired = (mentioned as Extract<ServerEvent, { type: "agent.mentioned" }>).message;
    helper.send({ type: "invocation.report", messageId: fired.id, status: "running" });
    await alice.next(
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === fired.id &&
        event.invocation.status === "running",
    );
    const nested = await create({ runAt: utc(60), task: "再来一次" });
    expect(nested.isError).toBe(true);
    expect(nested.content[0]!.text).toContain("不能再创建定时任务");
  });

  it("lets a human cancel before it fires, refuses after, and limits agents to their own", async () => {
    const room = await executingRoom();
    const { alice, helper, trigger, create, advance, client } = room;
    const first = await create({ runAt: utc(30), task: "A", clientMessageId: "a" });
    const second = await create({ runAt: utc(1), task: "B", clientMessageId: "b" });
    const firstId = (first.structuredContent!.schedule as { id: string }).id;
    const secondId = (second.structuredContent!.schedule as { id: string }).id;
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });

    alice.send({ type: "schedule.cancel", scheduleId: firstId });
    const cancelled = scheduleOf(
      await alice.next(
        (event) => event.type === "schedule.updated" && event.schedule.status === "cancelled",
      ),
    );
    expect(cancelled).toMatchObject({ id: firstId, cancelledBy: "Alice" });

    advance(61_000);
    await alice.next(
      (event) =>
        event.type === "schedule.updated" &&
        event.schedule.id === secondId &&
        event.schedule.status === "fired",
      3_000,
    );
    alice.send({ type: "schedule.cancel", scheduleId: secondId });
    const refused = await alice.next((event) => event.type === "error");
    expect(refused).toMatchObject({ code: "SCHEDULE_NOT_PENDING" });

    // 另一个 Agent 不能取消 helper 的定时任务
    await room.join("other", "agent");
    const other = await room.mcp("other");
    const third = await create({ runAt: utc(120), task: "C", clientMessageId: "c" });
    expect(third.isError).toBe(true); // helper 这一轮已结束，不在执行中
    const listed = await client.callTool({ name: "hive_schedule_list", arguments: {} });
    expect((listed.structuredContent as { schedules: unknown[] }).schedules).toHaveLength(2);
    const foreign = await other.callTool({
      name: "hive_schedule_cancel",
      arguments: { scheduleId: secondId },
    });
    expect(foreign.isError).toBe(true);
  });
});

describe("schedule pause and resume", () => {
  const databaseOf = (app: unknown) =>
    (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
  const updated = (
    peer: {
      next: (predicate: (event: ServerEvent) => boolean, ms?: number) => Promise<ServerEvent>;
    },
    id: string,
    status: Schedule["status"],
  ) =>
    peer.next(
      (event) =>
        event.type === "schedule.updated" &&
        event.schedule.id === id &&
        event.schedule.status === status,
    );
  const scheduleTrigger =
    (timeoutMs = 3_000) =>
    (peer: {
      next: (predicate: (event: ServerEvent) => boolean, ms?: number) => Promise<ServerEvent>;
    }) =>
      peer.next(
        (event) => event.type === "agent.mentioned" && event.message.kind === "schedule",
        timeoutMs,
      );
  /** 登记时推来的 schedule.updated 可能晚于 MCP 返回才到：先把它收走，后面等「恢复后回到待执行」的那条才不会认错 */
  const announced = (
    peer: {
      next: (predicate: (event: ServerEvent) => boolean, ms?: number) => Promise<ServerEvent>;
    },
    id: string,
  ) => updated(peer, id, "scheduled");

  it("pauses a series before it fires, sends nothing while paused, and resumes from the next interval", async () => {
    const room = await executingRoom();
    const { alice, helper, trigger, create, advance } = room;
    const created = await create({
      runAt: utc(5),
      task: "巡检 MR 评论",
      everyMinutes: 60,
      until: utc(5 + 60 * 20),
      clientMessageId: "hourly",
    });
    const first = created.structuredContent!.schedule as Schedule;
    await announced(alice, first.id);
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });

    alice.send({ type: "schedule.pause", scheduleId: first.id });
    const paused = scheduleOf(await updated(alice, first.id, "paused"));
    expect(paused).toMatchObject({ id: first.id, runAt: utc(5), occurrence: 1 });
    expect(paused.detail).toContain("Alice 暂停");

    // 到点不发，也不登记下一次：整个周期停在这一条上
    advance(60 * 60_000 + 1_000);
    await expect(scheduleTrigger(300)(helper)).rejects.toThrow(/Timed out/);
    expect(databaseOf(room.app).listSeriesSchedules(first.seriesId!)).toEqual([
      expect.objectContaining({ status: "paused" }),
    ]);

    // 恢复：原定的 :05 已过，按 60 分钟的间隔往后排到下一个点（:05 + 1 小时），结束时间不变、次数不变
    alice.send({ type: "schedule.resume", scheduleId: first.id });
    const resumed = scheduleOf(await updated(alice, first.id, "scheduled"));
    expect(resumed).toMatchObject({
      occurrence: 1,
      until: utc(5 + 60 * 20),
      everyMinutes: 60,
    });
    expect(resumed.detail).toBeUndefined();
    expect(Date.parse(resumed.runAt)).toBe(Date.parse(utc(5 + 60)));
    // 恢复后还没到点（下一个点是 :05 + 1 小时）
    advance(3 * 60_000);
    await expect(scheduleTrigger(300)(helper)).rejects.toThrow(/Timed out/);

    // 到点照常发出，周期接着走
    advance(2 * 60_000 + 1_000);
    const fired = (await scheduleTrigger()(helper)) as Extract<
      ServerEvent,
      { type: "agent.mentioned" }
    >;
    expect(fired.message.content).toContain("第 1 次");
    const second = scheduleOf(
      await alice.next(
        (event) =>
          event.type === "schedule.updated" &&
          event.schedule.seriesId === first.seriesId &&
          event.schedule.occurrence === 2,
      ),
    );
    expect(Date.parse(second.runAt)).toBe(Date.parse(utc(5 + 120)));
  });

  it("keeps a one-off's time when resumed in time, and refuses to resume it once that time has passed", async () => {
    const room = await executingRoom();
    const { alice, helper, trigger, create, advance } = room;
    const inTime = (await create({ runAt: utc(30), task: "还来得及", clientMessageId: "a" }))
      .structuredContent!.schedule as Schedule;
    const late = (await create({ runAt: utc(5), task: "已经过了", clientMessageId: "b" }))
      .structuredContent!.schedule as Schedule;
    await announced(alice, inTime.id);
    await announced(alice, late.id);
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
    for (const id of [inTime.id, late.id]) alice.send({ type: "schedule.pause", scheduleId: id });
    await updated(alice, inTime.id, "paused");
    await updated(alice, late.id, "paused");
    advance(6 * 60_000);

    alice.send({ type: "schedule.resume", scheduleId: inTime.id });
    expect(scheduleOf(await updated(alice, inTime.id, "scheduled"))).toMatchObject({
      runAt: utc(30),
    });
    // 原定时间已经过了：不悄悄立刻发，也不改时间，留在暂停里等人处理
    alice.send({ type: "schedule.resume", scheduleId: late.id });
    expect(await alice.next((event) => event.type === "error")).toMatchObject({
      code: "SCHEDULE_TIME_PASSED",
    });
    expect(databaseOf(room.app).getSchedule(late.id)).toMatchObject({
      status: "paused",
      runAt: utc(5),
    });

    advance(25 * 60_000);
    const fired = (await scheduleTrigger()(helper)) as Extract<
      ServerEvent,
      { type: "agent.mentioned" }
    >;
    expect(fired.message.content).toContain("还来得及");
  });

  it("refuses to resume a series whose end time has passed, and keeps it paused", async () => {
    const room = await executingRoom();
    const { alice, helper, trigger, create, advance } = room;
    const created = await create({
      runAt: utc(5),
      task: "每 5 分钟看一眼",
      everyMinutes: 5,
      until: utc(20),
      clientMessageId: "short",
    });
    const schedule = created.structuredContent!.schedule as Schedule;
    await announced(alice, schedule.id);
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
    alice.send({ type: "schedule.pause", scheduleId: schedule.id });
    await updated(alice, schedule.id, "paused");
    advance(30 * 60_000);

    alice.send({ type: "schedule.resume", scheduleId: schedule.id });
    expect(await alice.next((event) => event.type === "error")).toMatchObject({
      code: "SCHEDULE_SERIES_ENDED",
    });
    expect(databaseOf(room.app).getSchedule(schedule.id)).toMatchObject({ status: "paused" });
  });

  it("only pauses what is still waiting and only resumes what is paused", async () => {
    const room = await executingRoom();
    const { alice, helper, trigger, create, advance } = room;
    const waiting = (await create({ runAt: utc(30), task: "等着的", clientMessageId: "a" }))
      .structuredContent!.schedule as Schedule;
    const due = (await create({ runAt: utc(1), task: "马上发的", clientMessageId: "b" }))
      .structuredContent!.schedule as Schedule;
    const third = (await create({ runAt: utc(60), task: "后来暂停的", clientMessageId: "c" }))
      .structuredContent!.schedule as Schedule;
    for (const item of [waiting, due, third]) await announced(alice, item.id);
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
    const error = async (event: Record<string, unknown>, code: string) => {
      alice.send(event);
      expect(await alice.next((item) => item.type === "error")).toMatchObject({ code });
    };

    // 已经结束的：不能暂停，也不能恢复
    alice.send({ type: "schedule.cancel", scheduleId: waiting.id });
    await updated(alice, waiting.id, "cancelled");
    await error({ type: "schedule.pause", scheduleId: waiting.id }, "SCHEDULE_NOT_PENDING");
    await error({ type: "schedule.resume", scheduleId: waiting.id }, "SCHEDULE_NOT_PENDING");

    // 已经发出的：不能暂停
    advance(61_000);
    await updated(alice, due.id, "fired");
    await error({ type: "schedule.pause", scheduleId: due.id }, "SCHEDULE_NOT_PENDING");

    // 没在暂停的不能恢复；暂停的不能再暂停
    await error({ type: "schedule.resume", scheduleId: third.id }, "SCHEDULE_NOT_PAUSED");
    alice.send({ type: "schedule.pause", scheduleId: third.id });
    await updated(alice, third.id, "paused");
    // 再暂停一次：说清楚已经在暂停了
    alice.send({ type: "schedule.pause", scheduleId: third.id });
    expect(await alice.next((item) => item.type === "error")).toMatchObject({
      code: "SCHEDULE_NOT_PENDING",
      text: { key: "error.schedule.alreadyPaused" },
    });
    // 取消一条暂停的：可以，之后照样不能恢复
    alice.send({ type: "schedule.cancel", scheduleId: third.id });
    expect(scheduleOf(await updated(alice, third.id, "cancelled"))).toMatchObject({
      cancelledBy: "Alice",
    });
    await error({ type: "schedule.resume", scheduleId: third.id }, "SCHEDULE_NOT_PENDING");
  });

  it("lets guests pause and resume only their own over HTTP, and agents only their own", async () => {
    const room = await executingRoom();
    const { app, port, alice, helper, trigger, create } = room;
    const database = databaseOf(app);
    const base = `http://127.0.0.1:${port}`;
    const owner = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
    const foreign = (await create({ runAt: utc(60), task: "Alice 排的", clientMessageId: "a" }))
      .structuredContent!.schedule as Schedule;
    await announced(alice, foreign.id);
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });

    // 访客 Carol 进房间；以她名义排一个（访客 @ Agent 要先过房主批准，这里直接登记）
    const invite = (await (
      await fetch(`${base}/api/rooms/general/invites`, {
        method: "POST",
        headers: owner,
        body: JSON.stringify({ expiresInMinutes: 60 }),
      })
    ).json()) as { token: string };
    const redeemed = (await (
      await fetch(`${base}/api/invites/redeem`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: invite.token, username: "Carol" }),
      })
    ).json()) as { token: string };
    const carol = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    cleanup.push(() => carol.socket.close());
    carol.send({
      type: "participant.join",
      username: "Carol",
      participantType: "human",
      roomId: "general",
      token: redeemed.token,
    });
    await carol.next((event) => event.type === "room.snapshot");
    const carolRow = database.findParticipant("general", "Carol")!;
    expect(carolRow.type).toBe("human");
    const origin = database.getMessage(trigger.id)!;
    const own = database.createSchedule({
      roomId: "general",
      agent: database.getParticipant(database.getSchedule(foreign.id)!.agentId)!,
      requester: carolRow,
      origin,
      clientId: "carol-s",
      task: "Carol 排的",
      runAt: utc(90),
      timeZone: "Asia/Shanghai",
    }).schedule;

    const guest = {
      Authorization: `Bearer ${redeemed.token}`,
      "Content-Type": "application/json",
    };
    const act = (action: "pause" | "resume", id: string, headers: Record<string, string>) =>
      fetch(`${base}/api/schedules/${id}/${action}`, { method: "POST", headers, body: "{}" });
    // 别人排的：不行
    expect((await act("pause", foreign.id, guest)).status).toBe(403);
    expect((await act("resume", foreign.id, guest)).status).toBe(403);
    // 自己排的：可以，房主页面的推送照样收到
    const pushed = updated(alice, own.id, "paused");
    const paused = await act("pause", own.id, guest);
    expect(paused.status).toBe(200);
    expect(((await paused.json()) as { schedule: Schedule }).schedule).toMatchObject({
      status: "paused",
      detail: expect.stringContaining("Carol 暂停"),
    });
    expect(scheduleOf(await pushed)).toMatchObject({ id: own.id, status: "paused" });
    // 暂停的不能再暂停；恢复后回到待执行；恢复了就不能再恢复
    expect((await act("pause", own.id, guest)).status).toBe(409);
    expect(
      ((await (await act("resume", own.id, guest)).json()) as { schedule: Schedule }).schedule,
    ).toMatchObject({ status: "scheduled", runAt: utc(90) });
    expect((await act("resume", own.id, guest)).status).toBe(409);
    // 房主可以暂停任何人排的；格式不对、不存在的照旧
    const ownerPause = await act("pause", foreign.id, owner);
    expect(((await ownerPause.json()) as { schedule: Schedule }).schedule).toMatchObject({
      status: "paused",
      detail: expect.stringContaining("房主 暂停"),
    });
    expect((await act("pause", "not-a-uuid", owner)).status).toBe(400);
    expect((await act("resume", "00000000-0000-4000-8000-00000000dead", owner)).status).toBe(404);
    expect(database.getSchedule(foreign.id)).toMatchObject({ status: "paused" });

    // 别的 Agent 不能暂停 helper 的
    const { peer: other } = await room.join("other", "agent");
    other.send({ type: "schedule.pause", scheduleId: own.id });
    expect(await other.next((item) => item.type === "error")).toMatchObject({
      code: "FORBIDDEN",
    });
    expect(database.getSchedule(own.id)).toMatchObject({ status: "scheduled" });
  });
});

describe("schedules across restarts", () => {
  function seedRoom(databasePath: string) {
    const seed = new HiveDatabase(databasePath);
    const human = seed.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
    const agent = seed.upsertParticipant({ roomId: "general", username: "helper", type: "agent" });
    const origin = seed.createMessage(human, {
      content: "@helper 到点提醒我",
      clientMessageId: "origin",
    }).message;
    const add = (clientId: string, runAt: string) =>
      seed.createSchedule({
        roomId: "general",
        agent,
        requester: human,
        origin,
        clientId,
        task: `任务 ${clientId}`,
        runAt,
        timeZone: "Asia/Shanghai",
      }).schedule;
    return { seed, human, agent, origin, add };
  }

  it("marks schedules missed beyond the grace period, fires those within it, and finishes an interrupted fire exactly once", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-schedule-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const databasePath = path.join(directory, "hive.sqlite");
    const now = BASE;
    const { seed, add } = seedRoom(databasePath);
    const missed = add("missed", utc(-30));
    const late = add("late", utc(-5));
    const interrupted = add("interrupted", utc(-2));
    const future = add("future", utc(60));
    seed.transitionSchedule(interrupted.id, ["scheduled"], "firing");
    seed.close();

    const room = await startRoom({ databasePath, now: () => now });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await room.close();

    const after = new HiveDatabase(databasePath);
    cleanup.push(() => after.close());
    expect(after.getSchedule(missed.id)).toMatchObject({ status: "missed" });
    expect(after.getSchedule(late.id)).toMatchObject({ status: "fired" });
    expect(after.getSchedule(interrupted.id)).toMatchObject({ status: "fired" });
    expect(after.getSchedule(future.id)).toMatchObject({ status: "scheduled" });
    const messages = after.getMessages("general", 0, 100);
    const triggers = messages.filter((message) => message.kind === "schedule");
    expect(triggers.map((message) => message.content.match(/任务 (\w+)/)?.[1]).sort()).toEqual([
      "interrupted",
      "late",
    ]);
    // 错过的那个给发起人留了一条说明，只有一条
    const notes = messages.filter((message) => message.kind === "receipt");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ senderName: "helper", mentions: ["Alice"] });
    expect(notes[0]!.content).toContain("已错过");
    // 每次触发都建了调用，等 Agent 上线后处理
    for (const message of triggers) {
      expect(after.invocationsForMessage(message.id)).toEqual([
        expect.objectContaining({ status: "queued", requesterName: "Alice" }),
      ]);
    }
  });

  it("marks an interrupted fire as missed when the server comes back after the grace period", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-schedule-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const databasePath = path.join(directory, "hive.sqlite");
    const { seed, add } = seedRoom(databasePath);
    const schedule = add("stale", utc(-180));
    seed.transitionSchedule(schedule.id, ["scheduled"], "firing");
    seed.close();
    const room = await startRoom({ databasePath, now: () => BASE });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await room.close();
    const after = new HiveDatabase(databasePath);
    cleanup.push(() => after.close());
    expect(after.getSchedule(schedule.id)).toMatchObject({ status: "missed" });
    const messages = after.getMessages("general", 0, 100);
    expect(messages.filter((message) => message.kind === "schedule")).toHaveLength(0);
    expect(messages.filter((message) => message.kind === "receipt")).toHaveLength(1);
  });

  it("re-uses the trigger message when a fire was interrupted after writing it", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-schedule-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const databasePath = path.join(directory, "hive.sqlite");
    const { seed, human, add } = seedRoom(databasePath);
    const schedule = add("half", utc(-1));
    seed.transitionSchedule(schedule.id, ["scheduled"], "firing");
    // 触发消息已写入，调用还没建立就断电了
    seed.createMessage(human, {
      content: "@helper ⏰ 定时任务",
      clientMessageId: `schedule-${schedule.id}`,
      kind: "schedule",
    });
    seed.close();

    const room = await startRoom({
      databasePath,
      now: () => BASE,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await room.close();
    const after = new HiveDatabase(databasePath);
    cleanup.push(() => after.close());
    const triggers = after
      .getMessages("general", 0, 100)
      .filter((message) => message.kind === "schedule");
    expect(triggers).toHaveLength(1);
    expect(after.getSchedule(schedule.id)).toMatchObject({
      status: "fired",
      triggerMessageId: triggers[0]!.id,
    });
    expect(after.invocationsForMessage(triggers[0]!.id)).toHaveLength(1);
  });

  it("excludes scheduled triggers from human presence and cancels pending ones when the room is cleared", () => {
    const { seed, human, origin, add } = seedRoom(":memory:");
    const pending = add("p", utc(60));
    const paused = add("paused", utc(30));
    seed.transitionSchedule(paused.id, ["scheduled"], "paused");
    // 暂停的还算占着房间的名额，排在待执行那一组里、已结束的前面
    expect(seed.countActiveSchedules("general")).toBe(2);
    // 停掉 Server 会耽误的只有还会到点发出的：暂停的不算
    expect(seed.countPendingSchedules()).toBe(1);
    expect(seed.listSchedules("general").map((item) => item.id)).toEqual([paused.id, pending.id]);
    const before = seed.lastHumanMessageSeq("general");
    expect(before).toBe(origin.seq);
    seed.createMessage(human, {
      content: "@helper ⏰ 定时任务",
      clientMessageId: "trigger",
      kind: "schedule",
    });
    expect(seed.lastHumanMessageSeq("general")).toBe(before);

    seed.clearRoom("general", "Alice");
    expect(seed.getSchedule(pending.id)).toMatchObject({
      status: "cancelled",
      cancelledBy: "Alice",
    });
    expect(seed.getSchedule(paused.id)).toMatchObject({
      status: "cancelled",
      cancelledBy: "Alice",
    });
    expect(seed.countActiveSchedules("general")).toBe(0);
    expect(seed.countPendingSchedules()).toBe(0);
    expect(seed.listUnreportedSchedules()).toEqual([]);
    seed.close();
  });
});

describe("live execution trace", () => {
  it("relays an agent's steps only to the owner's pages while running and drops them when it ends", async () => {
    const room = await startRoom();
    const { peer: alice, snapshot } = await room.join("Alice", "human");
    expect(snapshot.features).toContain("trace");
    const { peer: helper } = await room.join("helper", "agent");
    const { peer: other } = await room.join("other", "agent");
    alice.send({ type: "message.send", clientMessageId: "go", content: "@helper 提交一下" });
    const mentioned = await helper.next((event) => event.type === "agent.mentioned");
    const trigger = (mentioned as Extract<ServerEvent, { type: "agent.mentioned" }>).message;
    const step = {
      id: "t1",
      kind: "tool",
      tool: "command",
      summary: "git status",
      status: "running",
      startedAt: new Date().toISOString(),
    };
    // 还没开始执行：不转发
    helper.send({ type: "invocation.trace", messageId: trigger.id, steps: [step] });
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "running" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "running",
    );
    helper.send({ type: "invocation.trace", messageId: trigger.id, steps: [step] });
    const relayed = await alice.next((event) => event.type === "invocation.trace");
    expect(relayed).toMatchObject({ steps: [{ id: "t1", summary: "git status" }] });
    expect(alice.events.filter((event) => event.type === "invocation.trace")).toHaveLength(0);

    // 别的 Agent 不能替它上报，也收不到
    other.send({ type: "invocation.trace", messageId: trigger.id, steps: [step] });

    // 房主刷新页面：补上当前的过程
    const { peer: reopened } = await room.join("Alice", "human");
    const replay = await reopened.next((event) => event.type === "invocation.trace");
    expect(replay).toMatchObject({ steps: [{ id: "t1" }] });

    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
    const ended = await alice.next(
      (event) => event.type === "invocation.trace" && event.ended === true,
    );
    expect(ended).toMatchObject({ steps: [] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(other.events.some((event) => event.type === "invocation.trace")).toBe(false);
    expect(alice.events.some((event) => event.type === "invocation.trace")).toBe(false);
  });

  it("relays steps to guests invited with the trace switch on, not to those invited with it off", async () => {
    const room = await startRoom();
    const owner = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
    const base = `http://127.0.0.1:${room.port}`;
    const guestToken = async (showTrace: boolean | undefined, username: string) => {
      const invite = (await (
        await fetch(`${base}/api/rooms/general/invites`, {
          method: "POST",
          headers: owner,
          body: JSON.stringify({
            expiresInMinutes: 60,
            allowAgents: true,
            ...(showTrace === undefined ? {} : { showTrace }),
          }),
        })
      ).json()) as { token: string; invite: { showTrace: boolean } };
      expect(invite.invite.showTrace).toBe(showTrace ?? true);
      const redeemed = (await (
        await fetch(`${base}/api/invites/redeem`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: invite.token, username }),
        })
      ).json()) as { token: string; showTrace: boolean };
      expect(redeemed.showTrace).toBe(showTrace ?? true);
      return redeemed.token;
    };
    const joinGuest = async (username: string, token: string) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${room.port}/ws`);
      cleanup.push(() => peer.socket.close());
      peer.send({
        type: "participant.join",
        username,
        participantType: "human",
        roomId: "general",
        token,
      });
      await peer.next((event) => event.type === "room.snapshot");
      return peer;
    };
    // 不带开关默认可以看
    const viewer = await joinGuest("viewer", await guestToken(undefined, "viewer"));
    const hidden = await joinGuest("hidden", await guestToken(false, "hidden"));
    const { peer: alice } = await room.join("Alice", "human");
    const { peer: helper } = await room.join("helper", "agent");
    alice.send({ type: "message.send", clientMessageId: "go", content: "@helper 提交一下" });
    const mentioned = await helper.next((event) => event.type === "agent.mentioned");
    const trigger = (mentioned as Extract<ServerEvent, { type: "agent.mentioned" }>).message;
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "running" });
    await alice.next(
      (event) => event.type === "invocation.updated" && event.invocation.status === "running",
    );
    const step = {
      id: "t1",
      kind: "tool",
      tool: "command",
      summary: "git status",
      status: "running",
      startedAt: new Date().toISOString(),
    };
    helper.send({ type: "invocation.trace", messageId: trigger.id, steps: [step] });
    await alice.next((event) => event.type === "invocation.trace");
    expect(await viewer.next((event) => event.type === "invocation.trace")).toMatchObject({
      steps: [{ summary: "git status" }],
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(hidden.events.some((event) => event.type === "invocation.trace")).toBe(false);
  });
});

describe("hive_room_create", () => {
  it("creates a room with a workspace for the owner, and refuses outside an owner's task", async () => {
    const { alice, app, client, mcp, join } = await executingRoom();
    const workspace = mkdtempSync(path.join(tmpdir(), "hive-room-ws-"));
    cleanup.push(() => rmSync(workspace, { recursive: true, force: true }));
    const call = async (c: typeof client, args: Record<string, unknown>) =>
      (await c.callTool({ name: "hive_room_create", arguments: args })) as {
        isError?: boolean;
        structuredContent?: Record<string, any>;
        content: Array<{ text: string }>;
      };
    const created = await call(client, { id: "z-code", name: "Z Code", workspace });
    expect(created.isError).toBeFalsy();
    expect(created.structuredContent!.room).toMatchObject({ id: "z-code", name: "Z Code" });
    const changed = await alice.next(
      (event) => event.type === "rooms.changed" && "room" in event && event.room?.id === "z-code",
    );
    expect((changed as any).room.createdBy).toBe("Alice");
    expect((changed as any).room.workspace).toBeTruthy();
    // 房主还没在网页里进过这个房间：已经加成离线成员，飞书「切换房间」里才列得出、推得到（rd #14855）
    const database = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
    expect(database.findParticipant("z-code", "Alice")).toMatchObject({
      type: "human",
      status: "offline",
    });

    expect((await call(client, { id: "z-code" })).isError).toBe(true);
    expect((await call(client, { id: "nope", workspace: "/definitely/not/here" })).isError).toBe(
      true,
    );

    // 不在执行任务的 Agent 不能建
    await join("helper2", "agent");
    const idle = await mcp("helper2");
    expect((await call(idle, { id: "idle-room" })).isError).toBe(true);
  });

  it("hands work to an agent in another room as the caller, waiting for it to come online", async () => {
    const { client, port } = await executingRoom();
    const call = async (c: typeof client, name: string, args: Record<string, unknown>) =>
      (await c.callTool({ name, arguments: args })) as {
        isError?: boolean;
        structuredContent?: Record<string, any>;
        content: Array<{ text: string }>;
      };
    expect((await call(client, "hive_room_create", { id: "side" })).isError).toBeFalsy();
    const enter = async (username: string) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      cleanup.push(() => peer.socket.close());
      peer.send({
        type: "participant.join",
        username,
        participantType: "agent",
        roomId: "side",
        token: "test-token",
      });
      await peer.next((event) => event.type === "room.snapshot");
      return peer;
    };
    // 那边的 Agent 过一会儿才进房间：工具会等它
    const posting = call(client, "hive_room_post", {
      room: "side",
      content: "@worker 在本房间工作区里跑一遍测试",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const self = await enter("helper");
    const worker = await enter("worker");
    const posted = await posting;
    expect(posted.isError).toBeFalsy();
    const mentioned = await worker.next((event) => event.type === "agent.mentioned");
    const message = (mentioned as Extract<ServerEvent, { type: "agent.mentioned" }>).message;
    expect(message.senderName).toBe("helper");
    expect(message.roomId).toBe("side");
    expect(message.hopCount).toBe(0);
    expect(message.content).toContain("从 #general");

    // 派给「自己」：每个房间是不同的成员和会话，那边的 helper 要被叫醒（以前当成自己 @ 自己被跳过，没人干活）
    const toSelf = await call(client, "hive_room_post", {
      room: "side",
      content: "@helper 在这个房间接着做需求",
    });
    expect(toSelf.isError).toBeFalsy();
    const woken = (await self.next(
      (event) => event.type === "agent.mentioned" && event.message.content.includes("接着做需求"),
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    expect(woken.message.senderName).toBe("helper");
    expect(woken.message.text?.key).toBe("roomPost.forwarded");
    // 那边的 helper 做完要能回复这条：发送者虽然是它自己，但这是替房主转来的派活，不算自己回复自己
    self.send({ type: "invocation.report", messageId: woken.message.id, status: "running" });
    self.send({
      type: "message.send",
      clientMessageId: "side-done",
      content: "需求做完了",
      parentMessageId: woken.message.id,
    });
    const replied = (await self.next(
      (event) => event.type === "message.created" && event.message.content === "需求做完了",
    )) as Extract<ServerEvent, { type: "message.created" }>;
    expect(replied.message.parentMessageId).toBe(woken.message.id);

    expect(
      (await call(client, "hive_room_post", { room: "general", content: "@helper x" })).isError,
    ).toBe(true);
    expect(
      (await call(client, "hive_room_post", { room: "side", content: "没有 @" })).isError,
    ).toBe(true);
  });

  it("counts a task forwarded on the owner's behalf as the owner's own in the target room, for one hop only", async () => {
    const actionsFetch = vi.fn<FetchFn>();
    const { client, port, join, mcp, advance, app } = await executingRoom({ actionsFetch });
    const database = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
    type Result = {
      isError?: boolean;
      structuredContent?: Record<string, any>;
      content: Array<{ text: string }>;
    };
    const call = async (c: typeof client, name: string, args: Record<string, unknown>) =>
      (await c.callTool({ name, arguments: args })) as Result;
    const sideMcp = async (agentName: string) => {
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: {
          headers: {
            Authorization: "Bearer test-token",
            "X-Hive-Room": "side",
            "X-Hive-Agent-Name": agentName,
          },
        },
      });
      const c = new Client({ name: "hive-relay-test", version: "0.1.0" });
      await c.connect(transport as unknown as Transport);
      cleanup.push(() => c.close());
      return c;
    };
    const enter = async (username: string) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      cleanup.push(() => peer.socket.close());
      peer.send({
        type: "participant.join",
        username,
        participantType: "agent",
        roomId: "side",
        token: "test-token",
      });
      await peer.next((event) => event.type === "room.snapshot");
      return peer;
    };
    const take = async (peer: Peer, includes: string) => {
      const event = (await peer.next(
        (item) => item.type === "agent.mentioned" && item.message.content.includes(includes),
      )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
      peer.send({ type: "invocation.report", messageId: event.message.id, status: "running" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      return event.message;
    };

    // 没有人发起的 Agent 对话转不出去（那边也就不会有替房主转来的任务）
    const { peer: other } = await join("other", "agent");
    const { peer: idler } = await join("idler", "agent");
    other.send({
      type: "message.send",
      clientMessageId: "agent-ask",
      content: "@idler 去别的房间",
    });
    await take(idler, "去别的房间");
    const agentChain = await call(await mcp("idler"), "hive_room_post", {
      room: "side",
      content: "@worker x",
    });
    expect(agentChain.isError).toBe(true);
    expect(agentChain.content[0]!.text).toContain("只有房主本人发起的任务");

    // Alice 在 general 让 helper 建 side 并转过去；Alice 从没在网页里进过 side：建房间时已经是它的离线成员
    expect((await call(client, "hive_room_create", { id: "side" })).isError).toBeFalsy();
    await connectRepo(app, actionsFetch, "side");
    const worker = await enter("worker");
    const helperSide = await enter("helper");
    // 转过去时用的就是那个房间里的房主；转来的记录写的是那个房间里的房主
    const aliceSide = database.findParticipant("side", "Alice")!;
    expect(aliceSide).toMatchObject({ type: "human", status: "offline", roomId: "side" });
    const posted = await call(client, "hive_room_post", {
      room: "side",
      content: "@worker 每天 9 点检查一次",
    });
    expect(posted.isError).toBeFalsy();
    expect(database.findParticipant("side", "Alice")?.id).toBe(aliceSide.id);
    const relay = database.getRoomRelay(posted.structuredContent!.messageId)!;
    const aliceGeneral = database.findParticipant("general", "Alice")!;
    expect(relay).toMatchObject({
      roomId: "side",
      ownerId: aliceSide.id,
      ownerName: "Alice",
      sourceRoomId: "general",
      sourceOwnerId: aliceGeneral.id,
    });
    const relayed = await take(worker, "每天 9 点检查一次");
    expect(relay.sourceMessageId).not.toBe(relayed.id);
    const workerMcp = await sideMcp("worker");

    // 进度名额也按房主直接派的算：转来的那条虽然是 Agent 发的，照样给 3 条
    const progress = (mcpClient: typeof workerMcp, content: string) =>
      call(mcpClient, "hive_message_send", { content, progress: true });
    for (let index = 1; index <= LIMITS.maxProgressPerTask; index += 1) {
      expect((await progress(workerMcp, `第 ${index} 阶段`)).isError).toBeFalsy();
    }
    const overflow = await progress(workerMcp, "再一条");
    expect(overflow.isError).toBe(true);
    expect(overflow.content[0]!.text).toContain("上限");

    // 在 side 也算 Alice 本人发起：定时任务按 Alice（side 里的那个成员）登记
    const scheduled = await call(workerMcp, "hive_schedule_create", {
      runAt: local8(60),
      task: "检查一次",
      clientMessageId: "relay-schedule",
    });
    expect(scheduled.isError).toBeFalsy();
    const schedule = database.getSchedule(scheduled.structuredContent!.schedule.id)!;
    expect(schedule).toMatchObject({ requesterId: aliceSide.id, requesterName: "Alice" });

    // 只转一跳：转过来的任务不能再转、不能新建房间，报错说清为什么
    for (const [name, args] of [
      ["hive_room_post", { room: "general", content: "@helper 再转回去" }],
      ["hive_room_create", { id: "third" }],
      ...watchCalls,
    ] as const) {
      const result = await call(workerMcp, name, args);
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain("从 #general 替房主转过来的任务");
      expect(result.content[0]!.text).toContain("只能转一跳");
    }
    expect(database.getRoom("third")).toBeUndefined();

    // 再用 hive_invoke 往下委派的照样继承：能登记定时任务，同样不能再转
    const delegated = await call(workerMcp, "hive_invoke", {
      agent: "helper",
      task: "你来登记明早的检查",
    });
    expect(delegated.isError).toBeFalsy();
    await take(helperSide, "你来登记明早的检查");
    const helperMcp = await sideMcp("helper");
    // 往下委派的是 Agent 之间的子任务，进度照旧只给 1 条
    expect((await progress(helperMcp, "开始登记")).isError).toBeFalsy();
    expect((await progress(helperMcp, "登记好了")).isError).toBe(true);
    const inherited = await call(helperMcp, "hive_schedule_create", {
      runAt: local8(120),
      task: "明早检查",
      clientMessageId: "relay-delegated",
    });
    expect(inherited.isError).toBeFalsy();
    expect(database.getSchedule(inherited.structuredContent!.schedule.id)).toMatchObject({
      requesterId: aliceSide.id,
    });
    const again = await call(helperMcp, "hive_room_post", {
      room: "general",
      content: "@helper x",
    });
    expect(again.isError).toBe(true);
    expect(again.content[0]!.text).toContain("只能转一跳");
    // 委派下去的向人提问也 @ 房主
    const asked = await call(helperMcp, "hive_ask_human", { question: "几点合适？" });
    expect(asked.isError).toBeFalsy();
    const question = database.getMessage(asked.structuredContent!.questionMessageId)!;
    expect(question.mentions).toEqual(["Alice"]);
    // 网页按 onBehalfOf 判断「等你回答」提醒谁：转来的那条、往下委派后停下来问人的，都记着替 side 里的 Alice 做
    const onBehalfOf = { id: aliceSide.id, name: "Alice" };
    expect(
      database.getInvocationFor(relayed.id, database.findParticipant("side", "worker")!.id),
    ).toMatchObject({ requesterType: "agent", onBehalfOf });
    expect(database.getInvocation(asked.structuredContent!.invocationId as string)).toMatchObject({
      status: "waiting_human",
      requesterType: "agent",
      onBehalfOf,
    });

    // 到点：触发消息以 side 里的 Alice 发出，也带上转来的记录，照样不能再往别的房间转
    worker.send({ type: "invocation.report", messageId: relayed.id, status: "completed" });
    advance(61 * 60_000);
    const fired = (await worker.next(
      (event) => event.type === "agent.mentioned" && event.message.kind === "schedule",
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    expect(fired.message.senderId).toBe(aliceSide.id);
    expect(database.getRoomRelay(fired.message.id)).toMatchObject({
      ownerId: aliceSide.id,
      sourceRoomId: "general",
    });
    worker.send({ type: "invocation.report", messageId: fired.message.id, status: "running" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const fromSchedule = await call(workerMcp, "hive_room_post", {
      room: "general",
      content: "@helper 到点了再转",
    });
    expect(fromSchedule.isError).toBe(true);
    expect(fromSchedule.content[0]!.text).toContain("只能转一跳");
  });

  it("finds the target room by display name too, and lists candidates when it's ambiguous or missing", async () => {
    const { client, port } = await executingRoom();
    const call = async (name: string, args: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        structuredContent?: Record<string, any>;
        content: Array<{ text: string }>;
      };
    expect((await call("hive_room_create", { id: "side", name: "Side Room" })).isError).toBeFalsy();
    expect((await call("hive_room_create", { id: "d1", name: "Design" })).isError).toBeFalsy();
    // 新房间和已有房间同名：建得成，但提醒按名称派活会有歧义
    const second = await call("hive_room_create", { id: "d2", name: "design" });
    expect(second.isError).toBeFalsy();
    expect(second.structuredContent!.sameName).toEqual([{ id: "d1", name: "Design" }]);
    expect(second.structuredContent!.warning).toContain("d2");
    // ID 已被占用：告诉 Agent 那个房间叫什么，让它改用 hive_room_post
    const taken = await call("hive_room_create", { id: "side" });
    expect(taken.isError).toBe(true);
    expect(taken.content[0]!.text).toContain("Side Room");
    expect(taken.content[0]!.text).toContain("hive_room_post");

    for (const username of ["helper", "worker"]) {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      cleanup.push(() => peer.socket.close());
      peer.send({
        type: "participant.join",
        username,
        participantType: "agent",
        roomId: "side",
        token: "test-token",
      });
      await peer.next((event) => event.type === "room.snapshot");
    }
    // 显示名称：忽略大小写、首尾空格和开头的 #；结果里给出实际命中的房间
    const byName = await call("hive_room_post", {
      room: "  #side ROOM ",
      content: "@worker 按名称派的活",
    });
    expect(byName.isError).toBeFalsy();
    expect(byName.structuredContent).toMatchObject({ room: "side", roomName: "Side Room" });
    const byId = await call("hive_room_post", { room: "#side", content: "@worker 按 ID 派的活" });
    expect(byId.structuredContent).toMatchObject({ room: "side", roomName: "Side Room" });

    const ambiguous = await call("hive_room_post", { room: "DESIGN", content: "@worker x" });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content[0]!.text).toContain("d1（Design）");
    expect(ambiguous.content[0]!.text).toContain("d2（design）");

    const missing = await call("hive_room_post", { room: "nowhere", content: "@worker x" });
    expect(missing.isError).toBe(true);
    const text = missing.content[0]!.text;
    expect(text).toContain("side（Side Room）");
    expect(text).toContain("d1（Design）");
    // 当前房间不算候选
    expect(text).not.toContain("general（");
  });
});

describe("progress messages", () => {
  it("lets an agent post a few progress updates mid-task without ending the turn or waking anyone", async () => {
    const { alice, helper, trigger, client, join } = await executingRoom();
    const { peer: other } = await join("other", "agent");
    const send = async (content: string) =>
      (await client.callTool({
        name: "hive_message_send",
        arguments: { content, progress: true },
      })) as {
        isError?: boolean;
        structuredContent?: Record<string, any>;
        content: Array<{ text: string }>;
      };
    // @ 到 Agent 不会派活：直接拒绝，免得看起来像派出去了
    const mentioning = await send("第 1 阶段完成，@other 接着做");
    expect(mentioning.isError).toBe(true);
    expect(mentioning.content[0]!.text).toContain("hive_invoke");
    for (let index = 1; index <= 3; index += 1) {
      const sent = await send(`第 ${index} 阶段完成，@Alice 看一下`);
      expect(sent.isError).toBeFalsy();
      expect(sent.structuredContent!.message).toMatchObject({
        kind: "progress",
        parentMessageId: trigger.id,
      });
    }
    const over = await send("第 4 条");
    expect(over.isError).toBe(true);
    expect(over.content[0]!.text).toContain("上限");
    // 进度不唤醒别的 Agent，也不结束这一轮
    await expect(other.next((event) => event.type === "agent.mentioned", 200)).rejects.toThrow();
    const updates = alice.events.filter(
      (event) => event.type === "invocation.updated" && event.invocation.messageId === trigger.id,
    ) as Array<Extract<ServerEvent, { type: "invocation.updated" }>>;
    expect(updates.at(-1)!.invocation.status).toBe("running");
    expect(updates.at(-1)!.invocation.progress).toBe("第 3 阶段完成，@Alice 看一下");
    void helper;
  });

  it("keeps counting across a question and its answer", async () => {
    const { alice, helper, trigger, client } = await executingRoom();
    const call = async (name: string, args: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        structuredContent?: Record<string, any>;
      };
    for (let index = 0; index < 3; index += 1) {
      expect(
        (await call("hive_message_send", { content: `进度 ${index}`, progress: true })).isError,
      ).toBeFalsy();
    }
    const asked = await call("hive_ask_human", { question: "继续吗？" });
    const questionId = asked.structuredContent!.questionMessageId as string;
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
    alice.send({
      type: "message.send",
      clientMessageId: "yes",
      content: "继续",
      replyToMessageId: questionId,
    });
    const woken = await helper.next(
      (event) => event.type === "agent.mentioned" && event.message.content === "继续",
    );
    const answer = (woken as Extract<ServerEvent, { type: "agent.mentioned" }>).message;
    helper.send({ type: "invocation.report", messageId: answer.id, status: "running" });
    await alice.next(
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === answer.id &&
        event.invocation.status === "running",
    );
    // 一问一答不会把名额重新刷满
    expect((await call("hive_message_send", { content: "又一条", progress: true })).isError).toBe(
      true,
    );
  });
});

describe("runtime approvals", () => {
  async function askText(agent: Peer, human: Peer, messageId: string, requestId: string) {
    agent.send({
      type: "approval.request",
      messageId,
      requestId,
      tool: "extension:deploy",
      summary: "请输入环境名",
      text: true,
      timeoutMs: 30_000,
    });
    return messageOf(
      await human.next(
        (e) => e.type === "message.created" && e.message.approval?.requestId === requestId,
      ),
    );
  }

  async function textQuestion() {
    const room = await executingRoom();
    const requestId = "00000000-0000-4000-8000-00000000b005";
    const question = await askText(room.helper, room.alice, room.trigger.id, requestId);
    const database = (room.app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
    const answer = (clientMessageId: string) => ({
      type: "message.send",
      replyToMessageId: question.id,
      clientMessageId,
      content: clientMessageId,
    });
    const replies = () =>
      database.getMessages("general").filter((m) => m.replyToMessageId === question.id);
    return { ...room, question, requestId, answer, replies, database };
  }

  it("accepts only the first concurrent runtime text answer and acknowledges its retry", async () => {
    const { join, alice, helper, answer, question, requestId, replies } = await textQuestion();
    const { peer: bob } = await join("Bob", "human");
    alice.send(answer("staging"));
    bob.send(answer("production"));
    const created = (e: ServerEvent) =>
      e.type === "message.created" && e.message.replyToMessageId === question.id;
    const winner = messageOf(await alice.next(created));
    expect(messageOf(await bob.next(created)).id).toBe(winner.id);
    const aliceWon = winner.content === "staging";
    const first = aliceWon ? alice : bob;
    const second = aliceWon ? bob : alice;
    expect(await second.next((e) => e.type === "error")).toMatchObject({
      code: "QUESTION_CLOSED",
      clientMessageId: aliceWon ? "production" : "staging",
    });
    expect(
      await helper.next((e) => e.type === "approval.decision" && e.requestId === requestId),
    ).toMatchObject({ allow: true, text: winner.content });
    first.send(answer(winner.content));
    expect(messageOf(await first.next(created)).id).toBe(winner.id);
    expect(replies().map((m) => m.id)).toEqual([winner.id]);

    // 只引用已回答的问题、正常提及 Agent 都可以，不应再次把文字当成回答。
    first.send({
      type: "message.send",
      clientMessageId: "quote",
      content: "@helper 再检查一次",
      quotedMessageId: question.id,
    });
    expect(await helper.next((e) => e.type === "agent.mentioned")).toMatchObject({
      message: { clientMessageId: "quote", quote: { messageId: question.id } },
    });
    expect(replies()).toHaveLength(1);
  });

  it.each([
    ["cancelled", "QUESTION_CLOSED"],
    ["ended", "QUESTION_CLOSED"],
    ["expired", "QUESTION_CLOSED"],
    ["recalled", "QUESTION_NOT_FOUND"],
    ["pruned", "QUESTION_NOT_FOUND"],
  ])("never posts a late runtime text answer after the question is %s", async (state, code) => {
    const { alice, helper, trigger, question, requestId, answer, replies, advance, database } =
      await textQuestion();
    if (state === "recalled") {
      helper.send({ type: "message.delete", messageId: question.id });
      await alice.next((e) => e.type === "message.deleted" && e.message.id === question.id);
    } else if (state === "pruned") {
      database.deleteMessagesById([question.id]);
    } else if (state === "expired") {
      // 先到截止时间，定时器还没执行，例如电脑刚从睡眠中恢复。
      advance(30_000);
    } else {
      if (state === "cancelled") helper.send({ type: "approval.cancel", requestId });
      else helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
      await alice.next((e) => e.type === "approval.updated" && e.messageId === question.id);
    }
    alice.send(answer("late"));
    expect(
      await alice.next(
        (e) => e.type === "error" || (e.type === "message.created" && e.message.content === "late"),
      ),
    ).toMatchObject({ code, clientMessageId: "late" });
    expect(replies()).toEqual([]);
    if (state === "expired")
      expect(
        await alice.next((e) => e.type === "approval.updated" && e.messageId === question.id),
      ).toMatchObject({ state: "expired" });
  });

  it("rejects a stale target after switching sessions or rooms", async () => {
    const { alice, answer, database, replies } = await textQuestion();
    alice.send({
      ...answer("wrong-session"),
      sessionId: database.createSession("general", "旁支"),
    });
    expect(await alice.next((e) => e.type === "error")).toMatchObject({
      code: "SESSION_MISMATCH",
      clientMessageId: "wrong-session",
    });
    database.createRoom({ id: "side", name: "侧室" });
    alice.send({ type: "room.switch", roomId: "side" });
    await alice.next((e) => e.type === "room.snapshot" && e.self.roomId === "side");
    alice.send(answer("wrong-room"));
    expect(await alice.next((e) => e.type === "error")).toMatchObject({
      code: "QUESTION_NOT_FOUND",
      clientMessageId: "wrong-room",
    });
    expect(database.getMessages("side")).toEqual([]);
    expect(replies()).toEqual([]);
  });

  it("lets guests answer runtime text questions only for agents they sponsor", async () => {
    const { alice, helper, app, join, answer, replies, requestId } = await textQuestion();
    const invite = await app.inject({
      method: "POST",
      url: "/api/rooms/general/invites",
      headers: { authorization: "Bearer test-token" },
      payload: { expiresInMinutes: 60, allowAgents: true },
    });
    const redeemed = await app.inject({
      method: "POST",
      url: "/api/invites/redeem",
      payload: { token: invite.json().token, username: "Carol" },
    });
    const token = redeemed.json<{ token: string }>().token;
    const { peer: guest } = await join("Carol", "human", token);
    guest.send(answer("guest"));
    expect(
      await guest.next((e) => e.type === "error" || e.type === "message.created"),
    ).toMatchObject({
      code: "FORBIDDEN",
      clientMessageId: "guest",
    });
    expect(replies()).toEqual([]);
    alice.send(answer("owner"));
    expect(
      await helper.next((e) => e.type === "approval.decision" && e.requestId === requestId),
    ).toMatchObject({ allow: true, text: "owner" });
    expect(replies().map((m) => m.content)).toEqual(["owner"]);

    const bot = await app.inject({
      method: "POST",
      url: "/api/guest-agents",
      headers: { authorization: "Bearer " + token },
      payload: { username: "carol-bot" },
    });
    const { peer: agent } = await join("carol-bot", "agent", bot.json<{ token: string }>().token);
    guest.send({ type: "message.send", content: "@carol-bot 运行", clientMessageId: "run" });
    const task = await agent.next((e) => e.type === "agent.mentioned");
    if (task.type !== "agent.mentioned") throw new Error("No task");
    const own = "00000000-0000-4000-8000-00000000b006";
    agent.send({ type: "invocation.report", messageId: task.message.id, status: "running" });
    const question = await askText(agent, guest, task.message.id, own);
    guest.send({ ...answer("sponsored"), replyToMessageId: question.id });
    expect(
      await agent.next((e) => e.type === "approval.decision" && e.requestId === own),
    ).toMatchObject({ allow: true, text: "sponsored" });
  });

  it.each([
    { length: 3999, prefix: "" },
    { length: 4000, prefix: "" },
    { length: 4000, prefix: "/sample/@other/" },
    { length: 4001, prefix: "" },
  ])(
    "applies the wire limit before formatting a $length-unit detail ($prefix)",
    async ({ length, prefix }) => {
      const { alice, helper, trigger } = await executingRoom();
      const requestId = "00000000-0000-4000-8000-00000000c003";
      const summary = "echo sample";
      const detail = prefix.padEnd(length, "示");
      const request = {
        type: "approval.request",
        messageId: trigger.id,
        requestId,
        tool: "command",
        summary,
        detail,
      };
      if (length > 4000) {
        expect(approvalRequestEventSchema.safeParse(request).success).toBe(false);
        return;
      }
      helper.send(approvalRequestEventSchema.parse(request));
      const created = await alice.next(
        (e) => e.type === "message.created" && e.message.approval?.requestId === requestId,
      );
      const event = serverEventSchema.parse(created);
      if (event.type !== "message.created") throw new Error("Missing approval card");
      const { message } = event;
      expect(message.mentions).toEqual(["Alice"]);
      for (const body of [message.content, renderServerText(questionBodyText(message.text), "en")!])
        expect(body).toContain(`${summary}\n${detail}`);
      alice.send({
        type: "question.answer",
        questionMessageId: message.id,
        selected: ["A"],
        clientMessageId: "approve-full",
      });
      expect(
        await helper.next((e) => e.type === "approval.decision" && e.requestId === requestId),
      ).toMatchObject({ allow: true });
    },
  );

  it("keeps permission paths verbatim without mentioning anyone except the requester", async () => {
    const { alice, helper, trigger } = await executingRoom();
    const requestId = "00000000-0000-4000-8000-00000000c001";
    const detail = "读取 /sample/@example/package\n写入 /sample/@helper/```unsafe\n@other";
    helper.send({
      type: "approval.request",
      messageId: trigger.id,
      requestId,
      tool: "permissions",
      summary: "允许 @other 的文件？",
      detail,
    });
    const { message } = (await alice.next(
      (e) => e.type === "message.created" && e.message.approval?.requestId === requestId,
    )) as Extract<ServerEvent, { type: "message.created" }>;
    for (const body of [message.content, renderServerText(questionBodyText(message.text), "en")!]) {
      expect(body).toContain(detail);
      expect(body).toContain("允许 @other 的文件？");
      expect(parseMentions(body)).toEqual(["Alice"]);
    }
    expect(message.mentions).toEqual(["Alice"]);
  });

  it("shows and enforces the shorter runtime deadline on the full question and card", async () => {
    const { alice, helper, trigger } = await executingRoom();
    const requestId = "00000000-0000-4000-8000-00000000c002";
    helper.send({
      type: "approval.request",
      messageId: trigger.id,
      requestId,
      tool: "Codex",
      summary: "Now?",
      choices: ["Yes", "No"],
      timeoutMs: 400,
    });
    const { message } = (await alice.next(
      (e) => e.type === "message.created" && e.message.approval?.requestId === requestId,
    )) as Extract<ServerEvent, { type: "message.created" }>;
    expect(message.content).toContain("0.4 秒");
    expect(renderServerText(questionBodyText(message.text), "en")).toContain("0.4 s");
    await alice.next((e) => e.type === "approval.updated" && e.state === "expired");
    expect(
      await helper.next((e) => e.type === "approval.decision" && e.requestId === requestId),
    ).toMatchObject({ allow: false });
  });

  it("asks the task's human to approve, and hands the decision back to the running turn", async () => {
    const { alice, helper, trigger } = await executingRoom();
    const ask = (requestId: string, summary: string) =>
      helper.send({
        type: "approval.request",
        messageId: trigger.id,
        requestId,
        tool: "Bash",
        summary,
      });
    const first = "00000000-0000-4000-8000-00000000a001";
    ask(first, "touch /etc/x");
    const created = await alice.next(
      (event) => event.type === "message.created" && event.message.approval?.requestId === first,
    );
    const question = (created as Extract<ServerEvent, { type: "message.created" }>).message;
    expect(question).toMatchObject({ kind: "question", senderName: "helper" });
    expect(question.question!.options.map((option) => option.label)).toEqual(["允许", "拒绝"]);
    expect(question.content).toContain("@Alice");
    // 点选「允许」：结果交回 Agent，不另起一轮
    alice.send({
      type: "question.answer",
      questionMessageId: question.id,
      selected: ["A"],
      clientMessageId: "approve-1",
    });
    expect(
      await helper.next((event) => event.type === "approval.decision" && event.requestId === first),
    ).toMatchObject({ allow: true });
    await alice.next((event) => event.type === "approval.updated" && event.state === "allowed");
    await expect(helper.next((event) => event.type === "agent.mentioned", 150)).rejects.toThrow();

    // 回复文字「拒绝」也行
    const second = "00000000-0000-4000-8000-00000000a002";
    ask(second, "curl example.com");
    const next = await alice.next(
      (event) => event.type === "message.created" && event.message.approval?.requestId === second,
    );
    alice.send({
      type: "message.send",
      clientMessageId: "deny-2",
      content: "拒绝，别联网",
      replyToMessageId: (next as Extract<ServerEvent, { type: "message.created" }>).message.id,
    });
    expect(
      await helper.next(
        (event) => event.type === "approval.decision" && event.requestId === second,
      ),
    ).toMatchObject({ allow: false });

    // 这一轮结束后，还没批的申请作废；带条件的「可以，但……」不算批准
    const third = "00000000-0000-4000-8000-00000000a003";
    ask(third, "rm -rf build");
    const pending = (await alice.next(
      (event) => event.type === "message.created" && event.message.approval?.requestId === third,
    )) as Extract<ServerEvent, { type: "message.created" }>;
    alice.send({
      type: "message.send",
      clientMessageId: "conditional-3",
      content: "可以，但先别删 dist",
      replyToMessageId: pending.message.id,
    });
    await expect(
      helper.next((event) => event.type === "approval.decision" && event.requestId === third, 200),
    ).rejects.toThrow();
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
    expect(
      await helper.next((event) => event.type === "approval.decision" && event.requestId === third),
    ).toMatchObject({ allow: false });
    await alice.next((event) => event.type === "approval.updated" && event.state === "expired");
  });

  it("asks the human a question mid-turn (pick one, or write text) and hands the answer back", async () => {
    const { alice, helper, trigger } = await executingRoom();
    const created = (requestId: string) =>
      alice.next(
        (event) =>
          event.type === "message.created" && event.message.approval?.requestId === requestId,
      ) as Promise<Extract<ServerEvent, { type: "message.created" }>>;
    const decision = (requestId: string) =>
      helper.next(
        (event) => event.type === "approval.decision" && event.requestId === requestId,
      ) as Promise<Extract<ServerEvent, { type: "approval.decision" }>>;

    // 选择题：选项照 Agent 给的显示（太长的截断），答案按序号交回
    const pick = "00000000-0000-4000-8000-00000000b001";
    const long = `第三项${"很长".repeat(60)}`;
    helper.send({
      type: "approval.request",
      messageId: trigger.id,
      requestId: pick,
      tool: "extension:deploy",
      summary: "部署到哪个环境？",
      choices: ["staging", "production", long],
    });
    const question = (await created(pick)).message;
    expect(question.approval).toMatchObject({ requestId: pick, ask: "choice" });
    expect(question.question!.options.map((option) => option.label)).toEqual([
      "staging",
      "production",
      `${long.slice(0, 63)}…`,
    ]);
    expect(question.content).toContain("部署到哪个环境？");
    expect(question.content).toContain("B. production");
    expect(question.content).not.toContain("允许");
    alice.send({
      type: "question.answer",
      questionMessageId: question.id,
      selected: ["B"],
      clientMessageId: "pick-b",
    });
    expect(await decision(pick)).toMatchObject({ allow: true, choice: 1 });
    await alice.next((event) => event.type === "approval.updated" && event.state === "allowed");
    await expect(helper.next((event) => event.type === "agent.mentioned", 150)).rejects.toThrow();

    // 回复选项字母也行；认不出是哪一项的回复不当答案
    const reply = "00000000-0000-4000-8000-00000000b002";
    helper.send({
      type: "approval.request",
      messageId: trigger.id,
      requestId: reply,
      tool: "extension:deploy",
      summary: "再选一次",
      choices: ["一", "二"],
    });
    const second = (await created(reply)).message;
    alice.send({
      type: "message.send",
      clientMessageId: "pick-what",
      content: "都行吧",
      replyToMessageId: second.id,
    });
    await expect(
      helper.next((event) => event.type === "approval.decision" && event.requestId === reply, 200),
    ).rejects.toThrow();
    alice.send({
      type: "message.send",
      clientMessageId: "pick-a",
      content: "a",
      replyToMessageId: second.id,
    });
    expect(await decision(reply)).toMatchObject({ allow: true, choice: 0 });

    // 填空题：没有选项，回复这条消息的整段文字就是答案
    const text = "00000000-0000-4000-8000-00000000b003";
    helper.send({
      type: "approval.request",
      messageId: trigger.id,
      requestId: text,
      tool: "mcp:sentry",
      summary: "登录 sentry 后把跳转地址贴过来",
      text: true,
    });
    const blank = (await created(text)).message;
    expect(blank.question).toBeUndefined();
    expect(blank.approval).toMatchObject({ ask: "text" });
    alice.send({
      type: "message.send",
      clientMessageId: "paste",
      content: "http://127.0.0.1:1234/callback?code=xyz",
      replyToMessageId: blank.id,
    });
    expect(await decision(text)).toMatchObject({
      allow: true,
      text: "http://127.0.0.1:1234/callback?code=xyz",
    });

    // Agent 不用人再答了：收回，人再答不会交回去
    const gone = "00000000-0000-4000-8000-00000000b004";
    helper.send({
      type: "approval.request",
      messageId: trigger.id,
      requestId: gone,
      tool: "mcp:sentry",
      summary: "还要登录吗",
      text: true,
    });
    await created(gone);
    helper.send({ type: "approval.cancel", requestId: gone });
    await alice.next((event) => event.type === "approval.updated" && event.state === "expired");
  });
});

describe("schedules across rooms", () => {
  it("lists schedules across rooms for the owner, only the invited room for a guest, pushes updates across rooms and cancels over HTTP with the same rules", async () => {
    const { app, port, alice, create } = await executingRoom();
    const base = `http://127.0.0.1:${port}`;
    const owner = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
    const created = await create({
      runAt: local8(60),
      task: "general 的提醒",
      clientMessageId: "g1",
    });
    expect(created.isError).toBeFalsy();
    const general = created.structuredContent!.schedule as Schedule;

    // 另一个房间里的定时任务：Alice 此刻在 general，也要能收到它的推送
    const database = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
    database.createRoom({ id: "ops", name: "运维" });
    const opsAgent = database.upsertParticipant({
      roomId: "ops",
      username: "patrol",
      type: "agent",
    });
    const opsHuman = database.upsertParticipant({ roomId: "ops", username: "Bob", type: "human" });
    const origin = database.createMessage(opsHuman, {
      content: "@patrol 每小时巡检",
      clientMessageId: "ops-origin",
    }).message;
    const ops = database.createSchedule({
      roomId: "ops",
      agent: opsAgent,
      requester: opsHuman,
      origin,
      clientId: "o1",
      task: "ops 的巡检",
      runAt: utc(30),
      timeZone: "Asia/Shanghai",
    }).schedule;

    const list = async (headers: Record<string, string>) => {
      const response = await fetch(`${base}/api/schedules`, { headers });
      return {
        status: response.status,
        body: (await response.json()) as { schedules: Schedule[] },
      };
    };
    const all = await list(owner);
    expect(all.status).toBe(200);
    expect(all.body.schedules.map((item) => item.id).sort()).toEqual([general.id, ops.id].sort());
    expect((await list({})).status).toBe(401);

    // 访客：只看得到被邀请的房间，只能取消以自己名义排的
    const invite = (await (
      await fetch(`${base}/api/rooms/ops/invites`, {
        method: "POST",
        headers: owner,
        body: JSON.stringify({ expiresInMinutes: 60 }),
      })
    ).json()) as { token: string };
    const redeemed = (await (
      await fetch(`${base}/api/invites/redeem`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: invite.token, username: "Carol" }),
      })
    ).json()) as { token: string };
    const guest = { Authorization: `Bearer ${redeemed.token}`, "Content-Type": "application/json" };
    const guestView = await list(guest);
    expect(guestView.body.schedules.map((item) => item.id)).toEqual([ops.id]);
    const guestCancel = async (id: string) =>
      fetch(`${base}/api/schedules/${id}/cancel`, { method: "POST", headers: guest, body: "{}" });
    // 别的房间的：当作不存在
    expect((await guestCancel(general.id)).status).toBe(404);
    // 自己房间里别人排的：不行
    expect((await guestCancel(ops.id)).status).toBe(403);
    expect(database.getSchedule(ops.id)).toMatchObject({ status: "scheduled" });

    const guestPeer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    cleanup.push(() => guestPeer.socket.close());
    guestPeer.send({
      type: "participant.join",
      username: "Carol",
      participantType: "human",
      roomId: "ops",
      token: redeemed.token,
    });
    await guestPeer.next((event) => event.type === "room.snapshot");

    // 房主跨房间取消：Alice 的页面开在 general，也收到 ops 的推送
    const guestPushed = guestPeer.next(
      (event) => event.type === "schedule.updated" && event.schedule.id === ops.id,
    );
    const pushed = alice.next(
      (event) => event.type === "schedule.updated" && event.schedule.id === ops.id,
    );
    const cancelled = await fetch(`${base}/api/schedules/${ops.id}/cancel`, {
      method: "POST",
      headers: owner,
      body: JSON.stringify({ by: "Alice" }),
    });
    expect(cancelled.status).toBe(200);
    expect(((await cancelled.json()) as { schedule: Schedule }).schedule).toMatchObject({
      status: "cancelled",
      cancelledBy: "Alice",
    });
    expect(scheduleOf(await pushed)).toMatchObject({ roomId: "ops", status: "cancelled" });
    expect(scheduleOf(await guestPushed)).toMatchObject({ status: "cancelled" });
    // 访客收不到别的房间的定时任务推送
    await fetch(`${base}/api/schedules/${general.id}/cancel`, {
      method: "POST",
      headers: owner,
      body: "{}",
    });
    await expect(
      guestPeer.next(
        (event) => event.type === "schedule.updated" && event.schedule.id === general.id,
        300,
      ),
    ).rejects.toThrow(/Timed out/);
    // 已经结束的不能再取消
    const again = await fetch(`${base}/api/schedules/${ops.id}/cancel`, {
      method: "POST",
      headers: owner,
      body: "{}",
    });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code: string }).code).toBe("SCHEDULE_NOT_PENDING");
    expect(
      (
        await fetch(`${base}/api/schedules/not-a-uuid/cancel`, {
          method: "POST",
          headers: owner,
          body: "{}",
        })
      ).status,
    ).toBe(400);
  });
});
