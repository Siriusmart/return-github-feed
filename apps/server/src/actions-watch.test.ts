import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serverText } from "@superhive/protocol";
import { ActionsWatches } from "./actions-watch.js";
import { GithubConnections } from "./github-connections.js";
import { HiveDatabase } from "./database.js";
import { parseRunUrl, POLL_MS } from "./github-actions.js";
import type { FetchFn } from "./proxy-fetch.js";

const runUrl = "https://github.com/Org/Repo/actions/runs/123";
const api = "https://api.github.com/repos/Org/Repo/actions/runs/123";
const run = {
  id: 123,
  repository: { id: 456, full_name: "org/repo", private: false },
  run_attempt: 1,
  head_sha: "abcdef0123".repeat(4),
  name: "CI @other\n[link](https://example.com)",
  status: "in_progress",
  conclusion: null,
};
const done = (conclusion: string, attempt = 1) =>
  Response.json({ ...run, run_attempt: attempt, status: "completed", conclusion });

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
  vi.useRealTimers();
});

async function setup(automatic = false) {
  if (automatic) vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const dir = mkdtempSync(path.join(tmpdir(), "hive-actions-"));
  let time = Date.now();
  const fetch = vi.fn<FetchFn>().mockImplementation(async () => Response.json(run));
  const failed = vi.fn();
  const open = () => {
    const db = new HiveDatabase(path.join(dir, "hive.sqlite"));
    const github = new GithubConnections(
      db,
      async () => Response.json(run.repository),
      (ids) => watches.revoke(ids),
    );
    const watches = new ActionsWatches(
      db,
      github,
      fetch,
      automatic ? Date.now : () => time,
      (agent, input) => db.createMessage(agent, input),
      (time) => serverText("schedule.time", { time, timeZone: "UTC" }),
    );
    if (automatic) watches.start(failed);
    return { db, watches, github };
  };
  let state = open();
  const close = () => {
    state.watches.close();
    state.db.close();
  };
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), close);
  const { db } = state;
  const roomId = "general";
  const room = { id: roomId, createdAt: db.getRoom(roomId)!.createdAt };
  const connection = await state.github.connect("org/repo", [room]);
  const grantId = state.github.grantFor(roomId, "org/repo")!.id;
  const requester = db.upsertParticipant({ roomId, username: "Alice", type: "human" });
  const agent = db.upsertParticipant({ roomId, username: "bot", type: "agent" });
  const sessionId = db.createSession(roomId, "CI");
  const origin = (id?: string) =>
    db.createMessage(requester, {
      clientMessageId: id ?? "main",
      content: "watch this",
      ...(id ? { sessionId: id } : {}),
    }).message;
  const task = { requester, agent, parent: origin(sessionId) };
  const main = { ...task, parent: origin() };
  return {
    task,
    main,
    sessionId,
    fetch,
    room,
    connection,
    grantId,
    get github() {
      return state.github;
    },
    regrant() {
      state.github.update(connection.id, []);
      state.github.update(connection.id, [room]);
    },
    failed,
    get db() {
      return state.db;
    },
    holdQuery() {
      let reply!: (r: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        reply = resolve;
      });
      fetch.mockReturnValueOnce(pending);
      return reply;
    },
    get watches() {
      return state.watches;
    },
    create: (minutes = 30) => state.watches.create(() => task, runUrl, minutes),
    messages: (scope = sessionId) =>
      state.db.getMessages(roomId, 0, 100, scope).filter((m) => m.kind === "receipt"),
    restart: () => {
      close();
      state = open();
    },
    tick: (ms = POLL_MS) => {
      time += ms;
      return state.watches.sweep();
    },
  };
}

