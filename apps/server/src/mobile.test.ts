import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  mobileSyncSchema,
  type MobileAccess,
  type MobilePairCode,
} from "@superhive/protocol/mobile";
import { buildApp } from "./app.js";
import { AttachmentStore } from "./attachment-store.js";
import { Peer } from "./test-peer.js";
import { MobileDevices, mobileOrigin } from "./mobile-devices.js";
import { DEVICE_IDLE_MS, DEVICE_MAX_AGE_MS, PAIR_TICKET_TTL_MS } from "./owner-devices.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const localPath = "/api/local/mobile-devices";
async function setup() {
  const attachmentsDir = mkdtempSync(pathJoin(tmpdir(), "hive-mobile-"));
  cleanup.push(async () => rmSync(attachmentsDir, { recursive: true, force: true }));
  const app = await buildApp({
    attachmentsDir,
    databasePath: ":memory:",
    token: "test-token",
    publicUrl: "https://hive.example",
    localAgents: {
      cli: { command: process.execPath, args: [] },
      serverUrl: "http://127.0.0.1:8787",
      probe: async () => ({ installed: false, version: null }),
    },
  });
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  cleanup.push(() => app.close());
  const owner = {
    "x-hive-owner": (
      await app.inject({
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json().ownerToken,
  };
  const join = async (
    username: string,
    participantType = "human",
    roomId = "general",
    provider?: string,
  ) => {
    const peer = await Peer.connect(base.replace("http:", "ws:") + "/ws");
    cleanup.push(async () => {
      peer.socket.close();
      await peer.waitClosed();
    });
    peer.send({
      type: "participant.join",
      username,
      participantType,
      roomId,
      provider,
      token: "test-token",
    });
    await peer.next((e) => e.type === "room.snapshot");
    return peer;
  };
  const alice = await join("Alice");
  const list = async () =>
    (await app.inject({ url: localPath, headers: owner })).json<MobileAccess>();
  const pair = async (canAct = false, all = false) => {
    const grants = (await list()).choices
      .filter((c) => all || c.roomId === "general")
      .map(({ roomId, memberId }) => ({ roomId, memberId }));
    const issued = await app.inject({
      method: "POST",
      url: localPath,
      headers: owner,
      payload: { grants, canAct },
    });
    expect(issued.statusCode).toBe(200);
    const { code, id } = issued.json<MobilePairCode>();
    const login = () =>
      app.inject({
        method: "POST",
        url: "/api/mobile/login",
        payload: { ticket: code.split("=")[1], deviceName: "iPhone" },
      });
    const signed = await login();
    expect(signed.statusCode).toBe(200);
    const headers = { authorization: "Bearer " + signed.json().token };
    const sync = async (query = "") =>
      mobileSyncSchema.parse(
        (await app.inject({ headers, url: "/api/mobile/sync" + query })).json(),
      );
    const action = (payload: object, roomId = "general") =>
      app.inject({
        headers,
        url: "/api/mobile/rooms/" + roomId + "/action",
        method: "POST",
        payload,
      });
    return { headers, login, sync, id, action };
  };
  return { app, base, join, alice, owner, list, pair };
}
describe("mobile pairing", () => {
  it("sends the resolved desktop icon without adding provider or model details", async () => {
    const { join, pair, app } = await setup();
    await join("Editor", "agent", "general", "claude");
    const { headers } = await pair();
    const response = await app.inject({ url: "/api/mobile/sync", headers });
    const [agent] = response.json().rooms[0].agents;
    expect(agent).toEqual({
      id: expect.any(String),
      username: "Editor",
      status: "online",
      avatar: "claude",
    });
    expect(mobileSyncSchema.parse(response.json()).rooms[0]?.agents[0]?.avatar).toBe("claude");
  });

  it("requires an HTTPS origin and keeps scope and expiry across requests", () => {
    for (const input of [
      "http://example.org",
      "https://user@example.org",
      "https://example.org/path",
      "https://example.org?q=1",
    ])
      expect(mobileOrigin(input)).toBeNull();
    expect(mobileOrigin("https://example.org:9443/")).toBe("https://example.org:9443");
    const db = new Database(":memory:");
    let now = 1;
    const devices = new MobileDevices(db, () => now);
    const scope = { grants: [{ roomId: "general", memberId: randomUUID() }], canAct: false };
    const stale = devices.issue(scope);
    now += PAIR_TICKET_TTL_MS;
    expect(devices.redeem(stale.ticket, "Android")).toBeUndefined();
    const login = () => devices.redeem(devices.issue(scope).ticket, "iPhone")!.token;
    const idle = login();
    expect(new MobileDevices(db, () => now).resolve(idle)).toMatchObject(scope);
    now += DEVICE_IDLE_MS;
    expect(devices.resolve(idle)).toBeUndefined();
    const token = login(),
      start = now;
    while (now - start < DEVICE_MAX_AGE_MS) {
      expect(devices.resolve(token)).toMatchObject(scope);
      now += DEVICE_IDLE_MS / 2;
    }
    expect(devices.resolve(token)).toBeUndefined();
    db.close();
  });
  it("isolates read-only sessions, consumes tickets once and disconnects immediately", async () => {
    const { app, list, owner, pair } = await setup();
    const { headers, login, sync, id, action } = await pair();
    expect((await login()).statusCode).toBe(401);
    expect((await list()).devices).toMatchObject([{ id, canAct: false }]);
    expect((await sync()).rooms).toMatchObject([{ id: "general", username: "Alice" }]);
    expect(
      (await action({ type: "message.send", clientMessageId: randomUUID(), content: "hello" }))
        .statusCode,
    ).toBe(403);
    expect((await app.inject({ headers, url: "/api/rooms" })).statusCode).toBe(401);
    expect((await app.inject({ headers, url: localPath })).statusCode).toBe(401);
    await app.inject({
      method: "DELETE",
      headers: owner,
      url: localPath + "/" + id + "?pending=1",
    });
    expect((await list()).devices).toHaveLength(1);
    await app.inject({ method: "DELETE", headers: owner, url: localPath + "/" + id });
    expect((await app.inject({ url: "/api/mobile/sync", headers })).statusCode).toBe(401);
  });
  it("filters rooms and supports explicit selection, read sync and sign-out", async () => {
    const { app, join, owner, pair } = await setup();
    const admin = { authorization: "Bearer test-token" };
    await app.inject({
      headers: admin,
      method: "POST",
      url: "/api/rooms",
      payload: { id: "other", name: "Other" },
    });
    await join("Alice", "human", "other");
    const single = await pair(true);
    const both = await pair(true, true);
    expect((await both.sync()).rooms).toHaveLength(2);
    expect((await single.sync("?room=other")).timeline).toBeUndefined();
    const send = { type: "message.send", clientMessageId: randomUUID(), content: "mobile" };
    expect((await single.action(send, "other")).statusCode).toBe(403);
    expect((await both.action(send, "other")).statusCode).toBe(200);
    expect((await both.action({ ...send, replyToMessageId: randomUUID() })).statusCode).toBe(400);
    await both.action({ type: "read", seq: 1 }, "other");
    expect((await app.inject({ url: "/api/read-state", headers: admin })).json().rooms.other).toBe(
      1,
    );
    await app.inject({ url: "/api/mobile/session", headers: single.headers, method: "DELETE" });
    expect(
      (await app.inject({ url: "/api/mobile/sync", headers: single.headers })).statusCode,
    ).toBe(401);
    await app.inject({
      headers: owner,
      method: "POST",
      url: "/api/local/owner-devices/revoke-all",
    });
    expect((await app.inject({ url: "/api/mobile/sync", headers: both.headers })).statusCode).toBe(
      401,
    );
  });
  it("reads only the latest 50 files from the store, preserving order within each message", async () => {
    const { base, pair } = await setup();
    const reader = await pair();
    const newest: string[] = [];
    for (const sender of [await pair(true), await pair(true)]) {
      for (let batch = 0; batch < 3; batch++) {
        const attachmentIds: string[] = [];
        for (let i = 0; i < 9; i++) {
          const form = new FormData();
          form.append("file", new Blob(["test"]), "report.txt");
          const uploaded = await fetch(base + "/api/mobile/rooms/general/attachments", {
            method: "POST",
            headers: sender.headers,
            body: form,
          });
          expect(uploaded.status).toBe(201);
          attachmentIds.push(((await uploaded.json()) as { id: string }).id);
        }
        const result = await sender.action({
          type: "message.send",
          clientMessageId: randomUUID(),
          content: "附件",
          attachmentIds,
        });
        expect(result.statusCode).toBe(200);
        newest.unshift(...attachmentIds);
      }
    }
    const list = vi.spyOn(AttachmentStore.prototype, "listSent");
    try {
      const { artifacts } = await reader.sync("?artifacts=1");
      expect(artifacts?.map((item) => item.id)).toEqual(newest.slice(0, 50));
      expect(list.mock.results[0]?.value).toHaveLength(50);
    } finally {
      list.mockRestore();
    }
  });
  it("exposes only sent attachments in scope, with no local paths or access after recall", async () => {
    const { app, base, alice, pair } = await setup();
    const sender = await pair(true),
      other = await pair(true),
      reader = await pair();
    const form = new FormData();
    form.append("file", new Blob(["hello mobile"], { type: "text/plain" }), "report.txt");
    const upload = async (headers: Record<string, string>) =>
      fetch(base + "/api/mobile/rooms/general/attachments", {
        method: "POST",
        headers,
        body: form,
      });
    expect((await upload(reader.headers)).status).toBe(403);
    const uploaded = await upload(sender.headers);
    expect(uploaded.status).toBe(201);
    const { id } = (await uploaded.json()) as { id: string };
    const download = () =>
      app.inject({ url: "/api/mobile/attachments/" + id, headers: reader.headers });
    expect((await download()).statusCode).toBe(404);
    const input = {
      type: "message.send",
      clientMessageId: randomUUID(),
      content: "结果",
      attachmentIds: [id],
    };
    expect((await other.action(input)).statusCode).toBe(409);
    const result = await sender.action(input);
    expect(result.statusCode).toBe(200);
    expect((await sender.action(input)).json()).toEqual(result.json());
    const file = await download();
    expect(file.body).toBe("hello mobile");
    expect(file.headers["cache-control"]).toContain("no-store");
    const files = await app.inject({
      headers: reader.headers,
      url: "/api/mobile/sync?artifacts=1",
    });
    expect(files.json().artifacts).toMatchObject([{ id, name: "report.txt", roomId: "general" }]);
    expect(files.body).not.toMatch(/filePath|uploader|workspace|token_hash/);
    const before = await reader.sync("?room=general&focus=" + result.json().messageId);
    expect(before.timeline?.messages.at(-1)?.id).toBe(result.json().messageId);
    alice.send({ type: "message.delete", messageId: result.json().messageId });
    await alice.next((e) => e.type === "message.deleted");
    expect((await download()).statusCode).toBe(404);
    expect((await reader.sync("?artifacts=1")).artifacts).toHaveLength(0);
    expect(
      (await reader.sync("?room=general&focus=" + result.json().messageId)).timeline?.missing,
    ).toBe(true);
  });
  it("invalidates sync on task changes and checks the attempt before stopping", async () => {
    const { app, join, pair } = await setup();
    const bot = await join("helper", "agent");
    const device = await pair(true);
    const url = "/api/mobile/sync";
    const cached = await app.inject({ url, headers: device.headers });
    const headers = { ...device.headers, "if-none-match": String(cached.headers.etag) };
    expect((await app.inject({ url, headers })).statusCode).toBe(304);
    await device.action({
      type: "message.send",
      clientMessageId: randomUUID(),
      content: "@helper check",
    });
    await bot.next((e) => e.type === "agent.mentioned");
    const current = await app.inject({ url, headers });
    expect(current.statusCode).toBe(200);
    const job = mobileSyncSchema.parse(current.json()).rooms[0]!.tasks[0]!;
    const stop = { type: "stop", invocationId: job.id, attempts: job.attempts };
    expect((await device.action({ ...stop, attempts: job.attempts + 1 })).statusCode).toBe(409);
    expect((await device.action(stop)).statusCode).toBe(200);
  });
  async function ask(choices: boolean) {
    const { base, join, alice, pair } = await setup();
    const bot = await join("helper", "agent");
    const { sync, action } = await pair(true);
    const send = {
      type: "message.send",
      clientMessageId: randomUUID(),
      content: "@helper 帮我确认",
    };
    const first = await action(send);
    expect(first.statusCode).toBe(200);
    expect((await action(send)).json()).toEqual(first.json());
    const event = await bot.next((e) => e.type === "agent.mentioned");
    if (event.type !== "agent.mentioned") throw Error("missing mention");
    bot.send({ type: "invocation.report", messageId: event.message.id, status: "running" });
    await alice.next((e) => e.type === "invocation.updated" && e.invocation.status === "running");
    const client = new Client({ name: "mobile-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
      requestInit: {
        headers: {
          Authorization: "Bearer test-token",
          "X-Hive-Room": "general",
          "X-Hive-Agent-Name": "helper",
        },
      },
    });
    await client.connect(transport as unknown as Transport);
    cleanup.push(() => client.close());
    await client.callTool({
      name: "hive_ask_human",
      arguments: { question: "可以继续吗？", ...(choices ? { options: ["可以", "稍等"] } : {}) },
    });
    const question = (await sync()).rooms[0]?.tasks[0]?.question;
    expect(question).toMatchObject({ content: "可以继续吗？", context: send.content });

    return { sync, action, bot, client, question };
  }
  it.each([true, false])(
    "marks withdrawn questions and drops stale instructions, choices=%s",
    async (choices) => {
      const { client, question, action, sync } = await ask(choices);
      const questionMessageId = question!.id;
      const reason = "已经在电脑上处理";
      const result = await client.callTool({
        name: "hive_question_withdraw",
        arguments: { questionMessageId, reason },
      });
      expect(result.isError).not.toBe(true);
      const data = await sync("?room=general");
      const message = data.timeline?.messages.find((m) => m.id === questionMessageId);
      expect(message?.withdrawn?.reason).toBe(reason);
      expect(message?.content).toBe(choices ? "可以继续吗？\nA. 可以\nB. 稍等" : "可以继续吗？");
      expect(data.rooms[0]?.tasks.some((item) => item.question?.id === questionMessageId)).toBe(
        false,
      );
      const late = await action({
        type: "question.answer",
        questionMessageId,
        clientMessageId: randomUUID(),
        selected: [],
        other: "继续",
      });
      expect(late.statusCode).toBe(409);
    },
  );
  it.each([true, false])(
    "dispatches and resumes the original question only once, choices=%s",
    async (choices) => {
      const { sync, action, bot, question } = await ask(choices);
      const answer = {
        type: "question.answer",
        clientMessageId: randomUUID(),
        questionMessageId: question!.id,
        selected: choices ? ["B"] : [],
        ...(choices ? {} : { other: "稍等" }),
      };
      const reply = await action(answer);
      expect(reply.statusCode).toBe(200);
      expect((await action(answer)).json()).toEqual(reply.json());
      expect((await action({ ...answer, clientMessageId: randomUUID() })).statusCode).toBe(409);
      const next = await bot.next((e) => e.type === "agent.mentioned");
      expect(next).toMatchObject({
        message: { replyToMessageId: question!.id, content: expect.stringContaining("稍等") },
      });
      expect(
        (await sync("?room=general")).timeline?.messages.filter(
          (m) => m.replyToMessageId === question!.id,
        ),
      ).toHaveLength(1);
    },
  );
});
