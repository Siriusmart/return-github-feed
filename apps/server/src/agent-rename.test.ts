import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Participant, ServerEvent } from "@superhive/protocol";
import { buildApp } from "./app.js";
import { HiveDatabase } from "./database.js";
import { LocalAgentSupervisor, type ChildHandle, type SpawnAgent } from "./local-agents.js";
import { Peer } from "./test-peer.js";

/** 收到 SIGTERM 就退出的假进程；onKill 用来顺带断开它模拟的 Bridge 连接 */
class FakeChild implements ChildHandle {
  readonly signals: NodeJS.Signals[] = [];
  onKill?: () => void;
  private exitListeners: Array<(code: number | null) => void> = [];
  constructor(
    readonly pid: number,
    readonly args: string[],
    readonly env: Record<string, string>,
  ) {}
  onOutput() {}
  onExit(listener: (code: number | null) => void) {
    this.exitListeners.push(listener);
  }
  kill(signal: NodeJS.Signals) {
    this.signals.push(signal);
    this.onKill?.();
    for (const listener of this.exitListeners) listener(0);
    this.exitListeners = [];
  }
}

const cli = { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] };
const probe = async () => ({ installed: true, version: null });
const nameOf = (child: FakeChild | undefined) =>
  child?.args.find((arg) => arg.startsWith("--name="));
const renamedFromOf = (child: FakeChild | undefined) =>
  child?.args.filter((arg) => arg.startsWith("--renamed-from=")) ?? [];

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

function supervisorSetup() {
  const database = new HiveDatabase(":memory:");
  const children: FakeChild[] = [];
  const spawn = vi.fn<SpawnAgent>((_command, args, options) => {
    const child = new FakeChild(4000 + children.length, args, options.env);
    children.push(child);
    return child;
  });
  const busy = new Set<string>();
  const online = new Set<string>();
  const renames: string[] = [];
  const supervisor = new LocalAgentSupervisor({
    database,
    cli,
    serverUrl: "http://127.0.0.1:8787",
    joinToken: "join-token",
    isAgentOnline: (name) => online.has(name),
    isNameInUse: () => false,
    spawn,
    probe,
    setTimer: () => ({ cancel: () => undefined }),
    busyAgentNames: () => busy,
    onRenamed: (rename) => renames.push(`${rename.previous}->${rename.name}`),
  });
  cleanup.push(async () => {
    await supervisor.shutdown();
    database.close();
  });
  return { database, supervisor, children, busy, online, renames };
}