function failSessionReceipt(db: HiveDatabase) {
  db.connection().exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON messages
    WHEN NEW.session_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'simulated error'); END;`);
  return () => db.connection().exec("DROP TRIGGER fail_receipt");
}

describe("GitHub Actions watches", () => {
  it("rejects non-run URLs, credentials, redirects via path components and unsafe IDs", () => {
    for (const url of [
      runUrl.replace("https", "http"),
      runUrl.replace("github.com", "github.com.evil"),
      runUrl.replace("github.com", "key@github.com"),
      runUrl + "?token=abc",
      runUrl.replace("Repo", ".."),
      runUrl.replace("Repo", "a%2fb"),
      runUrl.replace("123", "9007199254740993"),
      runUrl + "/attempts/0",
    ])
      expect(() => parseRunUrl(url)).toThrow();
  });

  it.each(["success", "failure", "cancelled", "timed_out"])(
    "resumes the pinned attempt, delivering %s once in the original session",
    async (conclusion) => {
      const s = await setup();
      const { watch } = await s.create();
      expect(watch).toMatchObject({
        runId: 123,
        runAttempt: 1,
        repositoryId: 456,
        status: "watching",
      });
      const [url, init] = s.fetch.mock.calls[0]!;
      expect(url).toBe(api);
      expect(init?.redirect).toBe("error");
      expect(Object.keys(init!.headers!).sort()).toEqual(["Accept", "User-Agent"]);
      expect(s.messages()[0]!.content).toContain(watch.deadline);
      expect(s.messages()[0]!.content).toContain("abcdef0");
      expect(s.messages()[0]!.mentions).toEqual([]);
      expect(s.watches.list(s.main)).toEqual([]);
      expect(() => s.watches.cancel(s.main, watch.id)).toThrow();
      s.restart();
      await s.tick(POLL_MS - 1);
      expect(s.fetch).toHaveBeenCalledTimes(1);
      s.fetch.mockResolvedValueOnce(done(conclusion));
      await Promise.all([s.tick(1), s.tick(0)]);
      expect(s.fetch.mock.calls[1]![0]).toBe(api + "/attempts/1");
      s.restart();
      await s.tick();
      expect(s.fetch).toHaveBeenCalledTimes(2);
      expect(s.messages()).toHaveLength(2);
      expect(s.messages()[1]!.content).toContain(runUrl);
      expect(s.messages()[1]!.content).toContain(conclusion);
      expect(s.messages("main")).toEqual([]);
      expect(s.watches.list(s.task)).toEqual([{ ...watch, status: "completed", conclusion }]);
    },
  );

  it("rejects substituted repository IDs and stale results after reauthorization", async () => {
    const s = await setup();
    s.fetch.mockResolvedValueOnce(
      Response.json({ ...run, repository: { ...run.repository, id: 999 } }),
    );
    await expect(s.watches.get(() => s.task, runUrl)).rejects.toThrow("结果未知");
    await s.create();
    const grant = s.github.grantFor(s.room.id, "Org/Repo")!;
    const pending = s.watches.get(() => s.task, runUrl);
    const creating = s.watches.create(() => s.main, runUrl, 30);
    s.github.update(s.connection.id, []);
    s.github.update(s.connection.id, [s.room]);
    expect(s.github.isActive(grant.id)).toBe(false);
    await expect(pending).rejects.toThrow("授权已失效");
    await expect(creating).rejects.toThrow("授权已失效");
    await s.tick();
    expect(s.watches.list(s.task)).toEqual([]);
    expect(s.messages()).toHaveLength(1);
    // 单查和同时发起的登记共用同一次 GitHub 查询。
    expect(s.fetch).toHaveBeenCalledTimes(3);
  });

  it("drops a polling result after disconnect and never resumes the previous grant", async () => {
    const s = await setup();
    await s.create();
    s.fetch.mockResolvedValueOnce(done("success"));
    const sweep = s.tick();
    s.github.update(s.connection.id, null);
    await s.github.connect("org/repo", [s.room]);
    await sweep;
    s.restart();
    await s.tick();
    expect(s.messages()).toHaveLength(1);
    expect(s.fetch).toHaveBeenCalledTimes(2);
    expect(s.watches.list(s.task)).toEqual([]);
  });

  it("shares a first lookup with a one-off query without subscribing its session", async () => {
    const s = await setup();
    const reply = s.holdQuery();
    const progress = s.watches.get(() => s.main, runUrl);
    const registration = s.create();
    reply(Response.json(run));
    expect(await progress).toMatchObject({ runId: 123, runAttempt: 1, status: "in_progress" });
    expect(await registration).toMatchObject({ created: true, watch: { status: "watching" } });
    expect(s.fetch).toHaveBeenCalledOnce();
    s.fetch.mockResolvedValueOnce(done("success"));
    await s.tick();
    expect(s.fetch).toHaveBeenCalledTimes(2);
    expect(s.messages("main")).toEqual([]);
    expect(s.watches.list(s.main)).toEqual([]);
    expect(s.messages().map((m) => m.text?.key)).toEqual(["actions.created", "actions.completed"]);
  });

  it("coalesces duplicate registrations and separates a rerun of the same run", async () => {
    const s = await setup();
    s.fetch
      .mockResolvedValueOnce(done("failure"))
      .mockResolvedValueOnce(done("failure"))
      .mockResolvedValueOnce(done("success", 2));
    const first = await s.create();
    expect(first.watch).toMatchObject({ status: "completed", conclusion: "failure" });
    expect(s.messages().map((m) => m.text?.key)).toEqual(["actions.completed"]);
    s.restart();
    expect(await s.create()).toMatchObject({ created: false, watch: { id: first.watch.id } });
    const second = await s.watches.create(() => s.task, runUrl + "/attempts/2", 30);
    expect(second.watch).toMatchObject({ runAttempt: 2, conclusion: "success" });
    expect(s.fetch.mock.calls[2]![0]).toBe(api + "/attempts/2");
    expect(s.messages().map((m) => m.text?.key)).toEqual([
      "actions.completed",
      "actions.completed",
    ]);
    await s.tick();
    expect(s.fetch).toHaveBeenCalledTimes(3);
  });

  it("shares simultaneous lookups without merging subscriptions or attempts", async () => {
    const s = await setup();
    const reply = s.holdQuery();
    const first = s.create(3);
    const duplicate = s.create();
    const other = s.watches.create(() => s.main, runUrl.toLowerCase(), 30);
    s.fetch.mockResolvedValueOnce(done("success", 2));
    const rerun = s.watches.create(() => s.task, runUrl + "/attempts/2", 30);
    reply(Response.json(run));
    const [a, b, c, d] = await Promise.all([first, duplicate, other, rerun]);
    expect(s.fetch).toHaveBeenCalledTimes(2);
    expect(b).toEqual({ created: false, watch: a.watch });
    expect(c.watch.id).not.toBe(a.watch.id);
    expect(c.watch.deadline).not.toBe(a.watch.deadline);
    expect(d.watch.runAttempt).toBe(2);
    expect(s.messages()).toHaveLength(2);
    expect(s.messages("main")).toHaveLength(1);
  });

  it("uses one pinned lookup for staggered subscriptions even if the first is cancelled mid-query", async () => {
    const s = await setup();
    const { watch } = await s.create(3);
    await s.tick(45_000);
    await s.watches.create(() => s.main, runUrl + "/attempts/1", 30);
    const reply = s.holdQuery();
    const sweep = s.tick(POLL_MS - 45_000);
    s.watches.cancel(s.task, watch.id);
    reply(done("success"));
    await sweep;
    expect(s.messages()[1]!.text?.key).toBe("actions.cancelled");
    expect(s.messages("main")[1]?.text?.key).toBe("actions.completed");
    s.restart();
    await s.tick();
    expect(s.fetch).toHaveBeenCalledTimes(3);
    expect(s.messages("main")).toHaveLength(2);
  });

  function otherRoom(s: Awaited<ReturnType<typeof setup>>) {
    s.db.createRoom({ id: "other" });
    const requester = s.db.upsertParticipant({ roomId: "other", username: "Alice", type: "human" });
    const agent = s.db.upsertParticipant({ roomId: "other", username: "bot", type: "agent" });
    const parent = s.db.createMessage(requester, {
      clientMessageId: "other",
      content: "watch",
    }).message;
    return { requester, agent, parent };
  }

  it("never issues a first query for an unconnected room or repository, and checks repository ID", async () => {
    const s = await setup();
    const other = otherRoom(s);
    await expect(s.watches.create(() => other, runUrl, 30)).rejects.toThrow();
    await expect(
      s.watches.create(() => s.task, runUrl.replace("Repo", "Other"), 30),
    ).rejects.toThrow();
    expect(s.fetch).not.toHaveBeenCalled();
    s.fetch.mockResolvedValueOnce(
      Response.json({ ...run, repository: { ...run.repository, id: 999 } }),
    );
    await expect(s.create()).rejects.toThrow("结果未知");
    expect(s.messages()).toEqual([]);
  });

  it("keeps a shared result for the other room if one grant is revoked in flight", async () => {
    const s = await setup();
    const other = otherRoom(s);
    const second = { id: "other", createdAt: s.db.getRoom("other")!.createdAt };
    s.github.update(s.connection.id, [s.room, second]);
    await s.create();
    await s.watches.create(() => other, runUrl, 30);
    const reply = s.holdQuery();
    const sweep = s.tick();
    s.github.update(s.connection.id, [second]);
    s.github.update(s.connection.id, [second, s.room]);
    reply(done("success"));
    await sweep;
    s.restart();
    await s.tick();
    expect(s.fetch).toHaveBeenCalledTimes(3);
    expect(s.messages()).toHaveLength(1);
    expect(s.watches.list(s.task)).toEqual([]);
    expect(s.watches.list(other)).toMatchObject([{ status: "completed", conclusion: "success" }]);
    expect(
      s.db
        .getMessages("other", 0, 100)
        .filter((m) => m.kind === "receipt")
        .map((m) => m.text?.key),
    ).toEqual(["actions.created", "actions.completed"]);
  });

  it("does not adopt watches from before the connector when the server restarts", async () => {
    const s = await setup(true);
    await s.create();
    s.watches.close();
    // 还原旧版本的跟踪表，保留原消息、跟踪及待查时间。
    s.db.connection().exec(`
      DROP TRIGGER actions_recalled;
      DROP INDEX actions_request;
      ALTER TABLE actions_watches DROP COLUMN request_id;
      ALTER TABLE actions_watches DROP COLUMN grant_id;
    `);
    s.restart();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(s.fetch).toHaveBeenCalledTimes(1);
    expect(s.messages()).toHaveLength(1);
    expect(s.watches.list(s.task)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect((await s.create()).created).toBe(true);
    expect(s.failed).not.toHaveBeenCalled();
  });

  // 连接器只记录最后一条委派，早期跟踪补丁还记录了房主的原话。
  function usePreviousSchema(s: Awaited<ReturnType<typeof setup>>, schema: string) {
    s.watches.close();
    s.db.connection().exec(`
      DROP TRIGGER actions_via_recalled;
      DROP TRIGGER actions_via_deleted;
      DROP INDEX actions_active_via;
      ALTER TABLE actions_watches DROP COLUMN via_ids;
      ALTER TABLE actions_watches DROP COLUMN observed_at;
    `);
    if (schema === "connector")
      s.db.connection().exec(`
      DROP TRIGGER actions_recalled;
      DROP INDEX actions_request;
      ALTER TABLE actions_watches DROP COLUMN request_id;
    `);
  }

  it("restores the owner's request from the connector schema, but not a mismatched grant", async () => {
    const s = await setup(true);
    const { watch } = await s.create();
    const other = otherRoom(s);
    const second = { id: "other", createdAt: s.db.getRoom("other")!.createdAt };
    s.github.update(s.connection.id, [s.room, second]);
    const misplaced = await s.watches.create(() => other, runUrl, 30);
    s.db
      .connection()
      .prepare("UPDATE actions_watches SET grant_id=? WHERE id=?")
      .run(s.grantId, misplaced.watch.id);
    usePreviousSchema(s, "connector");
    s.restart();
    expect(s.watches.list(s.task)).toEqual([watch]);
    expect(s.watches.list(other)).toEqual([]);
    s.fetch.mockResolvedValueOnce(done("success"));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    s.restart();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(s.fetch).toHaveBeenCalledTimes(3);
    expect(s.messages().map((m) => m.text?.key)).toEqual(["actions.created", "actions.completed"]);
    expect(s.db.getMessages("other", 0, 100).filter((m) => m.kind === "receipt")).toHaveLength(1);
    expect(s.failed).not.toHaveBeenCalled();
  });

  describe.each(["connector", "watch"])("migrating the %s schema", (schema) => {
    it.each(["intact", "broken", "recalled", "deleted", "retry"])(
      "checks intermediate delegations across a schema upgrade and restart (%s)",
      async (change) => {
        const s = await setup(true);
        const { agent, parent } = s.task;
        const participant = (username: string) =>
          s.db.upsertParticipant({ roomId: "general", username, type: "agent" });
        const helper = participant("helper");
        const worker = participant("worker");
        const root = s.db.createInvocation({ message: parent, agent: helper, status: "queued" });
        const delegate = (
          sender: typeof agent,
          target: typeof agent,
          parentInvocationId: string,
        ) => {
          const { message } = s.db.createMessage(sender, {
            clientMessageId: target.id,
            content: "delegate",
            sessionId: s.sessionId,
          });
          return s.db.createInvocation({
            message,
            agent: target,
            status: "queued",
            parentInvocationId,
          }).invocation;
        };
        const middle = delegate(helper, worker, root.invocation.id);
        const last = delegate(worker, agent, middle.id);
        const task = { ...s.task, parent: s.db.getMessage(last.messageId)! };
        await s.watches.create(() => task, runUrl, 3);
        usePreviousSchema(s, schema);
        if (change === "broken")
          s.db.connection().prepare("DELETE FROM invocations WHERE id=?").run(middle.id);
        s.restart();
        expect(s.watches.list(task)).toHaveLength(change === "broken" ? 0 : 1);
        s.fetch.mockResolvedValueOnce(done("success"));
        if (change === "retry") {
          const restore = failSessionReceipt(s.db);
          await vi.advanceTimersByTimeAsync(POLL_MS);
          expect(s.failed).toHaveBeenCalledOnce();
          restore();
        }
        if (change === "recalled" || change === "retry")
          s.db.deleteMessage(helper, middle.messageId);
        if (change === "deleted")
          s.db.connection().prepare("DELETE FROM messages WHERE id=?").run(middle.messageId);
        expect(s.db.connection().prepare("SELECT id FROM actions_watches").all()).toHaveLength(
          change === "intact" ? 1 : 0,
        );
        s.restart();
        await vi.advanceTimersByTimeAsync(200_000);
        expect(s.fetch).toHaveBeenCalledTimes(change === "intact" || change === "retry" ? 2 : 1);
        expect(s.messages().map((m) => m.text?.key)).toEqual(
          change === "intact" ? ["actions.created", "actions.completed"] : ["actions.created"],
        );
      },
    );
  });

  it("stops an in-flight registration immediately on the connector's revocation callback", async () => {
    const s = await setup();
    const reply = s.holdQuery();
    const registration = s.create();
    s.watches.revoke([s.grantId]);
    reply(done("success"));
    await expect(registration).rejects.toThrow("已失效");
    expect(s.messages()).toEqual([]);
  });

  it.each(["recall", "regrant", "remove"] as const)(
    "rejects an in-flight registration after %s",
    async (change) => {
      const s = await setup();
      const reply = s.holdQuery();
      const registration = s.create();
      if (change === "recall") s.db.deleteMessage(s.task.requester, s.task.parent.id);
      if (change === "regrant") s.regrant();
      if (change === "remove") s.db.setRoomBlocked(s.task.agent, true);
      reply(done("success"));
      await expect(registration).rejects.toThrow();
      expect(s.messages()).toHaveLength(0);
      expect(s.watches.list(s.task)).toEqual([]);
    },
  );

  it.each(["recall", "regrant", "remove", "hide"] as const)(
    "drops late checks after %s even across a restart",
    async (change) => {
      const s = await setup();
      await s.create();
      const reply = s.holdQuery();
      const sweep = s.tick();
      if (change === "recall") s.db.deleteMessage(s.task.requester, s.task.parent.id);
      if (change === "regrant") s.regrant();
      if (change === "remove") {
        s.db.setRoomBlocked(s.task.agent, true);
        s.db.setRoomBlocked(s.db.getParticipant(s.task.agent.id)!, false);
      }
      if (change === "hide") s.db.hideParticipant(s.task.agent.id);
      reply(done("success"));
      await sweep;
      s.restart();
      await s.tick();
      expect(s.messages()).toHaveLength(1);
      expect(s.watches.list(s.task)).toEqual([]);
      expect(s.fetch).toHaveBeenCalledTimes(2);
    },
  );

  it("removes only the recalled origin immediately, even when no poll is due", async () => {
    const s = await setup();
    await s.create();
    await s.watches.create(() => s.main, runUrl, 30);
    s.db.deleteMessage(s.task.requester, s.task.parent.id);
    expect(s.db.connection().prepare("SELECT origin_id FROM actions_watches").all()).toEqual([
      { origin_id: s.main.parent.id },
    ]);
    await expect(s.create()).rejects.toThrow();
    s.restart();
    s.fetch.mockResolvedValueOnce(done("success"));
    await s.tick();
    expect(s.messages()).toHaveLength(1);
    expect(s.messages("main")[1]!.text?.key).toBe("actions.completed");
    expect(s.fetch).toHaveBeenCalledTimes(3);
  });

  it("revalidates a persisted grant before querying or accepting a cancellation", async () => {
    const s = await setup();
    const { watch } = await s.create();
    s.regrant();
    s.restart();
    expect(() => s.watches.cancel(s.task, watch.id)).toThrow();
    await s.tick();
    expect(s.fetch).toHaveBeenCalledTimes(1);
    expect(s.messages()).toHaveLength(1);
    const fresh = await s.create();
    expect(fresh.created).toBe(true);
    expect(fresh.watch.id).not.toBe(watch.id);
    expect(s.watches.list(s.task)).toEqual([fresh.watch]);
  });

  it.each(["reset", "retry-after"] as const)(
    "wakes at second 175 before a 180-second deadline with only the watch timer (%s)",
    async (limit) => {
      const s = await setup(true);
      vi.setSystemTime(Math.floor(Date.now() / 1000) * 1000);
      if (limit === "reset") {
        s.fetch.mockResolvedValueOnce(
          Response.json(run, {
            headers: {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(Date.now() / 1000 + 175),
            },
          }),
        );
      }
      await s.create(3);
      if (limit === "retry-after") {
        s.fetch.mockResolvedValueOnce(
          new Response(null, { status: 429, headers: { "retry-after": "55" } }),
        );
      }
      await vi.advanceTimersByTimeAsync(POLL_MS);
      const before = limit === "reset" ? 1 : 2;
      expect(s.fetch).toHaveBeenCalledTimes(before);
      s.restart();
      s.fetch.mockResolvedValueOnce(done("success"));
      await vi.advanceTimersByTimeAsync(54_999);
      expect(s.fetch).toHaveBeenCalledTimes(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(s.fetch).toHaveBeenCalledTimes(before + 1);
      expect(s.messages()[1]?.text?.key).toBe("actions.completed");
      expect(vi.getTimerCount()).toBe(0);
      s.restart();
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(s.messages()).toHaveLength(2);
      expect(s.failed).not.toHaveBeenCalled();
    },
  );

  it("expires one subscription while the shared request is in flight without overlapping queries", async () => {
    const s = await setup(true);
    await s.create(3);
    await s.watches.create(() => s.main, runUrl, 30);
    const reply = s.holdQuery();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(s.fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.messages()[1]?.text?.key).toBe("actions.timeout");
    expect(s.messages("main")).toHaveLength(1);
    expect(s.fetch).toHaveBeenCalledTimes(3);
    reply(done("success"));
    await vi.advanceTimersByTimeAsync(1);
    expect(s.messages()).toHaveLength(2);
    expect(s.messages("main")[1]?.text?.key).toBe("actions.completed");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps independent deadlines while all requests are blocked", async () => {
    const s = await setup(true);
    await s.create(3);
    await s.watches.create(() => s.main, runUrl, 30);
    s.fetch.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { "retry-after": "300" } }),
    );
    await vi.advanceTimersByTimeAsync(180_000);
    expect(s.messages()[1]?.text?.key).toBe("actions.timeout");
    expect(s.messages("main")).toHaveLength(1);
    expect(s.fetch).toHaveBeenCalledTimes(3);
    s.fetch.mockResolvedValueOnce(done("failure"));
    await vi.advanceTimersByTimeAsync(240_000);
    expect(s.fetch).toHaveBeenCalledTimes(4);
    expect(s.messages("main")[1]?.content).toContain("failure");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("polls the most urgent run first when several runs become eligible at the same reset", async () => {
    const s = await setup(true);
    await s.create(30);
    s.fetch.mockResolvedValueOnce(
      Response.json({ ...run, run_attempt: 2 }, { headers: { "retry-after": "175" } }),
    );
    await s.watches.create(() => s.main, runUrl + "/attempts/2", 3);
    let reply!: (r: Response) => void;
    const slow = new Promise<Response>((resolve) => {
      reply = resolve;
    });
    s.fetch.mockImplementation(async (url) =>
      url.endsWith("/attempts/1") ? slow : done("success", 2),
    );
    await vi.advanceTimersByTimeAsync(181_000);
    reply(done("success"));
    await vi.advanceTimersByTimeAsync(1);
    expect(s.messages("main")[1]?.text?.key).toBe("actions.completed");
    expect(s.messages()[1]?.text?.key).toBe("actions.completed");
    expect(s.fetch).toHaveBeenCalledTimes(4);
  });

  it("does not let a failed timeout receipt push another subscription past its quota window", async () => {
    const s = await setup(true);
    await s.create(3);
    await vi.advanceTimersByTimeAsync(3_000);
    s.fetch.mockResolvedValueOnce(Response.json(run, { headers: { "retry-after": "179" } }));
    await s.watches.create(() => s.main, runUrl, 3);
    s.db.connection().exec(`CREATE TRIGGER fail_timeout BEFORE INSERT ON messages
      WHEN NEW.session_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'simulated error'); END;`);
    s.fetch.mockResolvedValueOnce(done("success"));
    await vi.advanceTimersByTimeAsync(179_000);
    expect(s.messages("main")[1]?.text?.key).toBe("actions.completed");
    expect(s.failed).toHaveBeenCalledTimes(1);
    s.db.connection().exec("DROP TRIGGER fail_timeout");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.messages()[1]?.text?.key).toBe("actions.timeout");
    expect(s.fetch).toHaveBeenCalledTimes(3);
  });

  it("stops the last timer on cancellation, grant revocation or close", async () => {
    const s = await setup(true);
    const { watch } = await s.create();
    expect(vi.getTimerCount()).toBe(1);
    s.watches.cancel(s.task, watch.id);
    expect(vi.getTimerCount()).toBe(0);
    await s.watches.create(() => s.main, runUrl, 30);
    s.github.update(s.connection.id, []);
    expect(vi.getTimerCount()).toBe(0);
    expect(s.messages("main")).toHaveLength(1);
    s.github.update(s.connection.id, [s.room]);
    await s.create();
    expect(vi.getTimerCount()).toBe(1);
    s.watches.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not reuse a revoked in-flight query under a new grant", async () => {
    const s = await setup(true);
    const reply = s.holdQuery();
    const first = s.create();
    s.regrant();
    s.fetch.mockResolvedValueOnce(done("success"));
    const fresh = s.create();
    reply(done("failure"));
    await expect(first).rejects.toThrow();
    expect((await fresh).watch.conclusion).toBe("success");
    expect(s.fetch).toHaveBeenCalledTimes(2);
    expect(s.messages()).toHaveLength(1);
    expect(s.messages()[0]?.content).toContain("success");
  });

  it("does not duplicate a terminal receipt when a registration races a poll", async () => {
    const s = await setup(true);
    const { watch } = await s.create();
    const reply = s.holdQuery();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    s.fetch.mockResolvedValueOnce(done("success"));
    const repeated = await s.create();
    expect(repeated).toMatchObject({
      created: false,
      watch: { id: watch.id, status: "completed" },
    });
    reply(Response.json(run));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    s.restart();
    const explicit = await s.watches.create(() => s.task, runUrl + "/attempts/1", 30);
    expect(explicit.watch).toEqual(repeated.watch);
    expect(s.fetch).toHaveBeenCalledTimes(4);
    expect(s.messages().map((m) => m.text?.key)).toEqual(["actions.created", "actions.completed"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["registration", 179_999, "completed"],
    ["poll", 179_999, "completed"],
    ["registration", 180_000, "timeout"],
    ["poll", 180_001, "timeout"],
  ] as const)(
    "shares the observation time with a %s at %i ms (earlier watch %s)",
    async (mode, at, expected) => {
      const s = await setup(true);
      const start = Date.now();
      await s.create(3);
      vi.setSystemTime(start + 1_000);
      await s.watches.create(() => s.main, runUrl, 3);

      // 手动控制复查顺序。较晚截止的订阅先重复登记，另一条复用同一个锁定尝试的查询。
      vi.setSystemTime(start + 175_000);
      const reply = s.holdQuery();
      const pinned = runUrl + "/attempts/1";
      const later = s.watches.create(() => s.main, pinned, 3);
      vi.setSystemTime(start + 175_150);
      const earlier =
        mode === "poll" ? s.watches.sweep() : s.watches.create(() => s.task, pinned, 3);
      expect(s.fetch).toHaveBeenCalledTimes(3);

      const write = s.db.createMessage.bind(s.db);
      vi.spyOn(s.db, "createMessage").mockImplementationOnce((...args) => {
        const posted = write(...args);
        vi.setSystemTime(Date.now() + 5);
        return posted;
      });
      vi.setSystemTime(start + at);
      reply(done("success"));
      const [laterResult, earlierResult] = await Promise.all([later, earlier]);
      expect(laterResult).toMatchObject({ created: false, watch: { status: "completed" } });
      if (mode === "registration") {
        expect(earlierResult).toMatchObject({ created: false, watch: { status: expected } });
      }
      expect(s.messages("main").map((m) => m.text?.key)).toEqual([
        "actions.created",
        "actions.completed",
      ]);
      expect(s.messages().map((m) => m.text?.key)).toEqual([
        "actions.created",
        "actions." + expected,
      ]);
      const seen = s.db
        .connection()
        .prepare("SELECT observed_at FROM actions_watches WHERE scope=?");
      expect(seen.get("main")).toEqual({ observed_at: start + at });
      expect(seen.get(s.sessionId)).toEqual({
        observed_at: expected === "completed" ? start + at : null,
      });
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("keeps the first confirmed result when a repeated registration races a slower poll and delivery fails twice", async () => {
    const s = await setup(true);
    await s.create(3);
    const reply = s.holdQuery();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    const restore = failSessionReceipt(s.db);
    s.fetch.mockResolvedValueOnce(done("success"));
    await expect(s.create()).rejects.toThrow("simulated error");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.failed).toHaveBeenCalledOnce();
    restore();
    reply(done("failure"));
    await vi.advanceTimersByTimeAsync(65_000);
    expect(s.messages()).toHaveLength(2);
    expect(s.messages()[1]?.content).toContain("success");
    expect(s.fetch).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { at: 174, restart: false, limit: false },
    { at: 175, restart: false, limit: false },
    { at: 179, restart: false, limit: false },
    { at: 175, restart: true, limit: false },
    { at: 120, restart: false, limit: true },
    { at: 175, restart: true, limit: true },
  ])(
    "replays the result observed at $at seconds (restart=$restart, limit=$limit)",
    async ({ at, restart, limit }) => {
      const s = await setup(true);
      s.fetch.mockResolvedValueOnce(Response.json(run, { headers: { "retry-after": String(at) } }));
      await s.create(3);
      const restore = failSessionReceipt(s.db);
      const conclusion = limit ? "failure" : "success";
      const result = done(conclusion);
      if (limit) result.headers.set("retry-after", "500");
      s.fetch.mockResolvedValueOnce(result);
      await vi.advanceTimersByTimeAsync(at * 1000 + 1);
      expect(s.failed).toHaveBeenCalledOnce();
      expect(s.messages()).toHaveLength(1);
      restore();
      if (restart) {
        s.watches.close();
        await vi.advanceTimersByTimeAsync((181 - at) * 1000);
        s.restart();
      } else {
        await vi.advanceTimersByTimeAsync(4_999);
      }
      expect(s.messages().map((m) => m.text?.key)).toEqual([
        "actions.created",
        "actions.completed",
      ]);
      expect(s.messages()[1]!.content).toContain(conclusion);
      expect(s.watches.list(s.task)[0]).toMatchObject({ status: "completed", conclusion });
      s.restart();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(s.messages()).toHaveLength(2);
      expect(s.fetch).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["cancel", "recall", "regrant", "revoke", "remove"])(
    "discards an undelivered result on %s, including after a restart",
    async (action) => {
      const s = await setup(true);
      const { watch } = await s.create(3);
      const restore = failSessionReceipt(s.db);
      s.fetch.mockResolvedValueOnce(done("success"));
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(s.failed).toHaveBeenCalledOnce();
      restore();
      if (action === "cancel") {
        expect(s.watches.cancel(s.task, watch.id).conclusion).toBeUndefined();
      }
      if (action === "recall") s.db.deleteMessage(s.task.requester, s.task.parent.id);
      if (action === "regrant") s.regrant();
      if (action === "revoke") s.watches.revoke([s.grantId]);
      if (action === "remove") s.db.setRoomBlocked(s.task.agent, true);
      s.restart();
      await vi.advanceTimersByTimeAsync(200_000);
      expect(s.messages().map((m) => m.text?.key)).toEqual(
        action === "cancel" ? ["actions.created", "actions.cancelled"] : ["actions.created"],
      );
      expect(s.fetch).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("retries a rolled-back receipt without spinning or delaying a second subscriber", async () => {
    const s = await setup(true);
    await s.create(3);
    await vi.advanceTimersByTimeAsync(1_000);
    s.fetch.mockResolvedValueOnce(Response.json(run, { headers: { "retry-after": "174" } }));
    await s.watches.create(() => s.main, runUrl, 3);
    const restore = failSessionReceipt(s.db);
    s.fetch.mockResolvedValueOnce(done("success"));
    await vi.advanceTimersByTimeAsync(174_001);
    expect(s.failed).toHaveBeenCalledTimes(1);
    expect(s.messages()).toHaveLength(1);
    expect(s.messages("main")).toHaveLength(2);
    restore();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(s.messages()).toHaveLength(2);
    expect(s.messages("main")).toHaveLength(2);
    expect(s.messages()[1]?.content).toContain("success");
    expect(s.messages("main")[1]?.content).toContain("success");
    expect(s.fetch).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("commits a new completed watch and its only receipt together", async () => {
    const s = await setup();
    s.fetch.mockImplementation(async () => done("success"));
    s.db.connection().exec(`CREATE TRIGGER fail_watch BEFORE INSERT ON actions_watches
        BEGIN SELECT RAISE(ABORT, 'simulated error'); END;`);
    await expect(s.create()).rejects.toThrow("simulated error");
    expect(s.messages()).toEqual([]);
    expect(s.watches.list(s.task)).toEqual([]);
    s.db.connection().exec("DROP TRIGGER fail_watch");
    const { watch } = await s.create();
    expect(s.watches.list(s.task)).toEqual([watch]);
    expect(s.messages().map((m) => m.text?.key)).toEqual(["actions.completed"]);
  });

  it("reports a plain 403 as unavailable without delaying other watches or leaking the body", async () => {
    const s = await setup();
    await s.create();
    s.fetch.mockResolvedValueOnce(Response.json({ ...run, run_attempt: 2 }));
    await s.watches.create(() => s.main, runUrl + "/attempts/2", 30);
    s.fetch.mockImplementation(async (url) =>
      url.endsWith("/attempts/1")
        ? Response.json(
            { message: "Repository access blocked. Secret detail" },
            { status: 403, headers: { "x-ratelimit-remaining": "17" } },
          )
        : done("success", 2),
    );
    await s.tick();
    expect(s.watches.list(s.task)[0]!.status).toBe("unavailable");
    expect(s.messages()[1]!.content).toContain("无法公开访问");
    expect(s.messages()[1]!.content).not.toContain("Secret detail");
    expect(s.watches.list(s.main)[0]).toMatchObject({ status: "completed", conclusion: "success" });
    s.restart();
    await s.tick();
    expect(s.fetch).toHaveBeenCalledTimes(4);
    s.fetch.mockResolvedValueOnce(new Response("Secret detail", { status: 403 }));
    await expect(s.create()).rejects.toThrow("无法公开访问");
    expect(s.fetch).toHaveBeenCalledTimes(5);
  });

  it.each([
    { message: "You have exceeded a secondary rate limit.", seconds: 0 },
    { message: "API rate limit exceeded for this address", seconds: 0 },
    { message: "Too many requests", seconds: 480 },
  ])(
    "backs off a rate-limited 403 ($message) even with quota left",
    async ({ message, seconds }) => {
      const s = await setup();
      await s.create();
      s.fetch.mockResolvedValueOnce(
        Response.json(
          { message },
          {
            status: 403,
            headers: {
              "x-ratelimit-remaining": "23",
              ...(seconds ? { "retry-after": String(seconds) } : {}),
            },
          },
        ),
      );
      await s.tick();
      expect(s.messages()).toHaveLength(1);
      s.restart();
      await s.tick(Math.max(POLL_MS, seconds * 1000) - 1);
      await expect(s.create()).rejects.toThrow("限流");
      expect(s.fetch).toHaveBeenCalledTimes(2);
      s.fetch.mockResolvedValueOnce(done("success"));
      await s.tick(1);
      expect(s.messages()[1]!.text?.key).toBe("actions.completed");
    },
  );

  it("persists global backoff, handles transient errors, and reports deadline expiry as unknown", async () => {
    const s = await setup();
    await s.create(10);
    s.fetch.mockRejectedValueOnce(new Error("private details"));
    await s.tick();
    expect(s.messages()).toHaveLength(1);
    s.fetch.mockResolvedValueOnce(
      new Response("private details", { status: 429, headers: { "Retry-After": "600" } }),
    );
    await s.tick();
    s.restart();
    await expect(s.create()).rejects.toThrow("限流");
    await s.tick();
    await s.tick(4 * 60_000);
    expect(s.fetch).toHaveBeenCalledTimes(3);
    expect(s.messages()[1]!.content).toContain("等待超时，结果未知");
    expect(s.messages()[1]!.content).not.toContain("private");
  });

  it("fails closed on a private response, access loss or a different attempt", async () => {
    const s = await setup();
    s.fetch.mockResolvedValueOnce(
      Response.json({ ...run, repository: { ...run.repository, private: true } }),
    );
    await expect(s.create()).rejects.toThrow("结果未知");
    expect(s.messages()).toEqual([]);
    await s.create();
    s.fetch.mockResolvedValueOnce(done("failure", 2));
    await s.tick();
    expect(s.messages()[1]!.content).toContain("结果未知");
    expect(s.messages()[1]!.content).not.toContain("failure");
    await s.watches.create(() => s.main, runUrl, 30);
    s.fetch.mockResolvedValueOnce(new Response("private details", { status: 404 }));
    await s.tick();
    expect(s.messages("main")[1]!.content).toContain("无法公开访问");
  });

  it("shares one lookup across sessions after a reset and keeps archived receipts in place", async () => {
    const s = await setup();
    await s.create();
    await s.watches.create(() => s.main, runUrl, 30);
    s.db.archiveSession("general", s.sessionId, true);
    s.fetch.mockResolvedValueOnce(
      new Response(null, {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 360),
        },
      }),
    );
    await s.tick();
    s.restart();
    await s.tick();
    expect(s.fetch).toHaveBeenCalledTimes(3);
    s.fetch.mockResolvedValueOnce(done("success"));
    await s.tick(POLL_MS + 2000);
    expect(s.fetch).toHaveBeenCalledTimes(4);
    expect(s.messages()).toHaveLength(2);
    expect(s.messages("main")).toHaveLength(2);
    expect(s.messages()[1]!.text?.key).toBe("actions.completed");
    expect(s.messages("main")[1]!.text?.key).toBe("actions.completed");
  });

  it("shuts down mid-query and leaves the unreported result to the next server", async () => {
    const s = await setup();
    await s.create();
    let reply!: (r: Response) => void;
    s.fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
    );
    const sweep = s.tick();
    s.restart();
    reply(done("success"));
    await sweep;
    expect(s.messages()).toHaveLength(1);
    s.fetch.mockResolvedValueOnce(done("success"));
    await s.tick();
    expect(s.messages()).toHaveLength(2);
  });

  it("rolls back a failed receipt without blocking another session, then retries once", async () => {
    const s = await setup();
    await s.create();
    await s.watches.create(() => s.main, runUrl, 30);
    const restore = failSessionReceipt(s.db);
    s.fetch.mockImplementation(async () => done("success"));
    await expect(s.tick()).rejects.toThrow();
    expect(s.messages()).toHaveLength(1);
    expect(s.messages("main")).toHaveLength(2);
    restore();
    await s.tick();
    expect(s.messages()).toHaveLength(2);
    expect(s.messages("main")).toHaveLength(2);
  });

  it("does not let an in-flight response undo cancellation or resurrect a cleared room", async () => {
    const s = await setup();
    const { watch } = await s.create();
    const other = s.db.upsertParticipant({ roomId: "general", username: "Bob", type: "human" });
    expect(s.watches.list({ ...s.task, requester: other })).toEqual([]);
    expect(() => s.watches.cancel({ ...s.task, requester: other }, watch.id)).toThrow();
    let reply!: (r: Response) => void;
    s.fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
    );
    const sweep = s.tick();
    s.watches.cancel(s.task, watch.id);
    reply(done("success"));
    await sweep;
    expect(s.messages()).toHaveLength(2);
    expect(s.watches.list(s.task)[0]!.status).toBe("cancelled");
    await s.watches.create(() => s.main, runUrl, 30);
    s.db.clearRoom("general");
    await s.tick();
    expect(s.watches.list(s.main)).toEqual([]);
    expect(s.fetch).toHaveBeenCalledTimes(3);
  });
});
