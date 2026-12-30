import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type {
  ChatMessage,
  Invocation,
  ManagedWorktree,
  ServerEvent,
  WorktreeStatus,
} from "@superhive/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { HiveDatabase } from "./database.js";
import { Peer } from "./test-peer.js";
import { WorktreeManager, worktreeGit } from "./worktrees.js";
import type { SpawnAgent } from "./local-agents.js";

// 每条都要真跑一串 git，单独跑就要两三秒，机器一忙会超过默认的 5 秒
vi.setConfig({ testTimeout: 20_000 });

type ToolResult = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: Array<{ text: string }>;
};
const cleanup: Array<() => void | Promise<void>> = [];
async function nextEvent(peer: Peer, label: string, predicate: (event: ServerEvent) => boolean) {
  try {
    return await peer.next(predicate, 5_000);
  } catch {
    throw new Error(`${label}: ${peer.events.map((event) => event.type).join(", ")}`);
  }
}
afterEach(async () => {
  try {
    for (const step of cleanup.splice(0).reverse()) await step();
  } finally {
    vi.useRealTimers();
  }
});

async function start(now?: () => number) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-worktree-mcp-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  const git = async (cwd: string, args: string[]) => {
    const result = await worktreeGit(cwd, args);
    if (result.code) throw new Error(result.stderr);
  };
  await git(repo, ["init", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.invalid"]);
  await git(repo, ["config", "user.name", "Test"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  writeFileSync(path.join(repo, "test.txt"), "initial\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "initial"]);
  const filename = path.join(root, "db.sqlite");
  const seed = new HiveDatabase(filename);
  seed.updateRoom("general", { workspace: repo });
  for (const [name, access] of [
    ["helper", "full"],
    ["reader", "read-only"],
    ["writer", "workspace"],
  ] as const) {
    seed.createLocalAgent({ name, access, provider: "codex", cwd: repo, model: null });
  }
  seed.close();
  let pid = 9_000_000;
  const spawn: SpawnAgent = () => {
    let exit: ((code: number | null) => void) | undefined;
    return {
      pid: pid++,
      onOutput: () => undefined,
      onExit: (listener) => {
        exit = listener;
      },
      kill: () => exit?.(0),
    };
  };
  const open = () =>
    buildApp({
      databasePath: filename,
      token: "test-token",
      staticDir: "/not-present",
      localAgents: { cli: { command: "fake", args: [] }, serverUrl: "http://127.0.0.1", spawn },
      ...(now ? { now, invocationSweepMs: 20 } : {}),
    });
  let app = await open();
  await app.listen({ host: "127.0.0.1", port: 0 });
  cleanup.push(() => app.close());
  let port = (app.server.address() as AddressInfo).port;
  const restart = async () => {
    await app.close();
    app = await open();
    await app.listen({ host: "127.0.0.1", port: 0 });
    port = (app.server.address() as AddressInfo).port;
  };
  const join = async (name: string, type: "human" | "agent", token = "test-token") => {
    const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    cleanup.push(() => peer.socket.close());
    peer.send({
      type: "participant.join",
      username: name,
      participantType: type,
      roomId: "general",
      token,
    });
    const joined = await nextEvent(
      peer,
      `join ${name}`,
      (event) => event.type === "room.snapshot" || event.type === "error",
    );
    if (joined.type === "error") throw new Error(joined.message);
    return peer;
  };
  const mcp = async (name: string, headers: Record<string, string> = {}) => {
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {
        headers: {
          Authorization: "Bearer test-token",
          "X-Hive-Room": "general",
          "X-Hive-Agent-Name": name,
          ...headers,
        },
      },
    });
    const client = new Client({ name: "worktree-test", version: "1" });
    await client.connect(transport as unknown as Transport);
    cleanup.push(() => client.close());
    return (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }) as Promise<ToolResult>;
  };
  const run = async (owner: Peer, agent: Peer, name: string, text = "work", observer = owner) => {
    owner.send({
      type: "message.send",
      clientMessageId: `${name}-${Math.random()}`,
      content: `@${name} ${text}`,
    });
    const event = await nextEvent(
      agent,
      `deliver ${name}`,
      (event) => event.type === "agent.mentioned",
    );
    const message = (event as Extract<ServerEvent, { type: "agent.mentioned" }>).message;
    agent.send({ type: "invocation.report", messageId: message.id, status: "running" });
    await nextEvent(
      observer,
      `running ${name}`,
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === message.id &&
        event.invocation.status === "running",
    );
    return message;
  };
  const finish = async (owner: Peer, agent: Peer, message: ChatMessage) => {
    agent.send({
      type: "message.send",
      clientMessageId: `reply-${message.id}`,
      content: "done",
      parentMessageId: message.id,
    });
    await nextEvent(
      owner,
      "finished",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === message.id &&
        event.invocation.status === "completed",
    );
  };
  return {
    get app() {
      return app;
    },
    repo,
    filename,
    git,
    join,
    mcp,
    run,
    finish,
    restart,
  };
}

async function ownerSession(app: FastifyInstance) {
  const session = await app.inject({
    url: "/api/local/session",
    headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
  });
  return { "x-hive-owner": session.json().ownerToken as string };
}

async function useManualCleanup(app: FastifyInstance) {
  const headers = await ownerSession(app);
  const result = await app.inject({
    method: "PUT",
    url: "/api/local/worktrees/general/settings",
    headers,
    payload: { autoCleanup: false },
  });
  expect(result.statusCode).toBe(200);
  return headers;
}

/** 发一份邀请（可选允许直接让 Agent 干活），用它进来一个访客，返回访客的令牌 */
async function inviteGuest(app: FastifyInstance, username: string, allowAgents: boolean) {
  const invite = (
    await app.inject({
      method: "POST",
      url: "/api/rooms/general/invites",
      headers: { authorization: "Bearer test-token" },
      payload: { expiresInMinutes: 60, allowAgents },
    })
  ).json() as { token: string };
  return (
    (
      await app.inject({
        method: "POST",
        url: "/api/invites/redeem",
        payload: { token: invite.token, username },
      })
    ).json() as { token: string }
  ).token;
}

describe("worktree MCP permissions and bindings", () => {
  it("keeps an unfinished waiting turn's workspace valid and the finished question answerable after delay, restart and unrelated work", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fixture = await start(Date.now);
    let owner = await fixture.join("Alice", "human");
    let helper = await fixture.join("helper", "agent");
    const trigger = await fixture.run(owner, helper, "helper");
    const call = await fixture.mcp("helper");
    const created = await call("hive_worktree_create", { slug: "waiting" });
    const worktree = created.structuredContent!.worktree as ManagedWorktree;
    const headers = {
      authorization: "Bearer test-token",
      "x-hive-room": "general",
      "x-hive-agent-name": "helper",
    };
    const validate = async (expected: number) => {
      const single = await fixture.app.inject({
        url: `/api/agent/worktree?messageId=${trigger.id}`,
        headers,
      });
      const batch = await fixture.app.inject({
        method: "POST",
        url: "/api/agent/worktree",
        headers,
        payload: { messageIds: [trigger.id] },
      });
      expect(single.statusCode).toBe(expected);
      expect(batch.statusCode).toBe(expected);
      if (expected === 200) {
        expect(single.json().worktree.path).toBe(worktree.path);
        expect(batch.json().worktrees[trigger.id].path).toBe(worktree.path);
      }
    };
    await validate(200);
    const asked = await call("hive_ask_human", { question: "继续吗？", options: ["继续", "停止"] });
    const questionId = asked.structuredContent!.questionMessageId as string;
    const invocationId = asked.structuredContent!.invocationId as string;
    await nextEvent(
      owner,
      "waiting",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.id === invocationId &&
        event.invocation.status === "waiting_human",
    );
    await validate(200);
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "running" });
    await validate(200);
    vi.setSystemTime(Date.now() + 30 * 60_000);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await validate(200);
    await fixture.join("reader", "agent");
    for (const restricted of [
      { ...headers, "x-forwarded-for": "203.0.113.1" },
      { ...headers, "x-hive-agent-name": "reader" },
    ]) {
      expect(
        (
          await fixture.app.inject({
            method: "POST",
            url: "/api/agent/worktree",
            headers: restricted,
            payload: { messageIds: [trigger.id] },
          })
        ).statusCode,
      ).toBe(403);
    }
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
    await nextEvent(
      owner,
      "waiting turn finished",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.id === invocationId &&
        Boolean(event.invocation.finishedAt),
    );
    await validate(409);
    vi.setSystemTime(Date.now() + 30 * 60_000);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await fixture.restart();
    owner = await fixture.join("Alice", "human");
    helper = await fixture.join("helper", "agent");
    const unrelated = await fixture.run(owner, helper, "helper", "different task");
    const mixed = await fixture.app.inject({
      method: "POST",
      url: "/api/agent/worktree",
      headers,
      payload: { messageIds: [unrelated.id, trigger.id] },
    });
    expect(mixed.statusCode).toBe(409);
    const inventory = await fixture.app.inject({ url: "/api/rooms/general/invocations", headers });
    expect(
      inventory.json().invocations.find((item: Invocation) => item.id === invocationId),
    ).toMatchObject({ status: "waiting_human", finishedAt: expect.any(String) });
    await fixture.finish(owner, helper, unrelated);
    owner.send({
      type: "question.answer",
      clientMessageId: "answer-waiting",
      questionMessageId: questionId,
      selected: ["A"],
    });
    const woken = await nextEvent(
      helper,
      "answer wakes helper",
      (event) =>
        event.type === "agent.mentioned" && event.message.answer?.questionMessageId === questionId,
    );
    if (woken.type !== "agent.mentioned") throw new Error("No answer wakeup");
    await nextEvent(
      owner,
      "old wait completed",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.id === invocationId &&
        event.invocation.status === "completed",
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    const answerInventory = await fixture.app.inject({
      url: "/api/rooms/general/invocations",
      headers,
    });
    expect(
      answerInventory
        .json()
        .invocations.find((item: Invocation) => item.messageId === woken.message.id),
    ).toMatchObject({ status: "queued" });
    const answerWorkspace = await fixture.app.inject({
      url: `/api/agent/worktree?messageId=${woken.message.id}`,
      headers,
    });
    expect(answerWorkspace.statusCode).toBe(200);
    expect(answerWorkspace.json().worktree.path).toBe(worktree.path);
    const answerBatch = await fixture.app.inject({
      method: "POST",
      url: "/api/agent/worktree",
      headers,
      payload: { messageIds: [woken.message.id] },
    });
    expect(answerBatch.statusCode).toBe(200);
    expect(answerBatch.json().worktrees[woken.message.id].path).toBe(worktree.path);
    owner.send({
      type: "question.answer",
      clientMessageId: "duplicate-answer",
      questionMessageId: questionId,
      selected: ["B"],
    });
    const duplicate = await nextEvent(
      owner,
      "duplicate rejected",
      (event) => event.type === "error",
    );
    expect(duplicate.type === "error" && duplicate.code).toBe("QUESTION_CLOSED");
  }, 15_000);

  it.each(["failed", "cancelled"] as const)(
    "rejects workspace execution and answers after a waiting turn is %s",
    async (status) => {
      const { app, join, mcp, run } = await start();
      const owner = await join("Alice", "human");
      const helper = await join("helper", "agent");
      const trigger = await run(owner, helper, "helper");
      const call = await mcp("helper");
      const asked = await call("hive_ask_human", {
        question: "继续吗？",
        options: ["继续", "停止"],
      });
      const invocationId = asked.structuredContent!.invocationId as string;
      if (status === "cancelled") {
        owner.send({ type: "invocation.cancel", invocationId });
        await nextEvent(
          owner,
          "cancelling",
          (event) =>
            event.type === "invocation.updated" &&
            event.invocation.id === invocationId &&
            event.invocation.status === "cancelling",
        );
      }
      helper.send({ type: "invocation.report", messageId: trigger.id, status });
      await nextEvent(
        owner,
        "terminal waiting",
        (event) =>
          event.type === "invocation.updated" &&
          event.invocation.id === invocationId &&
          event.invocation.status === status,
      );
      const headers = {
        authorization: "Bearer test-token",
        "x-hive-room": "general",
        "x-hive-agent-name": "helper",
      };
      expect(
        (await app.inject({ url: `/api/agent/worktree?messageId=${trigger.id}`, headers }))
          .statusCode,
      ).toBe(409);
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/agent/worktree",
            headers,
            payload: { messageIds: [trigger.id] },
          })
        ).statusCode,
      ).toBe(409);
      owner.send({
        type: "question.answer",
        clientMessageId: "closed-answer",
        questionMessageId: asked.structuredContent!.questionMessageId,
        selected: ["A"],
      });
      const closed = await nextEvent(owner, "closed question", (event) => event.type === "error");
      expect(closed.type === "error" && closed.code).toBe("QUESTION_CLOSED");
    },
  );
  it("still verifies the workspace of a turn the Server judged stale until a human closes it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fixture = await start(Date.now);
    const owner = await fixture.join("Alice", "human");
    const helper = await fixture.join("helper", "agent");
    const trigger = await fixture.run(owner, helper, "helper");
    const call = await fixture.mcp("helper");
    const created = await call("hive_worktree_create", { slug: "stale-wait" });
    const worktree = created.structuredContent!.worktree as ManagedWorktree;
    const headers = {
      authorization: "Bearer test-token",
      "x-hive-room": "general",
      "x-hive-agent-name": "helper",
    };
    const lookup = () =>
      fixture.app.inject({ url: `/api/agent/worktree?messageId=${trigger.id}`, headers });
    // Bridge 等模型服务恢复期间没报进度：Server 超过 10 分钟没收到消息，判成结果未知
    // 一次跳过 30 分钟会被当成电脑睡眠、先宽限 2 分钟，之后按 30 秒一步走过宽限期
    for (const step of [30 * 60_000, ...Array<number>(6).fill(30_000)]) {
      vi.setSystemTime(Date.now() + step);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    const inventory = await fixture.app.inject({ url: "/api/rooms/general/invocations", headers });
    const stale = inventory
      .json()
      .invocations.find((item: Invocation) => item.messageId === trigger.id);
    expect(stale).toMatchObject({ status: "timed_out" });
    // 等完了接着做：结果未知还没人处理，迟到的结果照常落定，这一轮的任务目录也照常能复核
    const resumed = await lookup();
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json().worktree.path).toBe(worktree.path);
    // 人收起了这条结果未知：不再替它选目录
    expect(
      (
        await fixture.app.inject({
          method: "POST",
          url: "/api/invocations/dismiss",
          headers: { authorization: "Bearer test-token" },
          payload: { invocationIds: [stale.id] },
        })
      ).statusCode,
    ).toBe(200);
    expect((await lookup()).statusCode).toBe(409);
  });

  it("still verifies a stale turn the Server marked superseded after the agent's later task finished (be86c9d8)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fixture = await start(Date.now);
    const owner = await fixture.join("Alice", "human");
    const helper = await fixture.join("helper", "agent");
    const trigger = await fixture.run(owner, helper, "helper", "first task");
    const call = await fixture.mcp("helper");
    const created = await call("hive_worktree_create", { slug: "queued-resume" });
    const worktree = created.structuredContent!.worktree as ManagedWorktree;
    const headers = {
      authorization: "Bearer test-token",
      "x-hive-room": "general",
      "x-hive-agent-name": "helper",
    };
    const validate = async (expected: number) => {
      const single = await fixture.app.inject({
        url: `/api/agent/worktree?messageId=${trigger.id}`,
        headers,
      });
      const batch = await fixture.app.inject({
        method: "POST",
        url: "/api/agent/worktree",
        headers,
        payload: { messageIds: [trigger.id] },
      });
      expect(single.statusCode).toBe(expected);
      expect(batch.statusCode).toBe(expected);
      if (expected === 200) {
        expect(single.json().worktree.path).toBe(worktree.path);
        expect(batch.json().worktrees[trigger.id].path).toBe(worktree.path);
      }
    };
    // 线上现场：等模型服务恢复、到点自动继续的这条排在同房间另一件任务后面，排队期间没报进度，
    // Server 超过 10 分钟没收到消息，判成结果未知
    for (const step of [30 * 60_000, ...Array<number>(6).fill(30_000)]) {
      vi.setSystemTime(Date.now() + step);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    const stale = await nextEvent(
      owner,
      "stale",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === trigger.id &&
        event.invocation.status === "timed_out",
    );
    if (stale.type !== "invocation.updated") throw new Error("No stale invocation");
    // 排在前面的那件做完了：Server 自己把这条结果未知标成「已被取代」
    const later = await fixture.run(owner, helper, "helper", "second task");
    await fixture.finish(owner, helper, later);
    await nextEvent(
      owner,
      "superseded",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.id === stale.invocation.id &&
        event.invocation.resolution?.kind === "superseded",
    );
    // 轮到它接着做：开工前选目录照常回这一轮的任务目录，不因 409「An active task is required」被停下
    await validate(200);
    // Agent 报进度：说明它还在做，改回执行中，不再显示「已被取代」
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "running" });
    const resumed = await nextEvent(
      owner,
      "resumed",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.id === stale.invocation.id &&
        event.invocation.status === "running",
    );
    expect(resumed.type === "invocation.updated" && resumed.invocation.resolution).toBeFalsy();
    await validate(200);
  });

  it("verifies the workspace again after a human continues a turn that gave up auto-continuing", async () => {
    const fixture = await start();
    const owner = await fixture.join("Alice", "human");
    const helper = await fixture.join("helper", "agent");
    const trigger = await fixture.run(owner, helper, "helper", "first task");
    const call = await fixture.mcp("helper");
    const created = await call("hive_worktree_create", { slug: "continue-after-failed" });
    const worktree = created.structuredContent!.worktree as ManagedWorktree;
    const headers = {
      authorization: "Bearer test-token",
      "x-hive-room": "general",
      "x-hive-agent-name": "helper",
    };
    const lookup = () =>
      fixture.app.inject({ url: `/api/agent/worktree?messageId=${trigger.id}`, headers });
    // 模型服务连不上，自动继续 5 次都没成功：Bridge 报失败，等人点「继续」
    helper.send({
      type: "invocation.report",
      messageId: trigger.id,
      status: "failed",
      detail: "上游模型服务出错：ENOTFOUND。已自动继续 5 次仍未成功",
      detailText: {
        key: "bridge.upstreamFailed",
        params: {
          reason: "ENOTFOUND",
          why: { key: "bridge.upstreamExhausted", params: { count: 5 } },
        },
      },
      failure: "network",
    });
    const failed = await nextEvent(
      owner,
      "failed",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === trigger.id &&
        event.invocation.status === "failed",
    );
    if (failed.type !== "invocation.updated") throw new Error("No failed invocation");
    // 这个 Agent 后来的任务做完了：失败的这条被 Server 标成「已被取代」
    const later = await fixture.run(owner, helper, "helper", "second task");
    await fixture.finish(owner, helper, later);
    await nextEvent(
      owner,
      "superseded",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.id === failed.invocation.id &&
        event.invocation.resolution?.kind === "superseded",
    );
    // 还没人点「继续」：失败的调用不能拿来开工
    expect((await lookup()).statusCode).toBe(409);
    // 人点「继续」：接着原会话从中断处往下做，开工前复核任务目录照常回这一轮的目录
    owner.send({ type: "invocation.retry", invocationId: failed.invocation.id });
    const redelivered = await nextEvent(
      helper,
      "redelivered",
      (event) => event.type === "agent.mentioned" && event.message.id === trigger.id,
    );
    expect(redelivered).toMatchObject({ retry: true, resume: true });
    const continued = await lookup();
    expect(continued.statusCode).toBe(200);
    expect(continued.json().worktree.path).toBe(worktree.path);
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "running" });
    await nextEvent(
      owner,
      "continued running",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.id === failed.invocation.id &&
        event.invocation.status === "running",
    );
    expect((await lookup()).statusCode).toBe(200);
  });

  it("re-verifies a finished turn's workspace when a question was answered before the turn ended", async () => {
    const { app, join, mcp, run } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    await join("writer", "agent");
    const first = await run(owner, helper, "helper", "first task");
    const second = await run(owner, helper, "helper", "second task");
    const call = await mcp("helper");
    const created = await call("hive_worktree_create", { slug: "answered-early" });
    const worktree = created.structuredContent!.worktree as ManagedWorktree;
    // 同一轮合并了两条消息：中途提问挂在第二条上，人在这一轮还没跑完时就回答了。
    // Agent 在线时回答会插进这一轮、调用不结束；这里是 Bridge 断线重连期间回答，插不进去，原调用照旧落定
    const asked = await call("hive_ask_human", { question: "继续吗？", options: ["继续", "停止"] });
    const askedId = asked.structuredContent!.invocationId as string;
    helper.socket.close();
    await nextEvent(
      owner,
      "helper offline",
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "helper" &&
        event.participant.status === "offline",
    );
    owner.send({
      type: "question.answer",
      clientMessageId: "early-answer",
      questionMessageId: asked.structuredContent!.questionMessageId as string,
      selected: ["A"],
    });
    const answered = await nextEvent(
      owner,
      "answered wait completed",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.id === askedId &&
        event.invocation.status === "completed",
    );
    if (answered.type !== "invocation.updated") throw new Error("No answered invocation");
    // Bridge 重连上来，这一轮跑完后复核任务目录
    await join("helper", "agent");
    const askedMessage = answered.invocation.messageId;
    expect([first.id, second.id]).toContain(askedMessage);
    const headers = {
      authorization: "Bearer test-token",
      "x-hive-room": "general",
      "x-hive-agent-name": "helper",
    };
    const verify = (payload: Record<string, unknown>, agent = "helper") =>
      app.inject({
        method: "POST",
        url: "/api/agent/worktree",
        headers: { ...headers, "x-hive-agent-name": agent },
        payload,
      });
    // 开工前选目录：已结束的调用不能再拿来开工
    expect((await verify({ messageIds: [first.id, second.id] })).statusCode).toBe(409);
    // 这一轮跑完后的复核：已结束的那条照常回目录，整轮不会因此变成结果未知
    const settled = await verify({ messageIds: [first.id, second.id], settled: true });
    expect(settled.statusCode).toBe(200);
    expect(settled.json().worktrees[first.id].path).toBe(worktree.path);
    expect(settled.json().worktrees[second.id].path).toBe(worktree.path);
    // 复核也只认这个 Agent 自己的调用
    expect(
      (await verify({ messageIds: [first.id, second.id], settled: true }, "writer")).statusCode,
    ).toBe(409);
  });

  it("lets the owner's other account answer a question inside the asking task's workspace and starts that account's own new task in the default workspace (be86c9d8)", async () => {
    const { app, join, mcp, run, finish } = await start();
    const owner = await join("Alice", "human");
    // 同一位房主的另一个账号（rd / rongding 这样网页、桌面、飞书各一个名字），不是访客
    const other = await join("Bob", "human");
    const helper = await join("helper", "agent");
    const trigger = await run(owner, helper, "helper", "first task");
    const call = await mcp("helper");
    const created = await call("hive_worktree_create", { slug: "two-accounts" });
    const worktree = created.structuredContent!.worktree as ManagedWorktree;
    const asked = await call("hive_ask_human", { question: "推送吗？", options: ["推送", "先不"] });
    const questionId = asked.structuredContent!.questionMessageId as string;
    const askedId = asked.structuredContent!.invocationId as string;
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
    await nextEvent(
      owner,
      "asking turn finished",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.id === askedId &&
        Boolean(event.invocation.finishedAt),
    );
    other.send({
      type: "question.answer",
      clientMessageId: "other-account-answer",
      questionMessageId: questionId,
      selected: [],
      other: "可以，rebase 后推送",
    });
    const woken = await nextEvent(
      helper,
      "answer wakes helper",
      (event) =>
        event.type === "agent.mentioned" && event.message.answer?.questionMessageId === questionId,
    );
    if (woken.type !== "agent.mentioned") throw new Error("No answer wakeup");
    const headers = {
      authorization: "Bearer test-token",
      "x-hive-room": "general",
      "x-hive-agent-name": "helper",
    };
    const verify = (messageId: string) =>
      app.inject({
        method: "POST",
        url: "/api/agent/worktree",
        headers,
        payload: { messageIds: [messageId] },
      });
    // 回答接着提问那件活做：在原来的任务目录里开工（修之前 403 WORKTREE_UNSAFE「工作区不能清理」，整条停下）
    const answer = await verify(woken.message.id);
    expect(answer.statusCode).toBe(200);
    expect(answer.json().worktrees[woken.message.id].path).toBe(worktree.path);
    expect(answer.json().notices).toBeUndefined();
    helper.send({ type: "invocation.report", messageId: woken.message.id, status: "running" });
    await nextEvent(
      other,
      "answer running",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === woken.message.id &&
        event.invocation.status === "running",
    );
    // 接着这条任务线时按规矩再登记一次同一个 slug：算 Alice 那件活的，照常复用（修之前 WORKTREE_CONFLICT）
    const reused = await call("hive_worktree_create", { slug: "two-accounts" });
    expect(reused.isError).toBeFalsy();
    expect(reused.structuredContent).toMatchObject({
      reused: true,
      worktree: { id: worktree.id, ownerName: "Alice" },
    });
    await finish(other, helper, woken.message);

    // 另一个账号自己发起的新活：不沿用 Alice 那件活的目录，在默认目录开工并说明原因，不再整条停下
    const fresh = await run(other, helper, "helper", "another thing");
    const own = await verify(fresh.id);
    expect(own.statusCode).toBe(200);
    expect(own.json().worktrees[fresh.id]).toBeNull();
    expect(own.json().notices[fresh.id]).toMatchObject({
      kind: "focus_dropped",
      path: worktree.path,
      reason: expect.stringMatching(/Alice.*Bob/),
    });
    await finish(other, helper, fresh);
    // Alice 之后的任务照常沿用它
    const later = await run(owner, helper, "helper", "follow-up");
    const kept = await verify(later.id);
    expect(kept.statusCode).toBe(200);
    expect(kept.json().worktrees[later.id].path).toBe(worktree.path);
  }, 15_000);

  it("keeps a guest's answer to the owner's question out of the asking task's workspace", async () => {
    const { app, join, mcp, run } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const trigger = await run(owner, helper, "helper", "owner task");
    const call = await mcp("helper");
    const created = await call("hive_worktree_create", { slug: "guest-answer" });
    expect(created.isError).toBeFalsy();
    const asked = await call("hive_ask_human", { question: "推送吗？", options: ["推送", "先不"] });
    const questionId = asked.structuredContent!.questionMessageId as string;
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
    const invite = (
      await app.inject({
        method: "POST",
        url: "/api/rooms/general/invites",
        headers: { authorization: "Bearer test-token" },
        payload: { expiresInMinutes: 60, allowAgents: false },
      })
    ).json() as { token: string };
    const redeemed = (
      await app.inject({
        method: "POST",
        url: "/api/invites/redeem",
        payload: { token: invite.token, username: "Guest" },
      })
    ).json() as { token: string };
    const guest = await join("Guest", "human", redeemed.token);
    guest.send({
      type: "question.answer",
      clientMessageId: "guest-answer",
      questionMessageId: questionId,
      selected: ["A"],
    });
    const woken = await nextEvent(
      helper,
      "guest answer wakes helper",
      (event) =>
        event.type === "agent.mentioned" && event.message.answer?.questionMessageId === questionId,
    );
    if (woken.type !== "agent.mentioned") throw new Error("No answer wakeup");
    const lookup = await app.inject({
      method: "POST",
      url: "/api/agent/worktree",
      headers: {
        authorization: "Bearer test-token",
        "x-hive-room": "general",
        "x-hive-agent-name": "helper",
      },
      payload: { messageIds: [woken.message.id] },
    });
    // 访客回答仍按访客算：不进房主那件活的任务目录，也建不了任务线
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json().worktrees[woken.message.id]).toBeNull();
    expect(lookup.json().notices).toBeUndefined();
    helper.send({ type: "invocation.report", messageId: woken.message.id, status: "running" });
    await nextEvent(
      owner,
      "guest answer running",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === woken.message.id &&
        event.invocation.status === "running",
    );
    const reuse = await call("hive_worktree_create", { slug: "guest-answer" });
    expect(reuse.isError).toBe(true);
    expect(reuse.content[0]?.text).toContain("房主本人");
  }, 15_000);

  it("finishes a bound wakeup only after a vanished checkout is verified and keeps unrelated work runnable", async () => {
    const { app, repo, git, join, mcp, run, finish } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const initial = await run(owner, helper, "helper");
    const call = await mcp("helper");
    const created = await call("hive_worktree_create", { slug: "vanished" });
    const worktree = created.structuredContent!.worktree as ManagedWorktree;
    const pending = await run(owner, helper, "helper", "followup");
    const headers = {
      authorization: "Bearer test-token",
      "x-hive-room": "general",
      "x-hive-agent-name": "helper",
    };
    const url = `/api/agent/worktree?messageId=${pending.id}`;
    expect((await app.inject({ url, headers })).statusCode).toBe(200);
    await finish(owner, helper, initial);
    await git(repo, ["worktree", "remove", worktree.path]);
    const refused = await app.inject({ url, headers });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: "WORKTREE_IDENTITY", error: expect.any(String) });
    await git(repo, ["branch", "-d", worktree.branch]);
    const removed = await app.inject({ url, headers });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().worktree).toMatchObject({ id: worktree.id, removed: true });
    helper.send({
      type: "invocation.report",
      messageId: pending.id,
      status: "completed",
      detailText: { key: "bridge.worktreeCleaned", params: { path: worktree.path } },
    });
    const resolved = await nextEvent(
      owner,
      "cleaned workspace resolved",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === pending.id &&
        event.invocation.resolution?.kind === "superseded",
    );
    expect(resolved.type === "invocation.updated" && resolved.invocation.status).toBe("completed");
    expect(
      resolved.type === "invocation.updated" && resolved.invocation.resolution?.noteText?.key,
    ).toBe("bridge.worktreeCleaned");
    const next = await run(owner, helper, "helper", "new work");
    const unbound = await app.inject({
      method: "POST",
      url: "/api/agent/worktree",
      headers,
      payload: { messageIds: [next.id] },
    });
    expect(unbound.json()).toEqual({ worktrees: { [next.id]: null } });
    helper.send({
      type: "invocation.report",
      messageId: next.id,
      status: "completed",
      detailText: { key: "bridge.worktreeCleaned", params: { path: worktree.path } },
    });
    const unrelated = await nextEvent(
      owner,
      "unrelated completed",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === next.id &&
        event.invocation.status === "completed",
    );
    expect(
      unrelated.type === "invocation.updated" && unrelated.invocation.resolution,
    ).toBeUndefined();
  }, 15_000);

  it("starts new work delegated after the agent's merged task line was cleaned and still closes that line's own wakeups", async () => {
    const { app, repo, git, join, mcp, run, finish } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const writer = await join("writer", "agent");
    const critic = await join("critic", "agent");
    const helperCall = await mcp("helper");
    const writerCall = await mcp("writer");
    const mentioned = async (peer: Peer, label: string, text: string) =>
      (
        (await nextEvent(
          peer,
          label,
          (event) => event.type === "agent.mentioned" && event.message.content.includes(text),
        )) as Extract<ServerEvent, { type: "agent.mentioned" }>
      ).message;
    const running = async (peer: Peer, message: ChatMessage) => {
      peer.send({ type: "invocation.report", messageId: message.id, status: "running" });
      await nextEvent(
        owner,
        "running",
        (event) =>
          event.type === "invocation.updated" &&
          event.invocation.messageId === message.id &&
          event.invocation.status === "running",
      );
    };
    const headers = {
      authorization: "Bearer test-token",
      "x-hive-room": "general",
      "x-hive-agent-name": "helper",
    };
    const lookup = async (message: ChatMessage) =>
      (await app.inject({ url: `/api/agent/worktree?messageId=${message.id}`, headers })).json();

    // writer 把第一段派给 helper，helper 在自己的任务线里做完、合入
    const plan = await run(owner, writer, "writer", "split the work");
    expect(
      (await writerCall("hive_invoke", { agent: "helper", task: "part one" })).isError,
    ).toBeFalsy();
    const partOne = await mentioned(helper, "deliver part one", "part one");
    await running(helper, partOne);
    await finish(owner, writer, plan);
    const worktree = (await helperCall("hive_worktree_create", { slug: "part-one" }))
      .structuredContent!.worktree as ManagedWorktree;
    // 第一段里 helper 又把审查派给 critic：它的回执是第一段的续跑
    expect(
      (await helperCall("hive_invoke", { agent: "critic", task: "review part one" })).isError,
    ).toBeFalsy();
    const review = await mentioned(critic, "deliver review", "review part one");
    await running(critic, review);
    writeFileSync(path.join(worktree.path, "test.txt"), "part one\n");
    await git(worktree.path, ["add", "."]);
    await git(worktree.path, ["commit", "-m", "part one"]);
    await git(repo, ["merge", "--ff-only", worktree.branch]);
    await finish(owner, helper, partOne);
    const reviewMerged = await mentioned(writer, "receipt to writer", "part one");
    const cleaning = await run(owner, helper, "helper", "clean the merged worktree");
    expect(
      (await helperCall("hive_worktree_remove", { path: worktree.path })).structuredContent,
    ).toMatchObject({ removed: true });
    await finish(owner, helper, cleaning);

    // 绑定在这条任务线上的续跑（critic 的回执唤醒 helper）照旧按「已清理」收尾
    await finish(owner, critic, review);
    const wakeup = await mentioned(helper, "receipt to helper", "review part one");
    expect((await lookup(wakeup)).worktree).toMatchObject({ id: worktree.id, removed: true });
    helper.send({
      type: "invocation.report",
      messageId: wakeup.id,
      status: "completed",
      detailText: { key: "bridge.worktreeCleaned", params: { path: worktree.path } },
    });
    const closed = await nextEvent(
      owner,
      "wakeup superseded",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === wakeup.id &&
        event.invocation.resolution?.kind === "superseded",
    );
    expect(closed.type === "invocation.updated" && closed.invocation.status).toBe("completed");

    // writer 收到回执后再派第二段：委派链上虽然有第一段，但这是新活，回默认目录开工并说明原因
    await running(writer, reviewMerged);
    expect(
      (await writerCall("hive_invoke", { agent: "helper", task: "part two" })).isError,
    ).toBeFalsy();
    const partTwo = await mentioned(helper, "deliver part two", "part two");
    expect(await lookup(partTwo)).toEqual({
      worktree: null,
      notice: {
        kind: "focus_dropped",
        path: worktree.path,
        reason: expect.stringContaining("新派的任务"),
      },
    });
    await running(helper, partTwo);
    const next = await helperCall("hive_worktree_create", { slug: "part-two" });
    expect(next.isError).toBeFalsy();
    expect(next.structuredContent!.worktree).toMatchObject({ slug: "part-two" });
    expect((await lookup(partTwo)).worktree).toMatchObject({
      id: (next.structuredContent!.worktree as ManagedWorktree).id,
    });
    helper.send({ type: "invocation.report", messageId: partTwo.id, status: "completed" });
    const done = await nextEvent(
      owner,
      "part two completed",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === partTwo.id &&
        event.invocation.status === "completed",
    );
    expect(done.type === "invocation.updated" && done.invocation.resolution).toBeUndefined();
  }, 20_000);

  it("lets the safe remove tool release a vanished registration and reuse the same slug", async () => {
    const { app, repo, git, join, mcp, run, finish } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const initial = await run(owner, helper, "helper");
    const call = await mcp("helper");
    const created = await call("hive_worktree_create", { slug: "gone" });
    const worktree = created.structuredContent!.worktree as ManagedWorktree;
    await finish(owner, helper, initial);
    await git(repo, ["worktree", "remove", worktree.path]);
    await git(repo, ["branch", "-d", worktree.branch]);
    const next = await run(owner, helper, "helper", "cleanup");
    expect(
      (await call("hive_worktree_remove", { path: worktree.path })).structuredContent,
    ).toMatchObject({ removed: true, branchDeleted: true });
    const headers = {
      authorization: "Bearer test-token",
      "x-hive-room": "general",
      "x-hive-agent-name": "helper",
    };
    expect(
      (await app.inject({ url: `/api/agent/worktree?messageId=${next.id}`, headers })).json(),
    ).toEqual({ worktree: null });
    expect((await call("hive_worktree_create", { slug: "gone" })).structuredContent).toMatchObject({
      reused: false,
    });
  }, 15_000);

  it("resolves several local task bindings together without weakening authorization", async () => {
    const { app, join, mcp, run, finish } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const first = await run(owner, helper, "helper");
    const second = await run(owner, helper, "helper");
    const headers = {
      authorization: "Bearer test-token",
      "x-hive-room": "general",
      "x-hive-agent-name": "helper",
    };
    const payload = { messageIds: [first.id, second.id] };
    const unbound = await app.inject({
      method: "POST",
      url: "/api/agent/worktree",
      headers,
      payload,
    });
    expect(unbound.statusCode).toBe(200);
    expect(unbound.json()).toEqual({ worktrees: { [first.id]: null, [second.id]: null } });
    const call = await mcp("helper");
    const created = await call("hive_worktree_create", { slug: "batch" });
    const worktree = created.structuredContent!.worktree as ManagedWorktree;
    const selected = await app.inject({
      method: "POST",
      url: "/api/agent/worktree",
      headers,
      payload,
    });
    expect(selected.statusCode).toBe(200);
    expect(selected.json().worktrees).toMatchObject({
      [first.id]: { path: worktree.path, agentName: "helper" },
      [second.id]: { path: worktree.path, agentName: "helper" },
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/agent/worktree",
          headers: { ...headers, "x-forwarded-for": "203.0.113.1" },
          payload,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/agent/worktree",
          headers: { ...headers, "x-hive-agent-name": "writer" },
          payload,
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/agent/worktree",
          headers,
          payload: { messageIds: [] },
        })
      ).statusCode,
    ).toBe(400);
    await finish(owner, helper, first);
    expect(
      (await app.inject({ method: "POST", url: "/api/agent/worktree", headers, payload }))
        .statusCode,
    ).toBe(409);
  });

  it("handles a task line whose branch was switched inside its checkout end to end", async () => {
    const { app, git, join, mcp, run, finish } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const headers = {
      authorization: "Bearer test-token",
      "x-hive-room": "general",
      "x-hive-agent-name": "helper",
    };
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json();
    const ownerHeaders = { "x-hive-owner": session.ownerToken };
    const lookup = (messageIds: string[]) =>
      app.inject({ method: "POST", url: "/api/agent/worktree", headers, payload: { messageIds } });
    const inventory = async () =>
      (await app.inject({ url: "/api/local/worktrees/general", headers: ownerHeaders })).json()
        .worktrees[0];
    const repair = (id: string, action: "restore" | "adopt") =>
      app.inject({
        method: "POST",
        url: `/api/local/worktrees/general/items/${id}/repair`,
        headers: ownerHeaders,
        payload: { action },
      });

    // 今晚的现场：建任务线 → Agent 在里面直接 checkout 新分支去做下一件事
    const first = await run(owner, helper, "helper", "slow ops");
    const call = await mcp("helper");
    const created = await call("hive_worktree_create", { slug: "slow-ops" });
    const worktree = created.structuredContent!.worktree as ManagedWorktree;
    await git(worktree.path, ["switch", "-c", "feat/helper-card-tiers"]);

    // 再查绑定的任务：拒绝，错误码和原因都在（Bridge 据此写进卡片）
    const bound = await lookup([first.id]);
    expect(bound.statusCode).toBe(403);
    expect(bound.json()).toMatchObject({ code: "WORKTREE_IDENTITY" });
    expect(bound.json().error).toContain(
      `登记的分支是 ${worktree.branch}，现在却在 feat/helper-card-tiers`,
    );
    await finish(owner, helper, first);

    // 再派新任务：不再卡死，也不静默：worktree 为空并带上说明
    const second = await run(owner, helper, "helper", "card tiers");
    const fresh = await lookup([second.id]);
    expect(fresh.statusCode).toBe(200);
    expect(fresh.json()).toEqual({
      worktrees: { [second.id]: null },
      notices: {
        [second.id]: {
          kind: "focus_dropped",
          path: worktree.path,
          reason: expect.stringContaining("现在却在 feat/helper-card-tiers"),
        },
      },
    });
    const single = await app.inject({
      url: `/api/agent/worktree?messageId=${second.id}`,
      headers,
    });
    expect(single.json()).toEqual({ worktree: null });

    // 复用 slug：拒绝并说明怎么办
    const reused = await call("hive_worktree_create", { slug: "slow-ops" });
    expect(reused.isError).toBe(true);
    expect(reused.content[0]?.text).toContain("slug slow-ops 的任务目录");
    expect(reused.content[0]?.text).toContain("新的 slug");
    await finish(owner, helper, second);

    // 白板标阻塞；列表标换分支；登记的分支早已在 main 里，但清理扫描不碰
    const entry = (
      await app.inject({
        url: "/api/rooms/general/whiteboard",
        headers: { authorization: "Bearer test-token" },
      })
    ).json();
    const boardEntry = (entry.entries ?? entry).find(
      (item: { key: string }) => item.key === `worktree:${worktree.id}`,
    );
    expect(boardEntry).toMatchObject({ slot: "blocked" });
    expect(boardEntry.summary).toContain(
      `分支已被切换：登记 ${worktree.branch}，当前 feat/helper-card-tiers`,
    );
    expect(await inventory()).toMatchObject({
      removable: false,
      branchSwitched: { registered: worktree.branch, current: "feat/helper-card-tiers" },
    });
    await (app as unknown as { runWorktreeCleanup(): Promise<void> }).runWorktreeCleanup();
    expect(owner.events.some((event) => event.type === "worktree.cleanup")).toBe(false);
    expect(existsSync(worktree.path)).toBe(true);

    // 房主操作：要管理权限；有未跟踪文件不能切回；干净后切回，白板恢复，绑定任务能再开工
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/local/worktrees/general/items/${worktree.id}/repair`,
          headers: { authorization: "Bearer test-token" },
          payload: { action: "restore" },
        })
      ).statusCode,
    ).toBe(401);
    writeFileSync(path.join(worktree.path, "draft.txt"), "draft\n");
    const dirty = await repair(worktree.id, "restore");
    expect(dirty.statusCode).toBe(409);
    expect(dirty.json()).toMatchObject({ code: "WORKTREE_DIRTY" });
    rmSync(path.join(worktree.path, "draft.txt"));
    const restored = await repair(worktree.id, "restore");
    expect(restored.statusCode).toBe(200);
    expect(restored.json().worktree.branchSwitched).toBeUndefined();
    expect(await inventory()).not.toHaveProperty("branchSwitched");

    // 再切一次，这次按当前分支重新登记
    await git(worktree.path, ["switch", "-c", "feat/helper-renamed"]);
    const third = await run(owner, helper, "helper", "continue");
    const reuseAfter = await call("hive_worktree_create", { slug: "slow-ops" });
    expect(reuseAfter.isError).toBe(true);
    await finish(owner, helper, third);
    const adopted = await repair(worktree.id, "adopt");
    expect(adopted.statusCode).toBe(200);
    expect(adopted.json().worktree.worktree.branch).toBe("feat/helper-renamed");
    expect((await repair(worktree.id, "adopt")).json()).toMatchObject({
      code: "WORKTREE_NOT_SWITCHED",
    });
    const fourth = await run(owner, helper, "helper", "continue on the renamed line");
    const continued = await call("hive_worktree_create", { slug: "slow-ops" });
    expect(continued.isError).toBeFalsy();
    expect(continued.structuredContent).toMatchObject({
      reused: true,
      worktree: { branch: "feat/helper-renamed", path: worktree.path },
    });
    expect((await lookup([fourth.id])).json().worktrees[fourth.id]).toMatchObject({
      id: worktree.id,
      branch: "feat/helper-renamed",
    });
  }, 30_000);

  it("lets an interrupted turn resume a rebase in its task line, but never cleans the line up mid-rebase (be86c9d8)", async () => {
    const { app, repo, git, join, mcp, run, finish } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const headers = {
      authorization: "Bearer test-token",
      "x-hive-room": "general",
      "x-hive-agent-name": "helper",
    };
    const lookup = (messageIds: string[]) =>
      app.inject({ method: "POST", url: "/api/agent/worktree", headers, payload: { messageIds } });

    const first = await run(owner, helper, "helper", "rebase onto main");
    const call = await mcp("helper");
    const worktree = (await call("hive_worktree_create", { slug: "rebase" })).structuredContent!
      .worktree as ManagedWorktree;
    writeFileSync(path.join(worktree.path, "test.txt"), "task line\n");
    await git(worktree.path, ["commit", "-am", "task line"]);
    writeFileSync(path.join(repo, "test.txt"), "main\n");
    await git(repo, ["commit", "-am", "main moved on"]);
    // 14:01 的现场：变基停在冲突上，解完、git add 了，还没 --continue 时模型连接断了
    expect((await worktreeGit(worktree.path, ["rebase", "main"])).code).not.toBe(0);
    writeFileSync(path.join(worktree.path, "test.txt"), "both\n");
    await git(worktree.path, ["add", "test.txt"]);

    // Bridge 自动继续时重新核对：照常选中这个目录（修之前 403 WORKTREE_IDENTITY「处于 detached HEAD」）
    const resumed = await lookup([first.id]);
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json().worktrees[first.id]).toMatchObject({ id: worktree.id });
    expect(
      (await call("hive_worktree_create", { slug: "rebase" })).structuredContent,
    ).toMatchObject({ reused: true, worktree: { id: worktree.id } });
    expect((await call("hive_worktree_list")).structuredContent?.worktrees).toMatchObject([
      { operation: "rebase", removable: false },
    ]);
    await finish(owner, helper, first);

    // 活结束了、没人占用了，也不清理：手动清理说清原因，后台扫描不出清理批次
    await run(owner, helper, "helper", "clean up");
    const refused = await call("hive_worktree_remove", { path: worktree.path });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("正在变基");
    await (app as unknown as { runWorktreeCleanup(): Promise<void> }).runWorktreeCleanup();
    expect(owner.events.some((event) => event.type === "worktree.cleanup")).toBe(false);
    expect(existsSync(worktree.path)).toBe(true);

    // 变基做完以后一切照旧
    await git(worktree.path, ["-c", "core.editor=true", "rebase", "--continue"]);
    await git(repo, ["merge", "--ff-only", worktree.branch]);
    const removed = await call("hive_worktree_remove", { path: worktree.path });
    expect(removed.isError).toBeFalsy();
    expect(removed.structuredContent).toMatchObject({ removed: true, branchDeleted: true });
  }, 30_000);

  it("reports the room's cleanup setting before workspace selection and after restart", async () => {
    const server = await start();
    const check = async (roomId: string, enabled: boolean, createdAt?: string) => {
      const headers = await ownerSession(server.app);
      for (const suffix of ["", "?notice=1"]) {
        const response = await server.app.inject({
          url: `/api/local/worktrees/${roomId}${suffix}`,
          headers,
        });
        expect(response.statusCode).toBe(200);
        const settings = response.json();
        expect(settings.autoCleanup).toBe(enabled);
        expect(settings.roomCreatedAt).toEqual(createdAt ?? expect.any(String));
        createdAt = settings.roomCreatedAt;
      }
      return createdAt;
    };
    const general = await check("general", true);
    await useManualCleanup(server.app);
    const created = await server.app.inject({
      method: "POST",
      url: "/api/rooms",
      headers: { authorization: "Bearer test-token" },
      payload: { id: "new-room", name: "New room" },
    });
    expect(created.statusCode).toBe(201);
    const joined = created.json().room.createdAt;
    await check("new-room", true, joined);
    await server.restart();
    await check("general", false, general);
    await check("new-room", true, joined);
  });

  it("rejects stale cleanup writes after room deletion or recreation, including a late inventory", async () => {
    const { app, repo } = await start();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 1_000);
    const headers = await ownerSession(app);
    const url = "/api/local/worktrees/dev";
    const token = { authorization: "Bearer test-token" };
    const create = async (workspace?: string) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/rooms",
        headers: token,
        payload: { id: "dev", name: "Dev", workspace },
      });
      expect(response.statusCode).toBe(201);
      return response.json().room.createdAt as string;
    };
    const save = async (autoCleanup: boolean, expectedCreatedAt?: string) =>
      (
        await app.inject({
          method: "PUT",
          url: url + "/settings",
          headers,
          payload: { autoCleanup, expectedCreatedAt },
        })
      ).statusCode;
    const first = await create(repo);
    expect(await save(false, first)).toBe(200);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: url + "/settings",
          headers: token,
          payload: { autoCleanup: true, expectedCreatedAt: first },
        })
      ).statusCode,
    ).toBe(401);
    const other = (
      await app.inject({ url: "/api/local/worktrees/general?notice=1", headers })
    ).json();
    expect(await save(true, other.roomCreatedAt)).toBe(409);
    expect((await app.inject({ url: url + "?notice=1", headers })).json().autoCleanup).toBe(false);

    // 让原房间的 Git 清单晚于删房重建完成，不能把旧清单和新设置拼在一起。
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const list = vi.spyOn(WorktreeManager.prototype, "list").mockImplementationOnce(async () => {
      started();
      await gate;
      return [];
    });
    const pending = app.inject({ url, headers }).then((reply) => reply.statusCode);
    try {
      await ready;
      const deleted = await app.inject({
        method: "POST",
        url: "/api/local/rooms/dev/delete",
        headers,
        payload: { username: "Alice", confirmName: "Dev" },
      });
      expect(deleted.statusCode).toBe(200);
      expect(await save(true, first)).toBe(409);
      expect((await app.inject({ url: url + "?notice=1", headers })).statusCode).toBe(409);
      const second = await create();
      expect(second).not.toBe(first);
      expect(await save(false, first)).toBe(409);
      expect((await app.inject({ url, headers })).json()).toMatchObject({
        roomCreatedAt: second,
        autoCleanup: true,
      });
      expect(await save(false, second)).toBe(200);
      expect(await save(true, first)).toBe(409);
      expect((await app.inject({ url: url + "?notice=1", headers })).json()).toMatchObject({
        roomCreatedAt: second,
        autoCleanup: false,
      });
      expect(await save(true)).toBe(200);
    } finally {
      release();
      list.mockRestore();
    }
    expect(await pending).toBe(409);
  });

  it("requires a new manual worktree preview even when a recreated room uses the same repository", async () => {
    const { app, repo, git, filename } = await start();
    const directory = path.join(path.dirname(repo), "by-hand");
    await git(repo, ["worktree", "add", "-qb", "fix/by-hand", directory]);
    const headers = await ownerSession(app);
    const post = (action: string, payload: object) =>
      app.inject({
        method: "POST",
        url: `/api/local/worktrees/dev/manual${action}`,
        headers,
        payload,
      });
    const db = new HiveDatabase(filename);
    try {
      const room = { id: "dev", workspace: repo };
      const first = db.createRoom(room);
      const list = (roomCreatedAt: string) => post("", { roomCreatedAt, workspace: repo });
      const { context } = (await list(first.createdAt)).json();
      const previous = await post("/preview", { path: directory, context });
      expect(previous.statusCode).toBe(200);
      db.deleteRoomRecords(room.id);
      const second = db.createRoom(room);
      expect(second.createdAt).not.toBe(first.createdAt);
      expect((await list(first.createdAt)).statusCode).toBe(409);
      expect((await post("/preview", { path: directory, context })).statusCode).toBe(409);
      const stale = await post("/remove", previous.json());
      expect(stale.statusCode).toBe(409);
      expect(existsSync(directory)).toBe(true);
      await git(repo, ["show-ref", "--verify", "refs/heads/fix/by-hand"]);
      const next = (await list(second.createdAt)).json();
      const current = await post("/preview", { path: directory, context: next.context });
      expect(current.statusCode).toBe(200);
      expect((await post("/remove", current.json())).json()).toMatchObject({
        removed: true,
        branchDeleted: true,
      });
    } finally {
      db.close();
    }
  });

  it.each([
    "absolute",
    "relative",
    "subdirectory",
    "archived",
    "private",
    "stale",
    "stale private",
    "configuration file",
    "gitfile",
    "gitfile private",
    "gitfile from sibling",
    "commondir",
    "backlink",
    "unrelated",
  ] as const)("protects a sibling room's Git entry before manual removal (%s)", async (kind) => {
    const { app, repo, filename, git } = await start();
    const root = path.dirname(repo);
    const branch = "fix/candidate";
    const work = path.join(root, "candidate");
    const sibling = path.join(root, "sibling");
    const common = path.join(repo, ".git");
    await git(repo, ["worktree", "add", "-qb", branch, work]);
    await git(repo, ["worktree", "add", "--detach", "-q", sibling]);
    const own = async (dir: string) =>
      (await worktreeGit(dir, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
    const targetGit = await own(work);
    const peerGit = await own(sibling);
    await git(repo, ["config", "extensions.worktreeConfig", "true"]);
    await git(repo, ["config", "--worktree", "core.worktree", repo]);
    const set = (value: string) => git(sibling, ["config", "--worktree", "core.worktree", value]);
    await set(sibling);
    const config = path.join(peerGit, "config.worktree");
    const marker = path.join(sibling, ".git");
    const destination = kind.startsWith("gitfile")
      ? peerGit
      : kind === "commondir"
        ? common
        : kind === "configuration file"
          ? root
          : sibling;
    const exit = path.join(kind.endsWith("private") ? targetGit : work, "exit");
    symlinkSync(destination, exit, "junction");
    if (!kind.endsWith("private")) {
      await git(work, ["add", "exit"]);
      await git(work, ["commit", "-qm", "track entry to sibling"]);
    }
    const files = [
      path.join(work, "test.txt"),
      path.join(work, ".git"),
      path.join(targetGit, "gitdir"),
    ];
    const contents = () => files.map((file) => readFileSync(file, "utf8"));
    const original = contents();
    const db = new HiveDatabase(filename);
    const workspace = kind === "subdirectory" ? path.join(sibling, "subdir") : sibling;
    if (workspace !== sibling) mkdirSync(workspace);
    const other = db.createRoom({ id: "other", workspace });
    if (kind === "archived") db.updateRoom("other", { archived: true });
    const fromSibling = kind === "gitfile from sibling";
    const owner = fromSibling ? other : db.getRoom("general")!;
    const list = { workspace: owner.workspace, roomCreatedAt: owner.createdAt };
    db.close();
    const headers = await ownerSession(app);
    const post = (suffix: string, payload: object) =>
      app.inject({
        method: "POST",
        url: `/api/local/worktrees/${owner.id}/manual` + suffix,
        headers,
        payload,
      });
    const before = await post("/preview", {
      path: work,
      context: (await post("", list)).json().context,
    });
    expect(before.statusCode).toBe(200);
    const outside = path.join(root, "alias");
    symlinkSync(destination, outside, "junction");
    const redirect = async (via: string) => {
      if (kind.startsWith("gitfile"))
        writeFileSync(marker, "gitdir: " + path.relative(sibling, via) + "\n");
      else if (kind === "commondir") writeFileSync(path.join(peerGit, "commondir"), via + "\n");
      else if (kind === "backlink")
        writeFileSync(path.join(peerGit, "gitdir"), path.join(via, ".git") + "\n");
      else if (kind === "configuration file") {
        const saved = path.join(root, "settings");
        if (!existsSync(saved)) writeFileSync(saved, readFileSync(config));
        rmSync(config);
        symlinkSync(path.join(via, "settings"), config, "file");
      } else await set(kind === "relative" ? path.relative(peerGit, via) : via);
    };
    const safe = kind === "unrelated";
    await redirect(safe ? outside : exit);
    const check = () => worktreeGit(sibling, ["status", "--porcelain"]);
    expect(await check()).toMatchObject({ code: 0, stdout: "" });
    // 其他房间改变入口只更新占用，原面板还要能刷新出被占用的那一行。
    const current = (
      await post("", kind.startsWith("stale") ? before.json().context : list)
    ).json();
    const fresh = (await post("", { ...current.context, fresh: true })).json();
    const preview = await post("/preview", { path: work, context: current.context });
    const useOld = kind.startsWith("stale") || preview.statusCode !== 200;
    const result = await post("/remove", (useOld ? before : preview).json());
    expect(await check()).toMatchObject({ code: 0, stdout: "" });
    expect((await worktreeGit(repo, ["status", "--porcelain"])).code).toBe(0);
    for (const rows of [current.worktrees, fresh.worktrees])
      expect(rows).toContainEqual(
        expect.objectContaining({
          path: work,
          removable: safe,
          ...(!safe && { blocked: "workspace" }),
        }),
      );
    expect(preview.statusCode).toBe(safe ? 200 : 409);
    expect(result.statusCode).toBe(safe ? 200 : 409);
    if (!safe) {
      expect(contents()).toEqual(original);
      expect((await worktreeGit(repo, ["rev-parse", branch])).stdout.trim()).toBe(
        before.json().headCommit,
      );
      expect(realpathSync.native(exit)).toBe(destination);
      expect(existsSync(config)).toBe(true);
      await redirect(outside);
      const retry = await post("/preview", {
        path: work,
        context: (await post("", list)).json().context,
      });
      expect(retry.statusCode).toBe(200);
      expect((await post("/remove", retry.json())).json()).toMatchObject({
        removed: true,
        branchDeleted: true,
      });
    }
    expect([work, targetGit].map(existsSync)).toEqual([false, false]);
    expect(await check()).toMatchObject({ code: 0, stdout: "" });
    expect(await own(sibling)).toBe(peerGit);
    expect(existsSync(config)).toBe(true);
  });

  it.each([
    "absolute",
    "relative",
    "via/..",
    "config.worktree",
    "alias",
    "gitdir",
    "sibling",
  ] as const)(
    "protects the effective primary checkout route through a manual directory (%s)",
    async (kind) => {
      const { app, repo, filename, git } = await start();
      const root = path.dirname(repo);
      const directory = path.join(root, "work");
      const branch = "fix/by-hand";
      await git(repo, ["worktree", "add", "-qb", branch, directory]);
      const outside = path.join(root, "outside");
      const primary = path.join(outside, "data");
      mkdirSync(primary, { recursive: true });
      writeFileSync(path.join(primary, "test.txt"), "initial\n");
      const exit = path.join(directory, "exit");
      symlinkSync(outside, exit, "junction");
      await git(directory, ["add", "exit"]);
      await git(directory, ["commit", "-qm", "track entry to primary checkout"]);
      const own = (await worktreeGit(directory, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const dot = path.join(directory, ".git");
      const back = path.join(own, "gitdir");
      const files = [path.join(directory, "test.txt"), dot, back];
      const contents = () => files.map((file) => readFileSync(file, "utf8"));
      const original = contents();
      const via = path.join(root, "via");
      const alias = path.join(root, "alias");
      const other = path.join(root, "other");
      mkdirSync(path.join(other, "inner"), { recursive: true });
      mkdirSync(path.join(other, "work"));
      symlinkSync(path.join(other, "inner"), via, "junction");
      symlinkSync(outside, path.join(other, "work", "exit"), "junction");
      symlinkSync(outside, alias, "junction");
      const routed = path.join(exit, "data");
      if (kind === "gitdir") symlinkSync(outside, path.join(own, "exit"), "junction");
      const entry = {
        absolute: routed,
        relative: path.relative(path.join(repo, ".git"), routed),
        "via/..": via + "/../../work/exit/data",
        "config.worktree": routed,
        gitdir: path.join(own, "exit/data"),
        alias: path.join(alias, "data"),
        sibling: via + "/../work/exit/data",
      }[kind];
      const local = kind === "config.worktree";
      if (local) await git(repo, ["config", "extensions.worktreeConfig", "true"]);
      const set = (value: string) =>
        git(repo, ["config", ...(local ? ["--worktree"] : []), "core.worktree", value]);
      await set(kind === "alias" ? entry : primary);
      const headers = await ownerSession(app);
      const post = (suffix: string, payload: object) =>
        app.inject({
          method: "POST",
          url: "/api/local/worktrees/general/manual" + suffix,
          headers,
          payload,
        });
      const db = new HiveDatabase(filename);
      const list = { workspace: repo, roomCreatedAt: db.getRoom("general")!.createdAt };
      db.close();
      const first = (await post("", list)).json();
      expect(first.context.repo).toBe(primary);
      const before = await post("/preview", { path: directory, context: first.context });
      expect(before.statusCode).toBe(200);
      // 终点不变，只改变进入它的路径。别名一例连配置文件都没变。
      if (kind === "alias") {
        rmSync(alias);
        symlinkSync(exit, alias, "junction");
      } else await set(entry);
      const status = () => worktreeGit(repo, ["status", "--porcelain"]);
      expect(await status()).toMatchObject({ code: 0, stdout: "" });
      const poll = await post("", { ...first.context, checkOnly: true });
      const { context, worktrees } = (await post("", list)).json();
      expect(context.repo).toBe(primary);
      const fresh = await post("", { ...context, fresh: true });
      const preview = await post("/preview", { path: directory, context });
      const removal = await post("/remove", (preview.statusCode === 200 ? preview : before).json());
      expect(await status()).toMatchObject({ code: 0, stdout: "" });
      expect(readFileSync(path.join(primary, "test.txt"), "utf8")).toBe("initial\n");
      expect(poll.statusCode).toBe(409);
      const safe = kind === "sibling";
      for (const rows of [worktrees, fresh.json().worktrees])
        expect(rows).toMatchObject([
          { path: directory, removable: safe, ...(!safe && { blocked: "workspace" }) },
        ]);
      expect(preview.statusCode).toBe(safe ? 200 : 409);
      expect(removal.statusCode).toBe(safe ? 200 : 409);
      if (!safe) {
        expect(contents()).toEqual(original);
        expect(realpathSync.native(routed)).toBe(primary);
        expect((await worktreeGit(repo, ["rev-parse", branch])).stdout.trim()).toBe(
          before.json().headCommit,
        );
        await set(primary);
        const current = (await post("", list)).json();
        const retry = await post("/preview", { path: directory, context: current.context });
        expect(retry.statusCode).toBe(200);
        expect((await post("/remove", retry.json())).json()).toMatchObject({
          removed: true,
          branchDeleted: true,
        });
      } else expect(removal.json()).toMatchObject({ removed: true, branchDeleted: true });
      expect([directory, own].map(existsSync)).toEqual([false, false]);
      expect(await status()).toMatchObject({ code: 0, stdout: "" });
      expect(realpathSync.native(path.join(other, "work/exit/data"))).toBe(primary);
    },
  );

  it.each([
    "absolute",
    "relative",
    "via/..",
    "trailing slash",
    "trailing dot",
    "internal",
    "parent",
    "absolute sibling",
    "relative sibling",
    "internal via/..",
  ] as const)("checks the last registered directory before manual removal (%s)", async (kind) => {
    const { app, repo, filename, git } = await start();
    const root = path.dirname(repo);
    const pair = path.join(root, "pair");
    const directory = path.join(pair, "work");
    const branch = "fix/by-hand";
    await git(repo, ["worktree", "add", "-qb", branch, directory]);
    if (kind.startsWith("internal")) {
      symlinkSync(pair, path.join(directory, "exit"), "junction");
      await git(directory, ["add", "exit"]);
      await git(directory, ["commit", "-qm", "track parent link"]);
    }
    const own = (await worktreeGit(directory, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
    const back = path.join(own, "gitdir");
    const dot = path.join(directory, ".git");
    const original = readFileSync(dot, "utf8");
    const headers = await ownerSession(app);
    const post = (suffix: string, payload: object) =>
      app.inject({
        method: "POST",
        url: "/api/local/worktrees/general/manual" + suffix,
        headers,
        payload,
      });
    const db = new HiveDatabase(filename);
    try {
      const list = { workspace: repo, roomCreatedAt: db.getRoom("general")!.createdAt };
      const { context } = (await post("", list)).json();
      const before = await post("/preview", { path: directory, context });
      expect(before.statusCode).toBe(200);
      const alias = path.join(root, "alias");
      const via = path.join(root, "via");
      symlinkSync(directory, alias, "junction");
      const other = path.join(pair, "other");
      const sibling = path.join(other, "work");
      mkdirSync(path.join(other, "inner"), { recursive: true });
      mkdirSync(sibling);
      symlinkSync(pair, path.join(sibling, "exit"), "junction");
      const route = path.join(pair, "route");
      symlinkSync(path.join(other, "inner"), route, "junction");
      symlinkSync(pair, via, "junction");
      const registered = {
        absolute: alias,
        relative: path.relative(own, alias),
        "via/..": via + "/../alias",
        "trailing slash": alias + "/",
        "trailing dot": alias + "/.",
        internal: path.join(directory, "exit", "work"),
        parent: path.join(via, "work"),
        "absolute sibling": route + "/../work/exit/work",
        "relative sibling": path.relative(own, route) + "/../work/exit/work",
        "internal via/..": route + "/../../work/exit/work",
      }[kind];
      writeFileSync(back, registered + "/.git\n");
      const cached = (await post("", context)).json();
      const current = (await post("", { ...context, fresh: true })).json();
      const preview = await post("/preview", { path: directory, context });
      // 如果错误地发了凭据，也要查实际删除结果，不能只断言请求失败。
      const removal = await post("/remove", (preview.statusCode === 200 ? preview : before).json());
      const safe = kind === "parent" || kind.endsWith("sibling");
      expect(realpathSync.native(path.join(sibling, "exit"))).toBe(pair);
      const tip = await worktreeGit(repo, ["branch", "--list", "--format=%(objectname)", branch]);
      expect([path.join(directory, "test.txt"), dot, back, own].map(existsSync)).toEqual(
        Array(4).fill(!safe),
      );
      expect(tip.stdout.trim()).toBe(safe ? "" : before.json().headCommit);
      expect(current.worktrees).toMatchObject([{ path: directory, removable: safe }]);
      expect(cached.worktrees).toMatchObject([{ path: directory, removable: safe }]);
      expect(preview.statusCode).toBe(safe ? 200 : 409);
      expect(removal.statusCode).toBe(safe ? 200 : 409);
      if (safe) expect(removal.json()).toMatchObject({ removed: true, branchDeleted: true });
      else {
        expect(readFileSync(path.join(directory, "test.txt"), "utf8")).toBe("initial\n");
        expect(readFileSync(dot, "utf8")).toBe(original);
        expect(readFileSync(back, "utf8")).toBe(registered + "/.git\n");
        expect((await worktreeGit(repo, ["worktree", "list", "--porcelain"])).stdout).toContain(
          "branch refs/heads/" + branch,
        );
      }
    } finally {
      db.close();
    }
  });

  it("rechecks manual history and the SQLite group with the same room context (#5614)", async () => {
    const { app, repo, filename, git } = await start();
    const directory = path.join(path.dirname(repo), "manual");
    const branch = "fix/by-hand";
    await git(repo, ["worktree", "add", "-qb", branch, directory]);
    await git(repo, ["commit", "--allow-empty", "-m", "main ahead"]);
    writeFileSync(path.join(repo, ".git/info/exclude"), "dist/\n");
    const headers = await ownerSession(app);
    const post = (suffix: string, payload: object) =>
      app.inject({
        method: "POST",
        url: "/api/local/worktrees/general/manual" + suffix,
        headers,
        payload,
      });
    const db = new HiveDatabase(filename);
    try {
      const cache = path.join(directory, "dist/Cache");
      mkdirSync(path.dirname(cache));
      for (const suffix of ["", "-wal", "-shm"])
        writeFileSync(cache + suffix, readFileSync(filename + suffix));
      const files = ["dist/Cache", "dist/Cache-shm", "dist/Cache-wal"];
      const list = { roomCreatedAt: db.getRoom("general")!.createdAt, workspace: repo };
      const { context, worktrees } = (await post("", list)).json();
      expect(context.repo).toBe(repo);
      expect(worktrees).toMatchObject([{ merged: true }]);
      const review = async () => {
        const response = await post("/preview", { path: directory, context });
        expect(response.statusCode).toBe(200);
        const preview = response.json();
        expect(preview.context).toEqual(context);
        expect(preview.leftovers.sensitive).toEqual(files);
        return preview;
      };
      const old = await review();
      const own = (await worktreeGit(directory, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const remove = (confirmation: string) => post("/remove", { path: directory, confirmation });
      const reject = async (confirmation: string) => {
        const before = [
          path.join(directory, ".git"),
          path.join(own, "gitdir"),
          path.join(directory, "test.txt"),
          ...files.map((name) => path.join(directory, name)),
        ].map((file) => [file, readFileSync(file)] as const);
        expect((await remove(confirmation)).statusCode).toBe(409);
        for (const [file, data] of before) expect(readFileSync(file).equals(data)).toBe(true);
        expect((await worktreeGit(repo, ["rev-parse", branch])).stdout.trim()).toBe(old.headCommit);
      };
      const boundary = path.join(repo, ".git/shallow");
      writeFileSync(boundary, (await worktreeGit(repo, ["rev-parse", "main"])).stdout);
      for (const fresh of [false, true])
        expect((await post("", { ...context, fresh })).json().worktrees).toMatchObject([
          { merged: false },
        ]);
      await reject(old.confirmation);
      const shallow = await review();
      expect(shallow).toMatchObject({ merged: false, unverified: true });
      rmSync(boundary);
      expect((await post("", context)).json().worktrees).toMatchObject([{ merged: true }]);
      await reject(shallow.confirmation);
      const full = await review();
      writeFileSync(cache + "-wal", "change", { flag: "a" });
      await reject(full.confirmation);
      const current = await review();
      expect((await remove(current.confirmation)).json()).toMatchObject({
        removed: true,
        branchDeleted: true,
      });
      expect(existsSync(directory)).toBe(false);
      expect(existsSync(own)).toBe(false);
      expect((await worktreeGit(repo, ["branch", "--list", branch])).stdout).toBe("");
    } finally {
      db.close();
    }
  });

  it.each(["archived relative", "archived absolute", "active absolute", "direct", "unrelated"])(
    "resolves broken workspace links for the manual list, preview and removal (%s)",
    async (kind) => {
      const { app, repo, filename, git } = await start();
      const root = path.dirname(repo);
      const directory = path.join(root, "manual");
      const branch = "fix/by-hand";
      await git(repo, ["worktree", "add", "-qb", branch, directory]);
      const headers = await ownerSession(app);
      const post = (suffix: string, payload: object) =>
        app.inject({
          method: "POST",
          url: "/api/local/worktrees/general/manual" + suffix,
          headers,
          payload,
        });
      const db = new HiveDatabase(filename);
      try {
        const list = { roomCreatedAt: db.getRoom("general")!.createdAt, workspace: repo };
        const { context } = (await post("", list)).json();
        const preview = () => post("/preview", { path: directory, context });
        const before = await preview();
        expect(before.statusCode).toBe(200);

        const base = kind === "unrelated" ? root : directory;
        const via = path.join(root, "via");
        const alias = path.join(root, "alias");
        const missing = path.join(base, "missing");
        const workspace = path.join(alias, "folder");
        mkdirSync(path.join(base, "inner"));
        mkdirSync(path.join(missing, "folder"), { recursive: true });
        symlinkSync(path.join(base, "inner"), via, "junction");
        const link = kind.endsWith("relative") ? "via" : via;
        // 保留软链后的 ..，不能在创建测试路径时就消掉。
        symlinkSync(kind === "direct" ? missing : link + "/../missing", alias, "dir");
        expect(realpathSync.native(workspace)).toBe(path.join(missing, "folder"));
        db.createRoom({ id: "other", workspace });
        if (kind !== "active absolute") db.updateRoom("other", { archived: true });
        rmSync(missing, { recursive: true });

        const current = (await post("", { ...context, fresh: true })).json();
        const checked = await preview();
        const removal = await post("/remove", before.json());
        const occupied = kind !== "unrelated";
        expect(current.worktrees).toMatchObject([{ path: directory, removable: !occupied }]);
        expect(current.worktrees[0].blocked).toBe(occupied ? "workspace" : undefined);
        expect(checked.statusCode).toBe(occupied ? 409 : 200);
        expect(removal.statusCode).toBe(occupied ? 409 : 200);
        if (occupied) {
          expect(checked.json().code).toBe("WORKTREE_UNSAFE");
          expect(removal.json().code).toBe("WORKTREE_UNSAFE");
        } else expect(removal.json()).toMatchObject({ removed: true, branchDeleted: true });
        expect(existsSync(directory)).toBe(occupied);
        const tip = await worktreeGit(repo, ["branch", "--list", "--format=%(objectname)", branch]);
        expect(tip.stdout.trim()).toBe(occupied ? before.json().headCommit : "");
      } finally {
        db.close();
      }
    },
  );

  it("rechecks on a manual refresh and ignores older list/cache results still in flight", async () => {
    const server = await start();
    const db = new HiveDatabase(server.filename);
    const manager = new WorktreeManager({ database: db, activeInvocations: () => [] });
    try {
      const agent = db.upsertParticipant({ roomId: "general", username: "helper", type: "agent" });
      const { worktree } = await manager.create(server.repo, agent, "Alice", [], { slug: "fresh" });
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      const status = manager.status.bind(manager);
      const checks = vi.spyOn(manager, "status").mockImplementationOnce(async (...args) => {
        const value = await status(...args);
        started();
        await gate;
        return value;
      });
      const original = manager.list(server.repo);
      try {
        await ready;
        writeFileSync(path.join(worktree.path, "late.txt"), "preserve\n");
        const fresh = manager.list(server.repo, { fresh: true });
        await vi.waitFor(() => expect(checks).toHaveBeenCalledTimes(2));
        expect((await fresh)[0]?.untracked).toBe(true);
        expect((await manager.list(server.repo))[0]?.untracked).toBe(true);
      } finally {
        release();
        await original;
      }
      expect((await manager.list(server.repo))[0]?.untracked).toBe(true);
      expect(checks).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
    }
  });

  it.each(["cleanup", "discard"])(
    "requires the owner to review a legacy checkout again after replacement before %s",
    async (action) => {
      const server = await start();
      const { repo, git } = server;
      const db = new HiveDatabase(server.filename);
      const w = await (async () => {
        try {
          const agent = db.upsertParticipant({
            roomId: "general",
            username: "helper",
            type: "agent",
          });
          const manager = new WorktreeManager({ database: db, activeInvocations: () => [] });
          const { worktree } = await manager.create(repo, agent, "Alice", [], { slug: "legacy" });
          writeFileSync(path.join(worktree.path, "test.txt"), "feature\n");
          await git(worktree.path, ["commit", "-am", "feature"]);
          if (action === "cleanup") await git(repo, ["merge", "--ff-only", worktree.branch]);
          // 升级前的登记既无标记字段，也没有 Git 私有目录里的标记文件。
          db.connection()
            .prepare(
              "UPDATE managed_worktrees SET record = json_remove(record, '$.checkoutMarked') WHERE id = ?",
            )
            .run(worktree.id);
          return worktree;
        } finally {
          db.close();
        }
      })();
      const rebuild = async () => {
        await git(repo, ["worktree", "remove", w.path]);
        await git(repo, ["worktree", "add", w.path, w.branch]);
      };
      await rebuild();
      await server.restart();
      await (server.app as unknown as { runWorktreeCleanup(): Promise<void> }).runWorktreeCleanup();
      const headers = await ownerSession(server.app);
      const url = "/api/local/worktrees/general";
      const list = async (fresh = true) =>
        (await server.app.inject({ url: fresh ? url + "?fresh=1" : url, headers })).json()
          .worktrees[0] as WorktreeStatus;
      const first = await list();
      expect(first.legacyCheckout).toBeTruthy();
      const remove = async (legacyCheckout?: string) => {
        const selection = { headCommit: first.headCommit, legacyCheckout };
        const discardUrl = url + "/items/" + w.id + "/discard";
        const { confirmation } = (await server.app.inject({ url: discardUrl, headers })).json();
        const result = await server.app.inject({
          method: "POST",
          headers,
          url: action === "cleanup" ? url + "/cleanup" : discardUrl,
          payload:
            action === "cleanup"
              ? { items: [{ id: w.id, ...selection }] }
              : { ...selection, confirmation },
        });
        if (action === "cleanup") return result.json().results[0].removed;
        expect([200, 409]).toContain(result.statusCode);
        return result.statusCode === 200;
      };
      await rebuild();
      // 替换前后的分支和提交完全相同。普通轮询也要在缓存到期前撤销旧选择。
      const second = await list(false);
      expect(second.legacyCheckout).toBeTruthy();
      expect(second.legacyCheckout).not.toBe(first.legacyCheckout);
      expect(await remove()).toBe(false);
      expect(await remove(first.legacyCheckout)).toBe(false);
      expect(existsSync(w.path)).toBe(true);
      expect(await remove((await list()).legacyCheckout)).toBe(true);
      expect(existsSync(w.path)).toBe(false);
    },
  );

  it("notifies only the owner, requires owner/device management auth and batch-cleans safely", async () => {
    const { app, repo, git, join, mcp, run, finish } = await start();
    const ownerHeaders = await useManualCleanup(app);
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const task = await run(owner, helper, "helper");
    const call = await mcp("helper");
    const created = await call("hive_worktree_create", { slug: "cleanup" });
    const worktree = created.structuredContent!.worktree as ManagedWorktree;
    // 登记时记下正在处理的消息；分支还停在起点（没有提交）时扫描不当成已合入
    const delivered = await call("hive_board_update", {
      key: "feature",
      slot: "ready",
      summary: "功能做完了，等 review",
      branch: worktree.branch,
    });
    expect(delivered.structuredContent).toMatchObject({
      entry: { slot: "ready", messageId: task.id, messageSeq: task.seq },
    });
    await (app as unknown as { runWorktreeCleanup(): Promise<void> }).runWorktreeCleanup();
    const unchanged = (
      await app.inject({
        url: "/api/rooms/general/whiteboard",
        headers: { authorization: "Bearer test-token" },
      })
    ).json() as { entries: Array<{ key: string; slot: string }> };
    expect(unchanged.entries.find((item) => item.key === "feature")?.slot).toBe("ready");
    writeFileSync(path.join(worktree.path, "test.txt"), "feature\n");
    await git(worktree.path, ["add", "."]);
    await git(worktree.path, ["commit", "-m", "feature"]);
    await git(repo, ["merge", "--ff-only", worktree.branch]);
    await finish(owner, helper, task);
    await (app as unknown as { runWorktreeCleanup(): Promise<void> }).runWorktreeCleanup();
    const board = (
      await app.inject({
        url: "/api/rooms/general/whiteboard",
        headers: { authorization: "Bearer test-token" },
      })
    ).json() as { entries: Array<{ key: string; slot: string; mergedAt?: string }> };
    expect(board.entries.find((item) => item.key === "feature")).toMatchObject({
      slot: "milestone",
      mergedAt: expect.any(String),
    });
    const notice = await owner.next((event) => event.type === "worktree.cleanup");
    expect(notice).toMatchObject({ type: "worktree.cleanup", count: 1, state: "available" });
    if (notice.type !== "worktree.cleanup") throw new Error("Missing cleanup notice");
    expect(helper.events.some((event) => event.type === "worktree.cleanup")).toBe(false);
    const lightweight = await app.inject({
      method: "GET",
      url: "/api/local/worktrees/general?notice=1",
      headers: ownerHeaders,
    });
    expect(lightweight.statusCode).toBe(200);
    expect(lightweight.json()).toMatchObject({
      worktrees: [],
      autoCleanup: false,
      cleanupBatch: { id: notice.batchId, count: 1 },
    });
    const inventory = await app.inject({
      method: "GET",
      url: "/api/local/worktrees/general",
      headers: ownerHeaders,
    });
    expect(inventory.statusCode).toBe(200);
    const item = inventory.json().worktrees[0];
    expect(item).toMatchObject({ removable: true, merged: true, headCommit: expect.any(String) });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/local/worktrees/general/cleanup",
          headers: { authorization: "Bearer test-token" },
          payload: { items: [{ id: worktree.id, headCommit: item.headCommit }] },
        })
      ).statusCode,
    ).toBe(401);
    const cleaned = await app.inject({
      method: "POST",
      url: "/api/local/worktrees/general/cleanup",
      headers: ownerHeaders,
      payload: { items: [{ id: worktree.id, headCommit: item.headCommit }], deleteBranch: true },
    });
    expect(cleaned.statusCode).toBe(200);
    expect(cleaned.json().results).toMatchObject([{ removed: true, branchDeleted: true }]);
    await nextEvent(
      owner,
      "expired cleanup banner",
      (event) =>
        event.type === "worktree.cleanup" &&
        event.state === "expired" &&
        event.batchId === notice.batchId,
    );
    const refreshed = await app.inject({
      url: "/api/local/worktrees/general",
      headers: ownerHeaders,
    });
    expect(refreshed.json().cleanupBatch).toBeNull();
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/local/worktrees/general/batches/${notice.batchId}`,
          headers: ownerHeaders,
        })
      ).statusCode,
    ).toBe(409);
  }, 15_000);

  it("does not let a discard that was already open delete a branch somebody chose to keep since", async () => {
    const { app, join, mcp, run, finish, git } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const task = await run(owner, helper, "helper");
    const worktree = (await (await mcp("helper"))("hive_worktree_create", { slug: "kept" }))
      .structuredContent!.worktree as ManagedWorktree;
    const change = async (name: string) => {
      writeFileSync(path.join(worktree.path, name), `${name}\n`);
      await git(worktree.path, ["add", "."]);
      await git(worktree.path, ["commit", "-m", name]);
    };
    await change("first.txt");
    await finish(owner, helper, task);
    const headers = await useManualCleanup(app);
    const base = "/api/local/worktrees/general";
    const discard = `${base}/items/${worktree.id}/discard`;
    const post = (url: string, payload: object) =>
      app.inject({ method: "POST", url, headers, payload });
    // 乙窗口先打开了清理，甲窗口后来打开丢弃，看到的提交更新
    const seen = (await app.inject({ url: `${base}?fresh=1`, headers })).json().worktrees[0];
    await change("second.txt");
    const preview = (await app.inject({ url: discard, headers })).json();
    expect(preview.total).toBe(2);
    const kept = await post(`${base}/cleanup`, {
      items: [{ id: worktree.id, headCommit: seen.headCommit }],
      deleteBranch: false,
    });
    expect(kept.json().results).toMatchObject([{ removed: false }]);
    const { headCommit, confirmation } = preview;
    const old = await post(discard, { headCommit, confirmation });
    expect(old.statusCode).toBe(409);
    expect(old.json().error).toContain("重新点「丢弃并删除」");
    expect(existsSync(worktree.path)).toBe(true);
    expect((await worktreeGit(worktree.path, ["rev-parse", worktree.branch])).stdout.trim()).toBe(
      headCommit,
    );
    const again = (await app.inject({ url: discard, headers })).json();
    const done = await post(discard, { headCommit, confirmation: again.confirmation });
    expect(done.json()).toMatchObject({ removed: true, branchDeleted: true });
  }, 15_000);

  it("lets only the owner discard an unmerged task line after confirming its commits", async () => {
    const { app, repo, git, join, mcp, run, finish } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const task = await run(owner, helper, "helper");
    const call = await mcp("helper");
    const worktree = (await call("hive_worktree_create", { slug: "rebased" })).structuredContent!
      .worktree as ManagedWorktree;
    writeFileSync(path.join(worktree.path, "test.txt"), "feature\n");
    await git(worktree.path, ["commit", "-am", "feature"]);
    // main 上是变基、解过冲突后的同一份改动：git 认不出已合入
    writeFileSync(path.join(repo, "test.txt"), "feature (rebased)\n");
    await git(repo, ["commit", "-am", "feature (rebased)"]);
    await finish(owner, helper, task);
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json();
    const ownerHeaders = { "x-hive-owner": session.ownerToken };
    const url = `/api/local/worktrees/general/items/${worktree.id}/discard`;
    const item = (
      await app.inject({ url: "/api/local/worktrees/general", headers: ownerHeaders })
    ).json().worktrees[0] as WorktreeStatus;
    expect(item).toMatchObject({ merged: false, removable: false, discardable: true });
    const preview = await app.inject({ url, headers: ownerHeaders });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      headCommit: item.headCommit,
      total: 1,
      commits: [{ hash: item.headCommit, subject: "feature" }],
    });
    // 不是房主：拿房间令牌或什么都不带都不行
    for (const headers of [{ authorization: "Bearer test-token" }, {}]) {
      expect(
        (
          await app.inject({
            method: "POST",
            url,
            headers,
            payload: { headCommit: item.headCommit },
          })
        ).statusCode,
      ).toBe(401);
      expect((await app.inject({ url, headers })).statusCode).toBe(401);
    }
    // 有未提交的改动：不删
    writeFileSync(path.join(worktree.path, "test.txt"), "uncommitted\n");
    const dirty = await app.inject({
      method: "POST",
      url,
      headers: ownerHeaders,
      payload: { headCommit: item.headCommit, confirmation: preview.json().confirmation },
    });
    expect(dirty.statusCode).toBe(409);
    expect(dirty.json().code).toBe("WORKTREE_UNSAFE");
    await git(worktree.path, ["checkout", "--", "test.txt"]);
    // 看完列表后分支又有了新提交：按看到的提交号拒绝
    writeFileSync(path.join(worktree.path, "late.txt"), "late\n");
    await git(worktree.path, ["add", "."]);
    await git(worktree.path, ["commit", "-m", "late"]);
    const stale = await app.inject({
      method: "POST",
      url,
      headers: ownerHeaders,
      payload: { headCommit: item.headCommit, confirmation: preview.json().confirmation },
    });
    expect(stale.statusCode).toBe(409);
    expect(existsSync(worktree.path)).toBe(true);
    const latest = (await app.inject({ url, headers: ownerHeaders })).json();
    expect(latest.total).toBe(2);
    // 升级前打开的页面不带确认凭据：不删，提示重新核对
    const old = await app.inject({
      method: "POST",
      url,
      headers: ownerHeaders,
      payload: { headCommit: latest.headCommit },
    });
    expect(old.statusCode).toBe(409);
    expect(old.json().error).toContain("重新点「丢弃并删除」");
    expect(existsSync(worktree.path)).toBe(true);
    const discarded = await app.inject({
      method: "POST",
      url,
      headers: ownerHeaders,
      payload: { headCommit: latest.headCommit, confirmation: latest.confirmation },
    });
    expect(discarded.statusCode).toBe(200);
    expect(discarded.json()).toMatchObject({
      removed: true,
      branchDeleted: true,
      branch: worktree.branch,
      discarded: [latest.headCommit, item.headCommit],
    });
    expect(existsSync(worktree.path)).toBe(false);
    const branches = await worktreeGit(repo, ["branch", "--list", worktree.branch]);
    expect(branches.stdout.trim()).toBe("");
    expect(
      (await app.inject({ url: "/api/local/worktrees/general", headers: ownerHeaders })).json()
        .worktrees,
    ).toEqual([]);
  }, 15_000);

  it("lets only the owner review leftovers and worktrees Hive did not create, then remove them", async () => {
    const { app, repo, git, join, mcp, run, finish } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const task = await run(owner, helper, "helper");
    const call = await mcp("helper");
    const worktree = (await call("hive_worktree_create", { slug: "logs" })).structuredContent!
      .worktree as ManagedWorktree;
    writeFileSync(path.join(repo, ".git/info/exclude"), "*.log\n");
    writeFileSync(path.join(worktree.path, "dev.log"), "log\n");
    await finish(owner, helper, task);
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json();
    const headers = { "x-hive-owner": session.ownerToken };
    const base = "/api/local/worktrees/general";
    const post = (url: string, payload: object, auth: Record<string, string> = headers) =>
      app.inject({ method: "POST", url: `${base}${url}`, headers: auth, payload });

    const inventory = (await app.inject({ url: `${base}?fresh=1`, headers })).json();
    expect(inventory).not.toHaveProperty("remote");
    expect(inventory.worktrees[0]).toMatchObject({ removable: false, clearable: true });
    const review = await app.inject({ url: `${base}/items/${worktree.id}/leftovers`, headers });
    expect(review.json()).toMatchObject({ leftovers: { files: 1, items: [{ path: "dev.log" }] } });
    const item = { id: worktree.id, headCommit: review.json().headCommit };
    const refused = await post("/cleanup", { items: [item], deleteBranch: false });
    expect(refused.json().results).toMatchObject([{ removed: false }]);
    // 没清成，但「保留分支」记下了。看到了这次选择再确认连分支一起删，才算改主意
    const { keepBranch } = (await app.inject({ url: `${base}?fresh=1`, headers })).json()
      .worktrees[0].worktree;
    expect(keepBranch).toEqual(expect.any(String));
    expect(
      (
        await post("/cleanup", {
          items: [{ ...item, leftovers: review.json().leftovers.confirmation, keepBranch }],
        })
      ).json().results,
    ).toMatchObject([{ removed: true, branchDeleted: true }]);
    expect(existsSync(worktree.path)).toBe(false);

    const manual = path.join(path.dirname(repo), "by-hand");
    await git(repo, ["worktree", "add", "-q", "-b", "fix/by-hand", manual]);
    const list = { roomCreatedAt: inventory.roomCreatedAt, workspace: repo };
    const { worktrees, context } = (await post("/manual", list)).json();
    expect(context).toMatchObject({ ...list, roomId: "general", repo });
    expect(worktrees).toMatchObject([
      { path: manual, branch: "fix/by-hand", merged: true, removable: true },
    ]);
    const preview = (await post("/manual/preview", { path: manual, context })).json();
    expect(preview.context).toEqual(context);
    // 旧页面不带房间和仓库，不能重新拿到确认凭据。
    expect((await app.inject({ url: `${base}/manual`, headers })).statusCode).toBe(409);
    expect((await post("/manual/preview", { path: manual })).statusCode).toBe(409);
    // 房间令牌、访客都看不到也删不了
    for (const auth of [{ authorization: "Bearer test-token" }, {}] as Record<string, string>[]) {
      for (const url of ["/manual", `/items/${worktree.id}/leftovers`])
        expect((await app.inject({ url: `${base}${url}`, headers: auth })).statusCode).toBe(401);
      expect((await post("/manual", list, auth)).statusCode).toBe(401);
      expect((await post("/manual/preview", { path: manual, context }, auth)).statusCode).toBe(401);
      expect((await post("/manual/remove", preview, auth)).statusCode).toBe(401);
    }
    expect((await post("/manual/remove", { path: manual })).statusCode).toBe(400);
    expect((await post("/manual/preview", { path: repo, context })).statusCode).toBe(404);
    const stale = await post("/manual/remove", { path: manual, confirmation: "0".repeat(64) });
    expect(stale.statusCode).toBe(409);
    expect(existsSync(manual)).toBe(true);
    // git 删到一半停下：说清楚原因，不能当成 Server 自己出错
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = path.join(path.dirname(repo), "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\ncase "$*" in *" worktree remove "*) rm '${manual}/test.txt'; echo killed >&2; exit 1; esac\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
    const halfway = await post("/manual/remove", preview);
    vi.unstubAllEnvs();
    expect(halfway.statusCode).toBe(409);
    expect(halfway.json()).toMatchObject({
      code: "WORKTREE_GIT_FAILED",
      error: expect.stringContaining("killed"),
    });
    await git(manual, ["restore", "test.txt"]);
    const removed = await post("/manual/remove", preview);
    expect(removed.json()).toMatchObject({ removed: true, branchDeleted: true });
    expect(existsSync(manual)).toBe(false);
  }, 15_000);

  it("creates, reuses, reports occupancy and removes only after the original task finishes", async () => {
    const { repo, git, join, mcp, run, finish } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const call = await mcp("helper");
    expect((await call("hive_worktree_create", { slug: "feature" })).isError).toBe(true);
    const task = await run(owner, helper, "helper");
    const created = await call("hive_worktree_create", { slug: "feature" });
    expect(created.isError).toBeFalsy();
    expect(created.structuredContent?.requiresWorkspaceApproval).toBe(false);
    const worktree = created.structuredContent!.worktree as ManagedWorktree;
    expect(
      (await call("hive_worktree_create", { slug: "feature" })).structuredContent?.reused,
    ).toBe(true);
    const conflict = await call("hive_board_update", {
      key: "another-claim",
      slot: "in_progress",
      summary: "different entry",
      claim: { repo: worktree.path, branch: worktree.branch },
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.content[0]?.text).toContain(worktree.branch);
    const board = await owner.next(
      (event) =>
        event.type === "whiteboard.updated" && event.entry.key === `worktree:${worktree.id}`,
    );
    expect(board.type === "whiteboard.updated" && board.entry.claim?.branch).toBe(worktree.branch);
    writeFileSync(path.join(worktree.path, "test.txt"), "changed\n");
    await git(worktree.path, ["add", "."]);
    await git(worktree.path, ["commit", "-m", "feature"]);
    await git(repo, ["merge", "--ff-only", worktree.branch]);
    const listed = await call("hive_worktree_list");
    expect(listed.structuredContent?.worktrees).toMatchObject([
      { merged: true, removable: false, activeInvocationIds: expect.any(Array) },
    ]);
    expect((await call("hive_worktree_remove", { path: worktree.path })).isError).toBe(true);
    await finish(owner, helper, task);
    await run(owner, helper, "helper", "clean the merged worktree");
    const removed = await call("hive_worktree_remove", { path: worktree.path });
    expect(removed.isError).toBeFalsy();
    expect(removed.structuredContent).toMatchObject({ removed: true, branchDeleted: true });
  }, 15_000);

  it("counts only the owning agent's follow-up turns as occupying a task line, not work delegated to another agent", async () => {
    const { app, join, mcp, run, finish } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const writer = await join("writer", "agent");
    const call = await mcp("helper");
    const task = await run(owner, helper, "helper");
    const worktree = (await call("hive_worktree_create", { slug: "feature" })).structuredContent!
      .worktree as ManagedWorktree;
    const session = (
      await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json();
    const active = async () =>
      (
        (
          await app.inject({
            url: "/api/local/worktrees/general",
            headers: { "x-hive-owner": session.ownerToken },
          })
        ).json().worktrees as WorktreeStatus[]
      ).find((item) => item.worktree.id === worktree.id)!.activeInvocationIds;
    const delegated = await call("hive_invoke", { agent: "writer", task: "review it" });
    expect(delegated.isError).toBeFalsy();
    const mention = await nextEvent(
      writer,
      "deliver writer",
      (event) => event.type === "agent.mentioned",
    );
    const child = (mention as Extract<ServerEvent, { type: "agent.mentioned" }>).message;
    writer.send({ type: "invocation.report", messageId: child.id, status: "running" });
    await nextEvent(
      owner,
      "writer running",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === child.id &&
        event.invocation.status === "running",
    );
    await finish(owner, helper, task);
    // 上游那一轮已结束，委派给 writer 的调用还在跑：它不用 helper 的任务目录，不算占用
    expect(await active()).toEqual([]);
    await finish(owner, writer, child);
    // writer 做完后回执唤醒 helper 接着做，这一轮是 helper 自己的后续调用，照旧算占用
    const receipt = await nextEvent(
      helper,
      "deliver receipt",
      (event) => event.type === "agent.mentioned",
    );
    const followUp = (receipt as Extract<ServerEvent, { type: "agent.mentioned" }>).message;
    helper.send({ type: "invocation.report", messageId: followUp.id, status: "running" });
    await nextEvent(
      owner,
      "receipt running",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === followUp.id &&
        event.invocation.status === "running",
    );
    const occupying = await active();
    expect(occupying).toHaveLength(1);
    expect(occupying).not.toContain(task.id);
    await finish(owner, helper, followUp);
    expect(await active()).toEqual([]);
  }, 20_000);

  it("rejects readonly, unconfigured and proxied agents and explicitly marks workspace scope", async () => {
    const { app, join, mcp, run } = await start();
    const owner = await join("Alice", "human");
    for (const name of ["reader", "remote", "writer", "helper"]) {
      const peer = await join(name, "agent");
      const task = await run(owner, peer, name);
      const resolved = await app.inject({
        method: "GET",
        url: `/api/agent/worktree?messageId=${task.id}`,
        headers: {
          authorization: "Bearer test-token",
          "x-hive-room": "general",
          "x-hive-agent-name": name,
        },
      });
      expect(resolved.statusCode).toBe(["writer", "helper"].includes(name) ? 200 : 403);
      const call = await mcp(name, name === "helper" ? { "x-forwarded-for": "203.0.113.1" } : {});
      const created = await call("hive_worktree_create", { slug: "feature" });
      if (name === "writer") {
        expect(created.isError).toBeFalsy();
        expect(created.structuredContent?.requiresWorkspaceApproval).toBe(false);
        expect(created.structuredContent?.runtimeHandoff).toContain("new session");
      } else {
        expect(created.isError).toBe(true);
        expect(created.content[0]?.text).toContain("本机房主");
      }
    }
  });

  it("requires a fresh handoff capability after a local agent reconnects", async () => {
    const { app, join, mcp, run, finish } = await start();
    const owner = await join("Alice", "human");
    const writer = await join("writer", "agent");
    const headers = {
      authorization: "Bearer test-token",
      "x-hive-room": "general",
      "x-hive-agent-name": "writer",
    };
    const initial = await run(owner, writer, "writer");
    expect(
      (await app.inject({ url: `/api/agent/worktree?messageId=${initial.id}`, headers }))
        .statusCode,
    ).toBe(200);
    const call = await mcp("writer");
    expect((await call("hive_worktree_create", { slug: "feature" })).isError).toBeFalsy();
    await finish(owner, writer, initial);
    writer.socket.close();
    await nextEvent(
      owner,
      "writer disconnected",
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "writer" &&
        event.participant.status === "offline",
    );
    const reconnected = await join("writer", "agent");
    const next = await run(owner, reconnected, "writer");
    const blocked = await call("hive_worktree_create", { slug: "feature" });
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]?.text).toContain("安全目录交接");
    expect(
      (await app.inject({ url: `/api/agent/worktree?messageId=${next.id}`, headers })).statusCode,
    ).toBe(200);
    expect((await call("hive_worktree_create", { slug: "feature" })).isError).toBeFalsy();
  });

  it("rejects a guest-origin task even when it targets a writable local agent", async () => {
    const { app, join, mcp } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const invite = (
      await app.inject({
        method: "POST",
        url: "/api/rooms/general/invites",
        headers: { authorization: "Bearer test-token" },
        payload: { expiresInMinutes: 60, allowAgents: false },
      })
    ).json() as { token: string };
    const redeemed = (
      await app.inject({
        method: "POST",
        url: "/api/invites/redeem",
        payload: { token: invite.token, username: "Guest" },
      })
    ).json() as { token: string };
    const guest = await join("Guest", "human", redeemed.token);
    guest.send({ type: "message.send", clientMessageId: "guest-work", content: "@helper work" });
    const blocked = await nextEvent(
      owner,
      "guest approval",
      (event) => event.type === "invocation.updated" && event.invocation.status === "blocked",
    );
    if (blocked.type !== "invocation.updated") throw new Error("No guest approval");
    expect(blocked.invocation.blockReason).toBe("guest_approval");
    owner.send({ type: "invocation.retry", invocationId: blocked.invocation.id });
    const mentioned = await nextEvent(
      helper,
      "approved guest delivery",
      (event) => event.type === "agent.mentioned",
    );
    if (mentioned.type !== "agent.mentioned") throw new Error("No task");
    helper.send({ type: "invocation.report", messageId: mentioned.message.id, status: "running" });
    await nextEvent(
      owner,
      "approved guest running",
      (event) => event.type === "invocation.updated" && event.invocation.status === "running",
    );
    const call = await mcp("helper");
    const created = await call("hive_worktree_create", { slug: "feature" });
    expect(created.isError).toBe(true);
    expect(created.content[0]?.text).toContain("房主本人");
    expect((await call("hive_worktree_remove", { path: "/unregistered" })).isError).toBe(true);
    const guestAgent = (
      await app.inject({
        method: "POST",
        url: "/api/guest-agents",
        headers: { authorization: `Bearer ${redeemed.token}` },
        payload: { username: "guest-bot" },
      })
    ).json() as { token: string };
    await join("guest-bot", "agent", guestAgent.token);
    const guestCall = await mcp("guest-bot", { Authorization: `Bearer ${guestAgent.token}` });
    expect((await guestCall("hive_worktree_list")).isError).toBe(true);
    expect((await guestCall("hive_worktree_create", { slug: "feature" })).isError).toBe(true);
  }, 15_000);

  it("lets a guest whose invite allows agents open and remove only their own task workspaces", async () => {
    const { app, repo, git, join, mcp, run, finish } = await start();
    await useManualCleanup(app);
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const call = await mcp("helper");
    // 房主那件活先开一个目录
    const ownerWork = await run(owner, helper, "helper", "owner work");
    const ownerLine = (await call("hive_worktree_create", { slug: "owner-line" }))
      .structuredContent!.worktree as ManagedWorktree;
    await finish(owner, helper, ownerWork);
    const invite = (
      await app.inject({
        method: "POST",
        url: "/api/rooms/general/invites",
        headers: { authorization: "Bearer test-token" },
        payload: { expiresInMinutes: 60, allowAgents: true },
      })
    ).json() as { token: string };
    const redeemed = (
      await app.inject({
        method: "POST",
        url: "/api/invites/redeem",
        payload: { token: invite.token, username: "Guest" },
      })
    ).json() as { token: string };
    const guest = await join("Guest", "human", redeemed.token);
    // 开关打开：访客 @ 房主的 Agent 不用批准，这件活里能开任务目录，归这位访客
    const work = await run(guest, helper, "helper", "guest work", owner);
    const created = await call("hive_worktree_create", { slug: "guest-line" });
    expect(created.isError).toBeFalsy();
    const worktree = created.structuredContent!.worktree as ManagedWorktree;
    expect(worktree.ownerName).toBe("Guest");
    // Bridge 开工前问这一轮在哪个目录做：就是访客这件活开的目录
    const lookup = await app.inject({
      method: "POST",
      url: "/api/agent/worktree",
      headers: {
        authorization: "Bearer test-token",
        "x-hive-room": "general",
        "x-hive-agent-name": "helper",
      },
      payload: { messageIds: [work.id] },
    });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json().worktrees[work.id]).toMatchObject({ id: worktree.id });
    // 房主那件活的目录不能删；只限房主的别的操作照旧不行
    const others = await call("hive_worktree_remove", { path: ownerLine.path });
    expect(others.isError).toBe(true);
    expect(others.content[0]?.text).toContain("只能删自己任务开的目录");
    expect(existsSync(ownerLine.path)).toBe(true);
    const room = await call("hive_room_create", { id: "guest-room", name: "Guest room" });
    expect(room.isError).toBe(true);
    expect(room.content[0]?.text).toContain("房主本人");
    // 合入以后：清理提醒发给房主，访客管不了本机目录、收不到
    writeFileSync(path.join(worktree.path, "test.txt"), "guest\n");
    await git(worktree.path, ["add", "."]);
    await git(worktree.path, ["commit", "-m", "guest"]);
    await git(repo, ["merge", "--ff-only", worktree.branch]);
    await finish(owner, helper, work);
    await (app as unknown as { runWorktreeCleanup(): Promise<void> }).runWorktreeCleanup();
    const notice = await owner.next((event) => event.type === "worktree.cleanup");
    expect(notice).toMatchObject({ type: "worktree.cleanup", count: 1, state: "available" });
    expect(guest.events.some((event) => event.type === "worktree.cleanup")).toBe(false);
    // 访客的下一件活能删自己那个
    await run(guest, helper, "helper", "clean up", owner);
    const removed = await call("hive_worktree_remove", { path: worktree.path });
    expect(removed.isError).toBeFalsy();
    expect(removed.structuredContent).toMatchObject({ removed: true });
    expect(existsSync(ownerLine.path)).toBe(true);
  }, 20_000);

  it("keeps the owner's answer inside the task workspace of a guest whose invite allows agents", async () => {
    const { app, join, mcp, run } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const call = await mcp("helper");
    const guest = await join("Guest", "human", await inviteGuest(app, "Guest", true));
    const trigger = await run(guest, helper, "helper", "guest work", owner);
    const created = await call("hive_worktree_create", { slug: "guest-q" });
    expect(created.isError).toBeFalsy();
    const worktree = created.structuredContent!.worktree as ManagedWorktree;
    const asked = await call("hive_ask_human", { question: "推送吗？", options: ["推送", "先不"] });
    const questionId = asked.structuredContent!.questionMessageId as string;
    helper.send({ type: "invocation.report", messageId: trigger.id, status: "completed" });
    // 房主来回答访客那件活里的提问
    owner.send({
      type: "question.answer",
      clientMessageId: "owner-answer",
      questionMessageId: questionId,
      selected: ["A"],
    });
    const woken = await nextEvent(
      helper,
      "owner answer wakes helper",
      (event) =>
        event.type === "agent.mentioned" && event.message.answer?.questionMessageId === questionId,
    );
    if (woken.type !== "agent.mentioned") throw new Error("No answer wakeup");
    const lookup = await app.inject({
      method: "POST",
      url: "/api/agent/worktree",
      headers: {
        authorization: "Bearer test-token",
        "x-hive-room": "general",
        "x-hive-agent-name": "helper",
      },
      payload: { messageIds: [woken.message.id] },
    });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json().worktrees[woken.message.id]).toMatchObject({ id: worktree.id });
    expect(lookup.json().notices).toBeUndefined();
    helper.send({ type: "invocation.report", messageId: woken.message.id, status: "running" });
    await nextEvent(
      owner,
      "owner answer running",
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === woken.message.id &&
        event.invocation.status === "running",
    );
    expect(
      (await call("hive_worktree_create", { slug: "guest-q" })).structuredContent,
    ).toMatchObject({ reused: true, worktree: { id: worktree.id } });
  }, 15_000);

  it("doesn't count a guest session without an invite (a Feishu group member) as the invite switch", async () => {
    const { app, filename, join, mcp, run } = await start();
    const owner = await join("Alice", "human");
    const helper = await join("helper", "agent");
    const call = await mcp("helper");
    const guest = await join("Member", "human", await inviteGuest(app, "Member", true));
    const work = await run(guest, helper, "helper", "group work", owner);
    // 改成飞书群成员那样的会话：allowAgents 写死为 true，但没有访客身份、也不是凭邀请进来的
    // （群成员只能经机器人说话，没有令牌；这里先用邀请进来发出这件活，再把会话改成那个样子）
    const db = new HiveDatabase(filename);
    db.connection()
      .prepare("UPDATE access_sessions SET identity_id = NULL, invite_id = NULL WHERE username = ?")
      .run("Member");
    db.close();
    const created = await call("hive_worktree_create", { slug: "group-line" });
    expect(created.isError).toBe(true);
    expect(created.content[0]?.text).toContain("房主本人");
    const lookup = await app.inject({
      method: "POST",
      url: "/api/agent/worktree",
      headers: {
        authorization: "Bearer test-token",
        "x-hive-room": "general",
        "x-hive-agent-name": "helper",
      },
      payload: { messageIds: [work.id] },
    });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json().worktrees[work.id]).toBeNull();
  }, 15_000);
});