describe("renaming a local agent", () => {
  it("moves everything keyed by the old name in one go and keeps member ids", () => {
    const database = new HiveDatabase(":memory:");
    cleanup.push(() => database.close());
    const agent = database.createLocalAgent({
      provider: "claude",
      name: "rd-old",
      access: "read-only",
      cwd: null,
      model: null,
    });
    database.createRoom({ id: "build" });
    const general = database.upsertParticipant({
      roomId: "general",
      username: "rd-old",
      type: "agent",
      provider: "claude",
    });
    const build = database.upsertParticipant({
      roomId: "build",
      username: "rd-old",
      type: "agent",
      provider: "claude",
    });
    const alice = database.upsertParticipant({
      roomId: "general",
      username: "Alice",
      type: "human",
    });
    database.updateRoom("general", { leadAgent: "rd-old", leadMode: "manual" });
    const said = database.createMessage(general, {
      content: "我是 rd-old，@Alice 看一下",
      clientMessageId: "said",
    }).message;
    const asked = database.createMessage(alice, {
      content: "@rd-old 做一下",
      clientMessageId: "ask",
    }).message;
    const { invocation } = database.createInvocation({
      message: asked,
      agent: general,
      status: "queued",
    });
    const todo = database.addTodo(alice, {
      title: "改文档",
      notes: "",
      assigneeId: general.id,
      sourceMessageId: null,
    });
    database.setSetting("auto-steer:rd-old", "1");
    database.setSetting("incidents", JSON.stringify({ roomId: "general", fixer: "RD-OLD" }));

    const result = database.renameLocalAgent(agent.id, "rd-new");

    expect(result.previous).toBe("rd-old");
    expect(result.participants.map((item) => item.id).sort()).toEqual(
      [general.id, build.id].sort(),
    );
    expect(result.leadRooms).toEqual(["general"]);
    expect(database.listLocalAgents()[0]).toMatchObject({
      name: "rd-new",
      renamedFrom: ["rd-old"],
    });
    // 成员 ID 不变：只是换了名字
    expect(database.findParticipant("general", "rd-new")?.id).toBe(general.id);
    expect(database.findParticipant("build", "rd-new")?.id).toBe(build.id);
    expect(database.findParticipant("general", "rd-old")).toBeUndefined();
    expect(database.getRoom("general")?.leadAgent).toBe("rd-new");
    // 发送者跟着新名字显示，说过的话不改写
    const history = database.getMessage(said.id) as ChatMessage;
    expect(history.senderName).toBe("rd-new");
    expect(history.content).toBe("我是 rd-old，@Alice 看一下");
    expect(database.getMessage(asked.id)?.content).toBe("@rd-old 做一下");
    expect(database.getInvocation(invocation.id)?.agentName).toBe("rd-new");
    expect(database.busyAgentNames().has("rd-new")).toBe(true);
    expect(database.getTodo("general", todo.id).assigneeName).toBe("rd-new");
    expect(database.getSetting("auto-steer:rd-old")).toBeUndefined();
    expect(database.getSetting("auto-steer:rd-new")).toBe("1");
    expect(JSON.parse(database.getSetting("incidents")!)).toMatchObject({ fixer: "rd-new" });
    // 旧名字空出来了，可以给新接入的 Agent 用；这时就不再把它当成改名前的名字
    expect(database.localAgentNameTaken("rd-old")).toBe(false);
    database.createLocalAgent({
      provider: "codex",
      name: "rd-old",
      access: "read-only",
      cwd: null,
      model: null,
    });
    expect(database.listLocalAgents().find((item) => item.id === agent.id)?.renamedFrom).toEqual(
      [],
    );
  });

  it("rejects a name any member, local agent or old member record already uses", () => {
    const database = new HiveDatabase(":memory:");
    cleanup.push(() => database.close());
    const agent = database.createLocalAgent({
      provider: "claude",
      name: "rd-a",
      access: "read-only",
      cwd: null,
      model: null,
    });
    database.upsertParticipant({ roomId: "general", username: "rd-a", type: "agent" });
    const ghost = database.upsertParticipant({
      roomId: "general",
      username: "ghost",
      type: "agent",
    });
    database.hideParticipant(ghost.id);
    database.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
    for (const taken of ["alice", "GHOST"]) {
      expect(() => database.renameLocalAgent(agent.id, taken)).toThrow(
        expect.objectContaining({ code: "LOCAL_AGENT_NAME_TAKEN" }),
      );
    }
    expect(database.listLocalAgents()[0]!.name).toBe("rd-a");
    // 只改大小写不算占用，也不用迁会话状态
    database.renameLocalAgent(agent.id, "RD-A");
    expect(database.listLocalAgents()[0]).toMatchObject({ name: "RD-A", renamedFrom: [] });
    expect(database.findParticipant("general", "rd-a")?.username).toBe("RD-A");
  });

  it("restarts an idle agent under the new name and tells it the old one only once", async () => {
    const { supervisor, children, renames } = supervisorSetup();
    const agent = supervisor.create({ provider: "claude", name: "rd-a", access: "read-only" });
    await vi.waitFor(() => expect(children).toHaveLength(1));

    const renamed = await supervisor.rename(agent.id, " rd-b ");
    expect(renamed.name).toBe("rd-b");
    expect(renames).toEqual(["rd-a->rd-b"]);
    expect(children[0]!.signals).toContain("SIGTERM");
    expect(children).toHaveLength(2);
    expect(nameOf(children[1])).toBe("--name=rd-b");
    expect(renamedFromOf(children[1])).toEqual(["--renamed-from=rd-a"]);
    // 还是同一份 join token：新进程照样连得上
    expect(children[1]!.env.HIVE_AGENT_TOKEN).toBe("join-token");

    // 迁过一次就不再带：旧名字之后可能归别人
    await supervisor.restart(agent.id);
    expect(nameOf(children[2])).toBe("--name=rd-b");
    expect(renamedFromOf(children[2])).toEqual([]);
  });

  it("refuses to rename while the agent still has work, and touches nothing", async () => {
    const { database, supervisor, children, busy } = supervisorSetup();
    const agent = supervisor.create({ provider: "codex", name: "rd-busy", access: "read-only" });
    await vi.waitFor(() => expect(children).toHaveLength(1));
    busy.add("rd-busy");

    await expect(supervisor.rename(agent.id, "rd-free")).rejects.toMatchObject({
      code: "LOCAL_AGENT_BUSY",
    });
    expect(children).toHaveLength(1);
    expect(children[0]!.signals).toEqual([]);
    expect(database.listLocalAgents()[0]!.name).toBe("rd-busy");

    busy.clear();
    await expect(supervisor.rename(agent.id, "rd-free")).resolves.toMatchObject({
      name: "rd-free",
    });
  });

  it("only updates the record of a stopped agent; it migrates on its next start", async () => {
    const { supervisor, children } = supervisorSetup();
    const agent = supervisor.create({ provider: "claude", name: "rd-x", access: "read-only" });
    await vi.waitFor(() => expect(children).toHaveLength(1));
    await supervisor.stop(agent.id);

    await supervisor.rename(agent.id, "rd-y");
    await supervisor.rename(agent.id, "rd-z");
    expect(children).toHaveLength(1);

    supervisor.startAgent(agent.id);
    await vi.waitFor(() => expect(children).toHaveLength(2));
    expect(nameOf(children[1])).toBe("--name=rd-z");
    expect(renamedFromOf(children[1])).toEqual(["--renamed-from=rd-y", "--renamed-from=rd-x"]);
  });
});

