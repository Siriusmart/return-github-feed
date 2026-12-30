import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ServerEvent, SlowOperationsResponse } from "@superhive/protocol";
import { buildApp } from "./app.js";
import { HiveDatabase } from "./database.js";
import { createHiveMcpServer, type HiveMcpContext } from "./hive-mcp.js";
import {
  DEFAULT_SLOW_OPS,
  SlowOps,
  gitOperationName,
  slowOps,
  slowOpsSettingsFromEnv,
} from "./slow-ops.js";
import { Peer } from "./test-peer.js";
import { WorktreeManager, worktreeGit } from "./worktrees.js";
import type { AddressInfo } from "node:net";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("slow operation recorder", () => {
  it("records only operations at or over the threshold, newest first, up to capacity", () => {
    const warnings: Array<Record<string, unknown>> = [];
    const recorder = new SlowOps();
    recorder.configure(
      { thresholdMs: 100, requestThresholdMs: 500, capacity: 2 },
      { warn: (object) => warnings.push(object) },
    );
    expect(recorder.record({ kind: "git", name: "git status", durationMs: 99 })).toBe(false);
    expect(recorder.record({ kind: "git", name: "git status", durationMs: 100.4 })).toBe(true);
    // 锁按排队 + 持有合计判断
    expect(
      recorder.record({ kind: "lock", name: "worktrees.lock create", waitMs: 80, durationMs: 30 }),
    ).toBe(true);
    // HTTP 请求用单独的阈值
    expect(recorder.record({ kind: "request", name: "GET /api/rooms", durationMs: 300 })).toBe(
      false,
    );
    expect(recorder.record({ kind: "request", name: "GET /api/rooms", durationMs: 600 })).toBe(
      true,
    );
    const { operations, thresholdMs, requestThresholdMs, capacity } = recorder.list();
    expect({ thresholdMs, requestThresholdMs, capacity }).toEqual({
      thresholdMs: 100,
      requestThresholdMs: 500,
      capacity: 2,
    });
    expect(operations.map((item) => item.name)).toEqual([
      "GET /api/rooms",
      "worktrees.lock create",
    ]);
    expect(operations[1]).toMatchObject({ waitMs: 80, durationMs: 30 });
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toMatchObject({ slowOp: { name: "git status", durationMs: 100 } });
  });

  it("flags very slow operations and long lock waits as alerts and notifies subscribers", () => {
    const recorder = new SlowOps();
    recorder.configure({ thresholdMs: 100, alertMs: 1_000, lockWaitAlertMs: 500 });
    const pushed: string[] = [];
    const stop = recorder.subscribe((item) => pushed.push(`${item.name}:${item.alert ?? false}`));
    recorder.record({ kind: "git", name: "git status", durationMs: 50 });
    recorder.record({ kind: "git", name: "git fetch", durationMs: 999 });
    recorder.record({ kind: "git", name: "git push", durationMs: 1_000 });
    // 等锁单独看：合计没到 1 秒，但等了 600 毫秒
    recorder.record({ kind: "lock", name: "worktrees.lock create", waitMs: 600, durationMs: 10 });
    stop();
    recorder.record({ kind: "git", name: "git gc", durationMs: 2_000 });
    expect(pushed).toEqual(["git fetch:false", "git push:true", "worktrees.lock create:true"]);
    expect(recorder.list()).toMatchObject({ alertMs: 1_000, lockWaitAlertMs: 500 });
    // 订阅方出错不影响记录
    recorder.subscribe(() => {
      throw new Error("socket gone");
    });
    expect(recorder.record({ kind: "git", name: "git gc", durationMs: 2_000 })).toBe(true);
  });

  it("tags nested operations with the enclosing source and records failures", async () => {
    const recorder = new SlowOps();
    recorder.configure({ thresholdMs: 0 });
    await recorder.within({ source: "GET /api/rooms/:roomId/workspace", roomId: "general" }, () =>
      recorder.track("workspace.overviewDetail", {}, async () => {
        recorder.record({ kind: "git", name: "git log", durationMs: 1 });
      }),
    );
    await expect(
      recorder.track("worktrees.list", { repo: "/repo" }, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const [failed, outer, inner] = recorder.list().operations;
    expect(inner).toMatchObject({
      name: "git log",
      source: "workspace.overviewDetail",
      roomId: "general",
    });
    expect(outer).toMatchObject({
      name: "workspace.overviewDetail",
      source: "GET /api/rooms/:roomId/workspace",
      roomId: "general",
    });
    expect(failed).toMatchObject({ name: "worktrees.list", repo: "/repo", failed: true });
    expect(failed!.source).toBeUndefined();
  });

  it("names git calls by subcommand only and reads thresholds from the environment", () => {
    expect(
      gitOperationName(["-c", "core.fsmonitor=false", "-C", "/r", "status", "--porcelain"]),
    ).toBe("git status");
    expect(gitOperationName(["--no-pager", "log", "--format=%H", "feat/secret-branch"])).toBe(
      "git log",
    );
    expect(slowOpsSettingsFromEnv({})).toEqual(DEFAULT_SLOW_OPS);
    expect(
      slowOpsSettingsFromEnv({
        HIVE_SLOW_OP_MS: "1500",
        HIVE_SLOW_REQUEST_MS: "8000",
        HIVE_SLOW_OP_HISTORY: "nope",
        HIVE_SLOW_ALERT_MS: "4000",
        HIVE_SLOW_LOCK_ALERT_MS: "2000",
        HIVE_SLOW_STALL_MS: "300",
        HIVE_SLOW_STALL_ALERT_MS: "3000",
      }),
    ).toEqual({
      ...DEFAULT_SLOW_OPS,
      thresholdMs: 1500,
      requestThresholdMs: 8000,
      alertMs: 4000,
      lockWaitAlertMs: 2000,
      stallThresholdMs: 300,
      stallAlertMs: 3000,
    });
  });

  it("主线程卡顿按自己的阈值记，名字是那段时间跑得最久的同步代码，同时在做的列在 during", async () => {
    const recorder = new SlowOps();
    recorder.configure({ stallThresholdMs: 200, stallAlertMs: 1_000, thresholdMs: 60_000 });
    // 假时钟：真忙等的话机器一忙，短的那段也会被拖长，谁最久就不一定了
    let clock = performance.now();
    const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
    const busy = (ms: number) => {
      clock += ms;
    };
    const since = performance.now();
    // 跨 await 的操作还没做完：卡住时一并列出
    let release!: () => void;
    const tracked = recorder.track(
      "worktrees.list",
      { roomId: "build" },
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    recorder.sync("ws invocation.report", () => busy(30));
    recorder.sync(
      () => "GET /api/local/worktrees/:roomId",
      () => busy(60),
      "build",
    );
    // 太短的同步代码不留记录
    recorder.sync("ws presence.heartbeat", () => busy(5));
    const until = performance.now();
    now.mockRestore();
    expect(recorder.recordStall(since, until, 150)).toBe(false);
    expect(recorder.recordStall(since, until, 400)).toBe(true);
    expect(recorder.recordStall(since, until, 1_200)).toBe(true);
    const [alerted, stall] = recorder.list().operations;
    expect(stall).toMatchObject({
      kind: "stall",
      name: "GET /api/local/worktrees/:roomId",
      durationMs: 400,
      during: ["ws invocation.report", "worktrees.list"],
      roomId: "build",
    });
    expect(stall).not.toHaveProperty("alert");
    expect(stall).not.toHaveProperty("source");
    expect(alerted).toMatchObject({ kind: "stall", alert: true });
    release();
    await tracked;
    // 什么都没认出来：记成 unknown
    const later = performance.now() + 10_000;
    expect(recorder.recordStall(later, later + 500, 500)).toBe(true);
    expect(recorder.list().operations[0]).toMatchObject({ name: "unknown" });
    expect(recorder.list().operations[0]).not.toHaveProperty("during");
  });

  it("定时器晚到就记一次卡顿；停了以后不再记", async () => {
    const recorder = new SlowOps();
    recorder.configure({ stallThresholdMs: 150 });
    const stop = recorder.watchStalls();
    const again = recorder.watchStalls();
    try {
      await sleep(150);
      recorder.sync("ws message.send", () => {
        const until = performance.now() + 400;
        while (performance.now() < until) {
          /* 占住主线程 */
        }
      });
      await sleep(250);
      // 机器忙时定时器本身也可能晚到、多记几条：只认占住主线程的那一次
      const stall = recorder.list().operations.find((item) => item.name === "ws message.send");
      expect(stall).toMatchObject({ kind: "stall" });
      expect(stall!.durationMs).toBeGreaterThanOrEqual(150);
      // 共用一个定时器：两个都停了才停
      stop();
      stop();
      recorder.clear();
      await sleep(150);
      recorder.sync("ws message.send", () => {
        const until = performance.now() + 300;
        while (performance.now() < until) {
          /* 占住主线程 */
        }
      });
      await sleep(250);
      expect(
        recorder.list().operations.filter((item) => item.name === "ws message.send"),
      ).toHaveLength(1);
      again();
      recorder.clear();
      await sleep(150);
      const until = performance.now() + 300;
      while (performance.now() < until) {
        /* 占住主线程 */
      }
      await sleep(250);
      expect(recorder.list().operations).toHaveLength(0);
    } finally {
      stop();
      again();
    }
  });
});

describe("slow operations in the server", () => {
  let root: string;
  let database: HiveDatabase;

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-slow-ops-")));
    database = new HiveDatabase(":memory:");
    slowOps.clear();
  });

  afterEach(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
    slowOps.configure(DEFAULT_SLOW_OPS);
    slowOps.clear();
  });

  it("measures how long the worktree lock was waited for and held", async () => {
    slowOps.configure({ thresholdMs: 60 });
    const manager = new WorktreeManager({ database, activeInvocations: () => [] });
    const serial = (
      manager as unknown as {
        serial: <T>(repo: string, name: string, operation: () => Promise<T>) => Promise<T>;
      }
    ).serial.bind(manager);
    const holder = serial(root, "remove", () => sleep(120));
    const waiter = serial(root, "runtimeWorkspaces", async () => undefined);
    await Promise.all([holder, waiter]);
    const locks = slowOps.list().operations.filter((item) => item.kind === "lock");
    const held = locks.find((item) => item.name === "worktrees.lock remove")!;
    const waited = locks.find((item) => item.name === "worktrees.lock runtimeWorkspaces")!;
    expect(held.durationMs).toBeGreaterThanOrEqual(100);
    expect(held.waitMs).toBeLessThan(50);
    // 排在后面的：等了差不多整段持有时间，自己几乎不占锁
    expect(waited.waitMs).toBeGreaterThanOrEqual(100);
    expect(waited.durationMs).toBeLessThan(50);
    expect(waited.repo).toBe(root);
  });

  it("records git subprocesses without their arguments", async () => {
    slowOps.configure({ thresholdMs: 0 });
    await slowOps.within({ source: "worktrees.list" }, () =>
      worktreeGit(root, ["init", "-b", "secret-branch-name"]),
    );
    const entry = slowOps.list().operations.find((item) => item.kind === "git")!;
    expect(entry).toMatchObject({ name: "git init", repo: root, source: "worktrees.list" });
    expect(JSON.stringify(entry)).not.toContain("secret-branch-name");
  });

  it("times MCP tool calls as requests, except the ones that wait on purpose", async () => {
    slowOps.configure({ thresholdMs: 0, requestThresholdMs: 0 });
    const server = createHiveMcpServer({
      roomId: "general",
      username: "helper",
      listMembers: () => [],
      takeInbox: () => undefined,
      wait: async () => ({ done: true }),
      now: () => Date.now(),
      timeZone: "UTC",
      formatScheduleTime: (iso: string) => iso,
    } as unknown as HiveMcpContext);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "slow-ops-test", version: "0.1.0" });
    await client.connect(clientTransport);
    try {
      await client.callTool({ name: "hive_members_list", arguments: {} });
      await client.callTool({
        name: "hive_wait",
        arguments: { invocationId: "00000000-0000-4000-8000-000000000000" },
      });
      const names = slowOps.list().operations.map((item) => item.name);
      expect(names).toContain("MCP hive_members_list");
      expect(names).not.toContain("MCP hive_wait");
      expect(
        slowOps.list().operations.find((item) => item.name === "MCP hive_members_list"),
      ).toMatchObject({ kind: "request", roomId: "general" });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("records slow HTTP requests by route template and serves them to the local owner only", async () => {
    const lines: string[] = [];
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      slowOps: { thresholdMs: 60_000, requestThresholdMs: 0 },
      logger: { level: "warn", stream: { write: (line: string) => void lines.push(line) } },
      localAgents: {
        cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
        serverUrl: "http://127.0.0.1:8787",
        probe: async () => ({ installed: false, version: null }),
      },
    });
    try {
      await app.inject({
        method: "GET",
        url: "/api/rooms/general/messages?afterSeq=0&secret=hunter2",
        headers: { authorization: "Bearer test-token" },
      });
      const localSecret = (app as unknown as { localSecret: string }).localSecret;
      const { ownerToken } = (
        await app.inject({ url: "/api/local/session", headers: { "x-hive-owner": localSecret } })
      ).json() as {
        ownerToken: string;
      };
      const read = (headers: Record<string, string>, remoteAddress = "127.0.0.1") =>
        app.inject({ method: "GET", url: "/api/local/slow-ops", headers, remoteAddress });
      // 总令牌（Agent 也有）、别的电脑都不行
      expect((await read({ "x-hive-owner": "test-token" })).statusCode).toBe(401);
      expect((await read({ "x-hive-owner": ownerToken }, "10.0.0.9")).statusCode).toBe(403);
      const response = await read({ "x-hive-owner": ownerToken });
      expect(response.statusCode).toBe(200);
      const body = response.json() as SlowOperationsResponse;
      expect(body.requestThresholdMs).toBe(0);
      const request = body.operations.find(
        (item) => item.name === "GET /api/rooms/:roomId/messages",
      );
      expect(request).toMatchObject({ kind: "request", status: 200, roomId: "general" });
      expect(JSON.stringify(body)).not.toContain("hunter2");
      const logged = lines.map((line) => JSON.parse(line) as { msg: string; slowOp?: unknown });
      expect(logged.some((line) => line.msg === "slow operation")).toBe(true);
      expect(lines.join("\n")).not.toContain("hunter2");
    } finally {
      await app.close();
    }
  });
  it("pushes new slow operations over WebSocket to the local owner page only", async () => {
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      // 这条看推送，不看主线程卡顿：机器很忙时测试进程真会卡过 0.5 秒，记成卡顿混进来
      slowOps: { thresholdMs: 100, stallThresholdMs: 59_000 },
    });
    const peers: Peer[] = [];
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const port = (app.server.address() as AddressInfo).port;
      const base = `http://127.0.0.1:${port}`;
      const join = async (
        username: string,
        participantType: "human" | "agent",
        token = "test-token",
        headers?: Record<string, string>,
      ) => {
        const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`, headers);
        peers.push(peer);
        peer.send({
          type: "participant.join",
          username,
          participantType,
          token,
          roomId: "general",
        });
        await peer.next((event) => event.type === "room.snapshot");
        return peer;
      };
      const json = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
      const invite = (await (
        await fetch(`${base}/api/rooms/general/invites`, {
          method: "POST",
          headers: json,
          body: JSON.stringify({ expiresInMinutes: 60, allowAgents: false }),
        })
      ).json()) as { token: string };
      const guestToken = (
        (await (
          await fetch(`${base}/api/invites/redeem`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: invite.token, username: "Guest" }),
          })
        ).json()) as { token: string }
      ).token;

      slowOps.record({ kind: "git", name: "git fetch", durationMs: 200 });
      const owner = await join("Alice", "human", "test-token", {
        "x-hive-owner": (app as unknown as { localSecret: string }).localSecret,
      });
      const agent = await join("helper", "agent");
      const guest = await join("Guest", "human", guestToken);
      // 经过代理或未带本机凭证连进来的不算本机房主
      const proxied = await join("Bob", "human", "test-token", { "x-forwarded-for": "10.0.0.9" });
      const unauthLoopback = await join("Carol", "human", "test-token");
      // 机器很忙时建库、建邀请这些操作本身也可能超过 100 毫秒、混进来：下面只认这里记的几条
      const ours = (event: ServerEvent, name: string) =>
        event.type === "slow-op.recorded" && event.operation.name === name;
      // 连上时先给一份全集（沙箱里没有本机 Agent 管理，也照样给）
      const snapshot = await owner.next((event) => event.type === "slow-op.snapshot");
      expect(snapshot).toMatchObject({ thresholdMs: 100, alertMs: DEFAULT_SLOW_OPS.alertMs });
      expect(
        snapshot.type === "slow-op.snapshot" && snapshot.operations.map((item) => item.name),
      ).toContain("git fetch");

      slowOps.record({ kind: "git", name: "git status", durationMs: 50 });
      slowOps.record({
        kind: "lock",
        name: "worktrees.lock create",
        waitMs: 12_000,
        durationMs: 5,
      });
      const pushed = await owner.next((event) => ours(event, "worktrees.lock create"));
      expect(pushed).toMatchObject({
        type: "slow-op.recorded",
        operation: { name: "worktrees.lock create", waitMs: 12_000, alert: true },
      });
      // 没到阈值的那条不推
      await sleep(100);
      expect(owner.events.some((event) => ours(event, "git status"))).toBe(false);
      for (const peer of [agent, guest, proxied, unauthLoopback]) {
        expect(peer.events.some((event) => event.type.startsWith("slow-op."))).toBe(false);
      }
    } finally {
      for (const peer of peers) peer.socket.close();
      await app.close();
      slowOps.configure(DEFAULT_SLOW_OPS);
      slowOps.clear();
    }
    // 关掉之后不再往已关的连接推
    expect(() =>
      slowOps.record({ kind: "git", name: "git push", durationMs: 60_000 }),
    ).not.toThrow();
  });
});
