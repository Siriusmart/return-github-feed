import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalAgent, Participant, ServerEvent } from "@superhive/protocol";
import { buildApp } from "./app.js";
import { HiveDatabase } from "./database.js";
import { Peer } from "./test-peer.js";
import type { ChildHandle, SpawnAgent } from "./local-agents.js";

describe("removed local agent recovery", () => {
  const cleanup: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
    cleanup.length = 0;
  });

  async function setup(options: { legacy?: boolean; remote?: boolean } = {}) {
    const directory = mkdtempSync(path.join(tmpdir(), "hive-rejoin-test-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const databasePath = path.join(directory, "hive.sqlite");
    const db = new HiveDatabase(databasePath);
    db.ensureRoom("general", "Alice");
    db.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
    const member = db.upsertParticipant({
      roomId: "general",
      username: "Alice-claude",
      type: "agent",
      provider: "claude",
    });
    db.setParticipantStatus(member.id, "offline");
    if (options.legacy) {
      db.connection().exec(`CREATE TABLE managed_worktrees (
        id TEXT PRIMARY KEY, repo TEXT, agent_name TEXT, slug TEXT, path TEXT, branch TEXT, record TEXT
      )`);
      db.connection()
        .prepare("INSERT INTO managed_worktrees VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(
          "legacy",
          directory,
          member.username,
          "old",
          directory,
          "old",
          JSON.stringify({
            id: "legacy",
            repo: directory,
            agentName: member.username,
            roomId: "general",
            path: directory,
            branch: "old",
            phase: "ready",
          }),
        );
    } else if (!options.remote) {
      const config = db.createLocalAgent({
        provider: "claude",
        name: member.username,
        access: "full",
        cwd: directory,
        model: null,
      });
      db.deleteLocalAgent(config.id);
    }
    const { message } = db.createMessage(member, {
      content: "old result",
      clientMessageId: "old-result",
    });
    const { entry } = db.upsertWhiteboardEntry(member, {
      key: "old-work",
      slot: "ready",
      summary: "old result",
    });
    db.close();
    const spawn = vi.fn<SpawnAgent>(() => {
      const exit = new EventEmitter();
      return {
        pid: undefined,
        onOutput: () => undefined,
        onExit: (listener) => {
          exit.on("exit", listener);
        },
        kill: () => {
          exit.emit("exit", 0);
        },
      } satisfies ChildHandle;
    });
    const app = await buildApp({
      databasePath,
      token: "fixture-token",
      staticDir: "/not-present",
      localAgents: {
        cli: { command: "fake", args: [] },
        serverUrl: "http://127.0.0.1",
        spawn,
        probe: async () => ({ installed: true, version: "test" }),
        findStrays: async () => [],
      },
    });
    cleanup.push(() => app.close());
    const session = (
      await app.inject({
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      })
    ).json();
    const headers = { "x-hive-owner": session.ownerToken as string };
    const create = (payload: Record<string, unknown> = {}) =>
      app.inject({
        method: "POST",
        url: "/api/local/agents",
        headers,
        payload: {
          provider: "claude",
          name: member.username,
          access: "read-only",
          rejoinParticipantId: member.id,
          ...payload,
        },
      });
    return { app, headers, member, spawn, create, databasePath, directory, message, entry };
  }

  const roomIdentity = {
    roomId: "general",
    ownerName: "alice",
    identity: "  负责审查\n  和测试  ",
  };

  it("sets the identity before the first snapshot, only in the chosen room", async () => {
    const { app, create, databasePath, spawn } = await setup();
    const name = "reviewer";
    const result = await create({ name, rejoinParticipantId: undefined, roomIdentity });
    expect(result.statusCode).toBe(201);
    expect(spawn).toHaveBeenCalledOnce();
    const db = new HiveDatabase(databasePath);
    const member = db.findParticipant("general", name);
    db.close();
    expect(member).toMatchObject({
      status: "offline",
      persona: "负责审查 和测试",
      personaEdited: { by: "Alice" },
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    const join = async (roomId: string) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      cleanup.push(() => peer.socket.terminate());
      peer.send({
        type: "participant.join",
        token: "fixture-token",
        roomId,
        username: name,
        participantType: "agent",
        provider: "claude",
        persona: "默认说明",
      });
      const next = await peer.next((event) => event.type === "room.snapshot");
      if (next.type !== "room.snapshot") throw new Error("missing snapshot");
      return next;
    };
    const joined = await join("general");
    expect(joined.self).toMatchObject({
      id: member!.id,
      status: "online",
      persona: "负责审查 和测试",
      personaEdited: member!.personaEdited,
    });
    expect(joined.participants.find((p) => p.id === member!.id)).toEqual(joined.self);
    expect((await join("other")).self.persona).toBe("默认说明");
  });

  it.each([
    ["keeps", undefined, "旧身份", "Bee"],
    ["changes", roomIdentity, "负责审查 和测试", "Alice"],
    ["clears", { ...roomIdentity, identity: "" }, undefined, undefined],
  ] as const)("%s an existing room identity on rejoin", async (_, change, persona, by) => {
    const { create, databasePath, member } = await setup();
    const db = new HiveDatabase(databasePath);
    try {
      const old = db.setParticipantIdentity(member.id, "旧身份", "Bee");
      expect((await create({ roomIdentity: change })).statusCode).toBe(201);
      const current = db.getParticipant(member.id)!;
      expect(current.persona).toBe(persona);
      expect(current.personaEdited?.by).toBe(by);
      if (!change) expect(current.personaEdited).toEqual(old.personaEdited);
      expect((await create({ roomIdentity })).statusCode).toBe(409);
      expect(db.getParticipant(member.id)).toEqual(current);
    } finally {
      db.close();
    }
  });

  it("rejects invalid identities and wrong room or author before creating or spawning", async () => {
    const { app, create, databasePath, member, spawn } = await setup();
    for (const [patch, status] of [
      [{ identity: "x".repeat(201) }, 400],
      [{ roomId: "other" }, 404],
      [{ ownerName: member.username }, 403],
      [{ ownerName: "unknown" }, 403],
    ] as const) {
      expect((await create({ roomIdentity: { ...roomIdentity, ...patch } })).statusCode).toBe(
        status,
      );
    }
    const unauthenticated = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      payload: { name: "helper", provider: "claude", access: "read-only", roomIdentity },
    });
    expect(unauthenticated.statusCode).toBe(401);
    expect(spawn).not.toHaveBeenCalled();
    const db = new HiveDatabase(databasePath);
    try {
      expect(db.listLocalAgents()).toEqual([]);
      expect(db.getParticipant(member.id)?.personaEdited).toBeUndefined();
    } finally {
      db.close();
    }
  });

  async function setupMemberRemoval() {
    const { app, headers, member, create, spawn, databasePath, message } = await setup();
    const created = await create();
    expect(created.statusCode).toBe(201);
    const { id } = created.json().agent as LocalAgent;
    const launch = spawn.mock.calls[0]![2].env.HIVE_AGENT_LAUNCH_ID!;
    expect(launch).toBeTruthy();
    const db = new HiveDatabase(databasePath);
    cleanup.push(() => db.close());
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    const join = async (roomId: string, localLaunchId?: string) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      cleanup.push(() => peer.socket.terminate());
      peer.send({
        type: "participant.join",
        token: "fixture-token",
        username: member.username,
        participantType: "agent",
        provider: "claude",
        roomId,
        localLaunchId,
      });
      const next = await peer.next(
        (event) => event.type === "room.snapshot" || event.type === "error",
      );
      if (next.type !== "room.snapshot") throw new Error("missing snapshot");
      expect(JSON.stringify(next)).not.toContain(launch);
      return { peer, self: next.self };
    };
    const current = async () => {
      const list = await app.inject({ url: "/api/local/agents", headers });
      expect(list.body).not.toContain(launch);
      return (list.json().agents as LocalAgent[]).find((agent) => agent.id === id);
    };
    const confirm = async (self: Participant, scope: "room" | "all") => {
      const { status, pid, startedAt } = (await current())!;
      return {
        method: "POST" as const,
        url: `/api/local/agents/${id}/remove-member`,
        headers,
        payload: {
          scope,
          roomId: self.roomId,
          memberId: self.id,
          revision: self.managedRevision,
          memberStatus: self.status,
          status,
          pid,
          startedAt,
        },
      };
    };
    const disconnect = async (peer: Peer, self: Participant) => {
      peer.socket.close();
      await peer.waitClosed();
      await vi.waitFor(() => expect(db.getParticipant(self.id)?.status).toBe("offline"));
    };
    return { app, db, id, launch, message, join, current, confirm, disconnect };
  }

  it.each(["room", "all"] as const)(
    "rejects a same-name manual replacement and stale reconnections (%s)",
    async (scope) => {
      const { app, db, id, launch, join, current, confirm, disconnect } =
        await setupMemberRemoval();
      const other = await join("design", launch);
      const { peer, self } = await join("general", launch);
      expect(self.managedRevision).toBeTruthy();
      const original = await confirm(self, scope);
      await disconnect(peer, self);
      expect((await app.inject(original)).statusCode).toBe(409);
      const rejoined = await join("general", launch);
      expect(rejoined.self.id).toBe(self.id);
      expect(rejoined.self.managedRevision).not.toBe(self.managedRevision);
      expect((await app.inject(original)).statusCode).toBe(409);
      const stale = await confirm(rejoined.self, scope);
      await disconnect(rejoined.peer, rejoined.self);
      const manual = await join("general");
      expect(manual.self.id).toBe(self.id);
      expect(manual.self.managedRevision).toBeUndefined();
      expect(db.isManagedMember(self.id, id)).toBe(false);
      expect((await app.inject(stale)).statusCode).toBe(409);
      expect((await app.inject(await confirm(manual.self, scope))).statusCode).toBe(400);
      if (scope === "all") {
        expect((await app.inject(await confirm(other.self, "all"))).statusCode).toBe(409);
      }
      expect(manual.peer.closed || other.peer.closed).toBe(false);
      expect((await current())?.status).toBe("running");
      expect(db.getParticipant(self.id)?.roomBlocked).toBeUndefined();
      expect(db.getParticipant(other.self.id)?.status).toBe("online");
      await disconnect(manual.peer, manual.self);
      const invalid = await join("general", id);
      expect(invalid.self.managedRevision).toBeUndefined();
      expect((await app.inject(stale)).statusCode).toBe(409);
    },
  );

  it("requires owner and current process; a waiting task only blocks room removal until the turn ends", async () => {
    const { app, db, launch, join, current, confirm, message } = await setupMemberRemoval();
    const other = await join("design", launch);
    const { peer, self } = await join("general", launch);
    const request = await confirm(self, "room");
    expect((await app.inject({ ...request, headers: {} })).statusCode).toBe(401);
    for (const patch of [
      { pid: 999 },
      { startedAt: null },
      { roomId: "design" },
      { memberId: other.self.id },
      { revision: other.self.managedRevision },
    ]) {
      expect(
        (await app.inject({ ...request, payload: { ...request.payload, ...patch } })).statusCode,
      ).toBe(409);
    }
    const { invocation } = db.createInvocation({ message, agent: self, status: "queued" });
    db.updateInvocation(invocation.id, { status: "waiting_human" });
    const rejected = await app.inject(request);
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().code).toBe("AGENT_ROOM_BUSY");
    expect(peer.closed).toBe(false);
    db.updateInvocation(invocation.id, { finishedAt: new Date().toISOString() });
    expect((await app.inject(request)).statusCode).toBe(204);
    await peer.waitClosed();
    expect((await current())?.roomScope).toEqual({ mode: "all", except: ["general"] });
    expect(other.peer.closed).toBe(false);
    expect((await app.inject(request)).statusCode).toBe(409);
  });

  it("accepts a fresh global confirmation and clears the binding even when the member is offline", async () => {
    const { app, db, launch, join, confirm, disconnect, current } = await setupMemberRemoval();
    const { peer, self } = await join("general", launch);
    await disconnect(peer, self);
    const offline = db.getParticipant(self.id)!;
    const request = await confirm(offline, "all");
    expect((await app.inject(request)).statusCode).toBe(204);
    expect(await current()).toBeUndefined();
    expect(db.getParticipant(self.id)?.managedRevision).toBeUndefined();
  });

  async function setupStoppedAgentWithOpenSocket() {
    const { app, headers, member, create, spawn } = await setup();
    const first = await create();
    expect(first.statusCode).toBe(201);
    const url = `/api/local/agents/${first.json().agent.id}`;
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    cleanup.push(() => peer.socket.terminate());
    peer.send({
      type: "participant.join",
      token: "fixture-token",
      roomId: "general",
      username: member.username,
      participantType: "agent",
      provider: "claude",
    });
    await peer.next((event) => event.type === "room.snapshot");

    // 进程退出通知先到，连接还没断开。
    spawn.mock.results[0]!.value.kill("SIGTERM");
    const stopped = await app.inject({ method: "POST", url: `${url}/stop`, headers });
    expect(stopped.statusCode).toBe(200);
    await peer.next((event) => event.type === "agent.shutdown");
    const remove = () => app.inject({ method: "DELETE", url, headers });
    const add = () =>
      app.inject({
        method: "POST",
        url: "/api/local/agents",
        headers,
        payload: { provider: "claude", name: member.username, access: "read-only" },
      });
    return { app, headers, member, peer, spawn, remove, add };
  }

  it("allows immediate reuse when the old local socket closes during deletion", async () => {
    const { peer, remove, add } = await setupStoppedAgentWithOpenSocket();
    const replacement = remove().then((deleted) => {
      expect(deleted.statusCode).toBe(204);
      return add();
    });
    await peer.next((event) => event.type === "agent.shutdown");
    peer.socket.close();
    expect((await replacement).statusCode).toBe(201);
  });

  it("completes deletion on timeout but protects a name still in use", async () => {
    const { app, headers, member, peer, spawn, remove, add } =
      await setupStoppedAgentWithOpenSocket();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    try {
      let completed = false;
      const removing = remove().then((response) => {
        completed = true;
        return response;
      });
      await peer.next((event) => event.type === "agent.shutdown");
      expect(timeout).toHaveBeenCalledWith(5_000);
      const list = (await app.inject({ url: "/api/local/agents", headers })).json();
      expect(list.agents).toEqual([]);
      expect(list.removedAgents).toEqual([expect.objectContaining({ name: member.username })]);
      expect(completed).toBe(false);

      deadline.abort();
      expect((await removing).statusCode).toBe(204);
      const duplicate = await add();
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json().code).toBe("LOCAL_AGENT_NAME_TAKEN");
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
    }
  });

  it("keeps deleted configuration hints without retaining permissions or credentials", async () => {
    const { app, headers, member, directory, create } = await setup();
    expect((await app.inject({ url: "/api/local/agents", headers })).json().removedAgents).toEqual([
      { name: member.username, provider: "claude", cwd: directory },
    ]);
    expect((await create()).statusCode).toBe(201);
    expect((await app.inject({ url: "/api/local/agents", headers })).json().removedAgents).toEqual(
      [],
    );
  });

  it("recovers legacy local ownership from registered worktrees, not from an offline status", async () => {
    const { app, headers, member, directory } = await setup({ legacy: true });
    expect((await app.inject({ url: "/api/local/agents", headers })).json().removedAgents).toEqual([
      { name: member.username, provider: "claude", cwd: directory },
    ]);
  });

  it("does not offer recovery or hiding for unproven remote members", async () => {
    const { app, headers, member, create, spawn } = await setup({ remote: true });
    expect((await app.inject({ url: "/api/local/agents", headers })).json().removedAgents).toEqual(
      [],
    );
    expect((await create()).json().code).toBe("MEMBER_NOT_REMOVED");
    expect(
      (
        await app.inject({ method: "POST", url: `/api/local/members/${member.id}/hide`, headers })
      ).json().code,
    ).toBe("MEMBER_NOT_REMOVED");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects changed names, occupied names and unauthenticated mutations before spawning", async () => {
    const { app, headers, member, create, spawn } = await setup();
    expect((await create({ name: "different" })).json().code).toBe("MEMBER_NOT_REMOVED");
    expect(
      (await app.inject({ method: "POST", url: `/api/local/members/${member.id}/hide` }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/local/members/${member.id}/hide`,
          headers,
          remoteAddress: "10.0.0.2",
        })
      ).statusCode,
    ).toBe(403);
    expect((await create()).statusCode).toBe(201);
    expect((await create()).statusCode).not.toBe(201);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("hides only the list entry and reconnects with the same identity and message history", async () => {
    const { app, headers, member, databasePath, message, create, entry } = await setup();
    const hide = await app.inject({
      method: "POST",
      url: `/api/local/members/${member.id}/hide`,
      headers,
    });
    expect(hide.statusCode).toBe(200);
    const before = new HiveDatabase(databasePath);
    expect(before.getParticipant(member.id)?.hidden).toBe(true);
    expect(before.getMessage(message.id)?.senderId).toBe(member.id);
    expect(before.listWhiteboard("general").find((item) => item.id === entry.id)).toMatchObject({
      authorId: member.id,
      authorName: member.username,
    });
    before.close();
    expect((await create()).statusCode).toBe(201);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address() as { port: number };
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
    cleanup.push(() => {
      socket.terminate();
    });
    const snapshot = new Promise<Extract<ServerEvent, { type: "room.snapshot" }>>(
      (resolve, reject) => {
        socket.on("error", reject);
        socket.on("message", (raw) => {
          const event = JSON.parse(raw.toString()) as ServerEvent;
          if (event.type === "room.snapshot") resolve(event);
          if (event.type === "error") reject(new Error(event.message));
        });
      },
    );
    await new Promise<void>((resolve) => socket.once("open", resolve));
    socket.send(
      JSON.stringify({
        type: "participant.join",
        token: "fixture-token",
        roomId: "general",
        username: member.username,
        participantType: "agent",
        provider: "claude",
      }),
    );
    const joined = await snapshot;
    expect(joined.self).toMatchObject({
      id: member.id,
      username: member.username,
      provider: "claude",
    });
    expect(joined.self.hidden).not.toBe(true);
    expect(joined.messages.find((entry) => entry.id === message.id)?.senderId).toBe(member.id);
    const after = new HiveDatabase(databasePath);
    expect(after.getParticipant(member.id)?.hidden).not.toBe(true);
    const updated = after.upsertWhiteboardEntry(joined.self, {
      key: "old-work",
      slot: "ready",
      summary: "new result",
    });
    expect(updated.entry).toMatchObject({
      id: entry.id,
      authorId: member.id,
      authorName: member.username,
    });
    after.close();
  });

  it("rejects names held by offline humans in other rooms", async () => {
    const { databasePath, create, spawn, member } = await setup();
    const database = new HiveDatabase(databasePath);
    database.ensureRoom("other", "Alice");
    const human = database.upsertParticipant({
      roomId: "other",
      username: member.username,
      type: "human",
    });
    database.setParticipantStatus(human.id, "offline");
    database.close();
    expect((await create()).json().code).toBe("LOCAL_AGENT_NAME_TAKEN");
    expect(spawn).not.toHaveBeenCalled();
  });
});