describe("renaming while another computer is online under the same name", () => {
  it("gives up, keeps the old name and starts its own process again", async () => {
    const { database, supervisor, children, online } = supervisorSetup();
    const agent = supervisor.create({ provider: "codex", name: "rd-shared", access: "read-only" });
    await vi.waitFor(() => expect(children).toHaveLength(1));
    // 自己的进程结束后这个名字还在线：别的电脑以同名接入，和这里共用成员记录
    online.add("rd-shared");
    await expect(supervisor.rename(agent.id, "rd-mine")).rejects.toMatchObject({
      code: "LOCAL_AGENT_NAME_TAKEN",
    });
    expect(database.listLocalAgents()[0]!.name).toBe("rd-shared");
    expect(children).toHaveLength(2);
    expect(nameOf(children[1])).toBe("--name=rd-shared");
  }, 15_000);
});

describe("renaming over the local route", () => {
  it("renames, keeps the member, moves the lead and posts a notice in the room", async () => {
    const children: FakeChild[] = [];
    const app = await buildApp({
      databasePath: ":memory:",
      token: "join-token",
      staticDir: "/definitely-not-present",
      localAgents: {
        cli,
        serverUrl: "http://127.0.0.1:8787",
        spawn: (_command, args, options) => {
          const child = new FakeChild(5000 + children.length, args, options.env);
          children.push(child);
          return child;
        },
        probe,
      },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    cleanup.push(() => app.close());
    const port = (app.server.address() as AddressInfo).port;
    const join = async (username: string, participantType: "human" | "agent") => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      cleanup.push(() => peer.socket.close());
      peer.send({
        type: "participant.join",
        username,
        participantType,
        roomId: "general",
        token: "join-token",
      });
      const snapshot = (await peer.next((event) => event.type === "room.snapshot")) as Extract<
        ServerEvent,
        { type: "room.snapshot" }
      >;
      return { peer, snapshot };
    };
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
    const created = (
      await app.inject({
        method: "POST",
        url: "/api/local/agents",
        headers: owner,
        payload: { provider: "claude", name: "rd-old", access: "read-only" },
      })
    ).json() as { agent: { id: string } };
    await vi.waitFor(() => expect(children).toHaveLength(1));
    // 模拟这个进程里的 Bridge：进程结束时连接也断开
    const bridge = await join("rd-old", "agent");
    children[0]!.onKill = () => bridge.peer.socket.close();
    const me = bridge.snapshot.participants.find(
      (participant: Participant) => participant.username === "rd-old",
    )!;
    const alice = await join("Alice", "human");
    await app.inject({
      method: "PATCH",
      url: "/api/rooms/general",
      headers: { authorization: "Bearer join-token" },
      payload: { leadAgent: "rd-old" },
    });
    bridge.peer.send({ type: "message.send", clientMessageId: "hello", content: "我在" });
    const hello = (await alice.peer.next(
      (event) => event.type === "message.created" && event.message.content === "我在",
    )) as Extract<ServerEvent, { type: "message.created" }>;

    const rename = (name: string) =>
      app.inject({
        method: "POST",
        url: `/api/local/agents/${created.agent.id}/rename`,
        headers: owner,
        payload: { name },
      });
    // 不合格式、和人重名：不改
    expect((await rename("有 空格")).json().code).toBe("LOCAL_AGENT_NAME_INVALID");
    const taken = await rename("alice");
    expect(taken.statusCode).toBe(409);
    expect(taken.json().code).toBe("LOCAL_AGENT_NAME_TAKEN");
    // 不是房主：不让改
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/local/agents/${created.agent.id}/rename`,
          payload: { name: "rd-hack" },
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);

    // 选过的头像跟着改名走
    const avatar = await app.inject({
      method: "PUT",
      url: `/api/local/agents/${created.agent.id}/settings`,
      headers: owner,
      payload: { avatar: "kimi" },
    });
    expect(avatar.json().agent.avatar).toBe("kimi");

    const response = await rename("rd-new");
    expect(response.statusCode).toBe(200);
    expect(response.json().agent.name).toBe("rd-new");
    expect(nameOf(children[1])).toBe("--name=rd-new");
    expect(renamedFromOf(children[1])).toEqual(["--renamed-from=rd-old"]);

    const presence = (await alice.peer.next(
      (event) => event.type === "presence.changed" && event.participant.username === "rd-new",
    )) as Extract<ServerEvent, { type: "presence.changed" }>;
    expect(presence.participant.id).toBe(me.id);
    expect(presence.participant.avatar).toBe("kimi");
    const lead = (await alice.peer.next(
      (event) =>
        event.type === "rooms.changed" &&
        event.room.id === "general" &&
        event.room.leadAgent === "rd-new",
    )) as Extract<ServerEvent, { type: "rooms.changed" }>;
    expect(lead.room.leadAgent).toBe("rd-new");
    const notice = (await alice.peer.next(
      (event) => event.type === "message.created" && event.message.kind === "notice",
    )) as Extract<ServerEvent, { type: "message.created" }>;
    expect(notice.message.content).toBe("rd-old 改名为 rd-new，之后找它请用新名字。");
    expect(notice.message.senderName).toBe("rd-new");
    expect(notice.message.mentions).toEqual([]);
    // 改名提示照常显示，但不算未读、不改侧栏的最近活动：网页拿 unreadSeq 比已读位置
    const activity = (await alice.peer.next(
      (event) => event.type === "room.activity" && event.latestSeq === notice.message.seq,
    )) as Extract<ServerEvent, { type: "room.activity" }>;
    expect(activity.unreadSeq).toBe(hello.message.seq);
    expect(activity.lastActivityAt).toBe(hello.message.createdAt);
    const rooms = (
      await app.inject({
        method: "GET",
        url: "/api/rooms",
        headers: { authorization: "Bearer join-token" },
      })
    ).json() as {
      rooms: Array<{ id: string; latestSeq: number; unreadSeq?: number; lastActivityAt?: string }>;
    };
    expect(rooms.rooms.find((room) => room.id === "general")).toMatchObject({
      latestSeq: notice.message.seq,
      unreadSeq: hello.message.seq,
      lastActivityAt: hello.message.createdAt,
    });

    // 用新名字重连：还是原来那个成员，历史消息的发送者跟着新名字
    const back = await join("rd-new", "agent");
    expect(
      back.snapshot.participants.find((participant: Participant) => participant.id === me.id)
        ?.username,
    ).toBe("rd-new");
    const said = back.snapshot.messages.find((message: ChatMessage) => message.content === "我在");
    expect(said?.senderName).toBe("rd-new");

    // 旧名字空出来了：可以再接一个叫这个名字的 Agent
    const reused = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: owner,
      payload: { provider: "codex", name: "rd-old", access: "read-only" },
    });
    expect(reused.statusCode).toBe(201);
  });
});
