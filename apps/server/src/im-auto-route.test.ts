/**
 * 飞书私聊免切房间：开头写去处、回复哪条进哪、智能分配（含优先级、拿不准、超时退回、改投、开关、群不受影响）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { AGENT_FEATURES, type ChatMessage, type ServerEvent } from "@superhive/protocol";
import WebSocket from "ws";
import { buildApp } from "./app.js";
import type { HiveDatabase } from "./database.js";
import type { RoomGuess } from "./im/im-auto-route.js";
import type { RoomGuessInput } from "./im/im-room-guess.js";
import { ImStore } from "./im/im-store.js";
import { SecretBox } from "./im/secret-box.js";
import type {
  ImChannelDriver,
  ImGroupEvent,
  ImInbound,
  ImRich,
  ImTransportEvents,
} from "./im/types.js";

class Peer {
  readonly socket: WebSocket;
  readonly events: ServerEvent[] = [];
  private readonly listeners = new Set<() => void>();

  private constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.on("message", (raw) => {
      this.events.push(JSON.parse(raw.toString()) as ServerEvent);
      for (const listener of this.listeners) listener();
    });
  }

  static async connect(url: string): Promise<Peer> {
    const peer = new Peer(url);
    await new Promise<void>((resolve, reject) => {
      peer.socket.once("open", resolve);
      peer.socket.once("error", reject);
    });
    return peer;
  }

  send(event: object): void {
    this.socket.send(JSON.stringify(event));
  }

  async next(predicate: (event: ServerEvent) => boolean, timeoutMs = 2_000): Promise<ServerEvent> {
    const index = this.events.findIndex(predicate);
    if (index >= 0) return this.events.splice(index, 1)[0]!;
    return new Promise<ServerEvent>((resolve, reject) => {
      const check = () => {
        const found = this.events.findIndex(predicate);
        if (found < 0) return;
        cleanup();
        resolve(this.events.splice(found, 1)[0]!);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Timed out waiting for WebSocket event."));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.listeners.delete(check);
      };
      this.listeners.add(check);
    });
  }
}

type Sent = { chatId: string; text: string; replyTo?: string; rich?: ImRich; externalId: string };

/** 假的飞书：发出的文字、卡片都记下平台消息 ID，入站消息和卡片点击由测试注入 */
class FakeFeishu {
  sent: Sent[] = [];
  updates = new Map<string, ImRich>();
  updateRich = vi.fn(async (id: string, rich: ImRich) => {
    this.updates.set(id, rich);
  });
  download = vi.fn(async () => ({ name: "report.txt", data: Buffer.from("test") }));
  events: ImTransportEvents | undefined;
  resolveLogin: ((owner: string) => void) | undefined;
  private counter = 0;

  constructor(private readonly cards: boolean) {}

  driver(): ImChannelDriver {
    const record = (item: Omit<Sent, "externalId">) => {
      this.counter += 1;
      const externalId = `out-${this.counter}`;
      this.sent.push({ ...item, externalId });
      return externalId;
    };
    return {
      channel: "feishu",
      maxTextLength: 400,
      ...(this.cards ? { richTextLength: 2000 } : {}),
      login: (callbacks) =>
        new Promise((resolve) => {
          callbacks.onQr("https://example.test/qr", 300);
          this.resolveLogin = (owner) =>
            resolve({
              ownerActorId: owner,
              label: "测试机器人",
              config: { appId: "cli_test", ...(this.cards ? { cardCallbacks: "1" } : {}) },
              secret: "s3cret",
              identityKey: "appId",
            });
        }),
      createTransport: () => ({
        start: async (events) => {
          this.events = events;
        },
        download: this.download,
        sendText: async (chatId, text, replyTo) =>
          record({ chatId, text, ...(replyTo ? { replyTo } : {}) }),
        ...(this.cards
          ? {
              sendRich: async (chatId: string, rich: ImRich, text: string, replyTo?: string) =>
                record({ chatId, text, rich, ...(replyTo ? { replyTo } : {}) }),
              updateRich: this.updateRich,
              react: async () => undefined,
              unreact: async () => {},
            }
          : {}),
        chatType: async () => undefined,
        chatName: async (chatId: string) => (chatId === "oc_team" ? "Team" : undefined),
        close: async () => {},
      }),
    };
  }

  emit(message: Partial<ImInbound> & { text: string }): string {
    this.counter += 1;
    const externalId = message.externalId ?? `in-${this.counter}`;
    this.events!.onMessage({
      externalId,
      chatId: "chat-1",
      chatType: "p2p",
      senderId: "owner-open-id",
      ...(message.chatType === "group" ? { mentionsBot: true } : {}),
      ...message,
    });
    return externalId;
  }

  group(event: ImGroupEvent): void {
    this.events!.onGroupEvent!(event);
  }

  click(item: Sent, value: Record<string, string>) {
    return this.events!.onAction!({
      externalId: item.externalId,
      chatId: item.chatId,
      operatorId: "owner-open-id",
      value: { hive: "1", ...value },
    });
  }
}

const OWNER = { Authorization: "Bearer test-token", "Content-Type": "application/json" };

async function until<T>(
  check: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 2_000,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() - started > timeoutMs) throw new Error("condition not met");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type Answer = (
  input: RoomGuessInput,
  signal: AbortSignal,
) => Promise<RoomGuess | "unsure" | undefined>;

describe("飞书私聊免切房间", () => {
  let close: (() => Promise<void>) | undefined;
  const peers: Peer[] = [];
  const clients: Client[] = [];
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close();
    for (const peer of peers.splice(0)) peer.socket.close();
    await close?.();
    close = undefined;
  });

  /**
   * 房主 rd 在四个房间里：general（helper，飞书接在这里）、proj「项目」（rd-omp）、zwork（rd-codex）、zdocs「Z 文档」。
   * guesser.answer 决定小模型怎么答，guesser.calls 记下问了什么
   */
  async function setup(
    options: { cards?: boolean; answer?: Answer; local?: boolean; sessions?: boolean } = {},
  ) {
    const fake = new FakeFeishu(options.cards ?? false);
    const clock = { offset: 0 };
    const guesser = {
      calls: [] as RoomGuessInput[],
      answer: options.answer ?? (async () => "unsure" as const),
    };
    const app = await buildApp({
      databasePath: ":memory:",
      token: "test-token",
      staticDir: "/definitely-not-present",
      now: () => Date.now() + clock.offset,
      imDrivers: { feishu: fake.driver() },
      imRoomGuesser: (input, signal) => {
        guesser.calls.push(input);
        return guesser.answer(input, signal);
      },
      imRoomGuessTimeoutMs: 80,
      ...(options.local
        ? {
            localAgents: {
              cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
              serverUrl: "http://127.0.0.1:8787",
              probe: async () => ({ installed: false, version: null }),
            },
          }
        : {}),
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    close = () => app.close();
    const port = (app.server.address() as AddressInfo).port;
    /** 本机房主才能调的接口（/api/local/*，比如彻底删除房间）；要 setup({ local: true }) */
    const local = async (method: string, url: string, body?: unknown) => {
      const { ownerToken } = (
        await app.inject({
          url: "/api/local/session",
          headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
        })
      ).json() as {
        ownerToken: string;
      };
      const response = await fetch(`http://127.0.0.1:${port}${url}`, {
        method,
        headers: {
          "x-hive-owner": ownerToken,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const api = async (method: string, url: string, body?: unknown) => {
      const headers = { ...OWNER } as Record<string, string>;
      if (body === undefined) delete headers["Content-Type"];
      const response = await fetch(`http://127.0.0.1:${port}${url}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const join = async (username: string, type: "human" | "agent", roomId: string) => {
      const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
      peers.push(peer);
      peer.send({
        type: "participant.join",
        username,
        participantType: type,
        roomId,
        token: "test-token",
        ...(options.sessions ? { features: [AGENT_FEATURES.roomSessions] } : {}),
      });
      await peer.next((event) => event.type === "room.snapshot");
      return peer;
    };
    await api("POST", "/api/rooms", { id: "proj", name: "项目" });
    await api("POST", "/api/rooms", { id: "zwork", name: "zwork" });
    await api("POST", "/api/rooms", { id: "zdocs", name: "Z 文档" });
    const rd: Record<string, Peer> = {};
    for (const roomId of ["general", "proj", "zwork", "zdocs"]) {
      rd[roomId] = await join("rd", "human", roomId);
    }
    const agents = {
      helper: await join("helper", "agent", "general"),
      omp: await join("rd-omp", "agent", "proj"),
      codex: await join("rd-codex", "agent", "zwork"),
    };
    await api("POST", "/api/rooms/general/im/login", { channel: "feishu", ownerName: "rd" });
    await until(() => fake.resolveLogin);
    fake.resolveLogin!("owner-open-id");
    const connection = await until(async () => {
      const [item] = (await api("GET", "/api/im/connections")).body.connections;
      return item?.status === "connected" ? (item as Record<string, any>) : undefined;
    });
    /** 房主的消息进了哪个房间（等 message.created）；回复房间里已有的那条时开头会先引用它 */
    const posted = async (roomId: string, content: string) =>
      (
        (await rd[roomId]!.next(
          (event) =>
            event.type === "message.created" &&
            event.message.senderName === "rd" &&
            (event.message.content === content || event.message.content.endsWith(`\n\n${content}`)),
        )) as { message: ChatMessage }
      ).message;
    const currentRoom = async () =>
      (await api("GET", "/api/im/connections")).body.connections[0].roomId as string;
    const sentText = (text: string) =>
      until(() => fake.sent.find((item) => item.text.includes(text)));
    const command = async (text: string) => {
      const id = fake.emit({ text });
      await until(() => fake.sent.find((item) => item.replyTo === id));
    };
    /**
     * 房间里的 Agent 在跑 rd 从网页派的活时向 rd 提问（hive_ask_human）：返回提问那条和推到私聊的提问卡片。
     * 网页派活不经过飞书，不会让这个会话粘住哪个房间
     */
    let asked = 0;
    const ask = async (roomId: string, agent: Peer, agentName: string, question: string) => {
      asked += 1;
      rd[roomId]!.send({
        type: "message.send",
        clientMessageId: `ask-${asked}`,
        content: `@${agentName} 第 ${asked} 件事`,
      });
      const mentioned = await agent.next(
        (event) =>
          event.type === "agent.mentioned" && event.message.content.endsWith(`第 ${asked} 件事`),
      );
      const trigger = (mentioned as { message: ChatMessage }).message;
      agent.send({ type: "invocation.report", messageId: trigger.id, status: "running" });
      await rd[roomId]!.next(
        (event) =>
          event.type === "invocation.updated" &&
          event.invocation.messageId === trigger.id &&
          event.invocation.status === "running",
      );
      const client = new Client({ name: "im-auto-route-test", version: "0.1.0" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
          requestInit: {
            headers: {
              Authorization: "Bearer test-token",
              "X-Hive-Room": roomId,
              "X-Hive-Agent-Name": agentName,
            },
          },
        }) as unknown as Transport,
      );
      await client.callTool({
        name: "hive_ask_human",
        arguments: { question, options: ["测试环境", "正式环境"] },
      });
      const message = (
        (await rd[roomId]!.next(
          (event) =>
            event.type === "message.created" &&
            event.message.kind === "question" &&
            event.message.content.includes(question),
        )) as { message: ChatMessage }
      ).message;
      const card = await until(() =>
        fake.sent.find((item) => item.rich?.tone === "question" && item.rich.body === question),
      );
      return { message, card };
    };
    return {
      db: (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase,
      api,
      local,
      join,
      ask,
      fake,
      clock,
      guesser,
      rd,
      agents,
      id: connection.id as string,
      posted,
      currentRoom,
      sentText,
      command,
    };
  }

  it("开头写 #房间、@Agent：只这一条去那个房间，当前房间不变；对不上回一句；只写 #房间 就切过去", async () => {
    const { fake, guesser, agents, posted, currentRoom, sentText } = await setup();

    fake.emit({ text: "#zwork 订单接口超时了" });
    const first = await posted("zwork", "订单接口超时了");
    expect(first.via).toMatchObject({ channel: "feishu" });
    await sentText("已发到房间「zwork」");
    expect(await currentRoom()).toBe("general");

    // 显示名、忽略大小写、全角 #、唯一前缀
    fake.emit({ text: "＃项目 部署一下" });
    await posted("proj", "部署一下");
    fake.emit({ text: "#Z 文档 首页改版" });
    await posted("zdocs", "首页改版");

    // @ 别的房间里的 Agent：发到那个房间并叫上它，简写换成全名
    fake.emit({ text: "@codex 看下日志" });
    await posted("zwork", "@rd-codex 看下日志");
    const mentioned = await agents.codex.next((event) => event.type === "agent.mentioned");
    expect((mentioned as { message: ChatMessage }).message.roomId).toBe("zwork");
    // @ 当前房间里的 Agent 照旧在当前房间
    fake.emit({ text: "@helper 看下" });
    await posted("general", "@helper 看下");
    await agents.helper.next((event) => event.type === "agent.mentioned");

    // 对不上：进当前房间，回一句没找到
    fake.emit({ text: "#nope 看下" });
    await posted("general", "#nope 看下");
    await sentText("没找到房间 #nope，已发到「general」。");
    fake.emit({ text: "@nobody 看下" });
    await posted("general", "@nobody 看下");
    await sentText("哪个房间里都没有 @nobody，已发到「general」。");

    // 写了去处的不去问小模型
    expect(guesser.calls).toHaveLength(0);
    expect(await currentRoom()).toBe("general");

    // 只写 #房间：切过去
    fake.emit({ text: "#项目" });
    await sentText("已切换到房间「项目」");
    expect(await currentRoom()).toBe("proj");
  });

  it("#前缀对上几个房间：发一张选房间的卡片，点一个就发过去", async () => {
    const { fake, posted, currentRoom } = await setup({ cards: true });
    fake.emit({ text: "#z 看下首页" });
    const card = await until(() =>
      fake.sent.find((item) => item.rich?.title === "#z 发到哪个房间？"),
    );
    const labels = card.rich!.actions!.map((action) => action.label);
    expect([...labels].sort()).toEqual(["Z 文档", "zwork"]);
    const docs = card.rich!.actions!.find((action) => action.label === "Z 文档")!;
    const zwork = card.rich!.actions!.find((action) => action.label === "zwork")!;
    const picked = fake.click(card, docs.value);
    expect(picked).toMatchObject({
      toast: { type: "success", text: "已发到「Z 文档」" },
      rich: { resolved: { text: "已发到「Z 文档」" } },
    });
    await posted("zdocs", "看下首页");
    // 再点一次不会重发
    expect(fake.click(card, zwork.value)).toMatchObject({
      toast: { text: "这条消息已经发出过了" },
    });
    expect(await currentRoom()).toBe("general");
  });

  it("#前缀对上几个房间、没开卡片：列出候选，请写全再发", async () => {
    const { fake, sentText } = await setup();
    fake.emit({ text: "#z 看下首页" });
    const reply = await sentText("#z 对上了几个房间：");
    expect(reply.text).toMatch(/：(zwork、Z 文档|Z 文档、zwork)。请写全一点再发。$/u);
  });

  it("回复哪条就进哪个房间：推送、话题、回执文字都算；写在开头的去处比引用优先；引用的不去问小模型", async () => {
    const { fake, api, id, guesser, agents, posted, sentText, db } = await setup({
      answer: async () => ({ roomId: "zwork", confidence: 0.95, by: "model" }),
    });
    // 关掉智能分配，确认是靠引用定的房间
    expect(
      (await api("POST", `/api/im/connections/${id}/auto-route`, { autoRoute: false })).body,
    ).toMatchObject({ autoRoute: false });

    // proj 里 rd-omp 的结果推过来；回复这条推送进 proj
    agents.omp.send({ type: "message.send", clientMessageId: "omp-1", content: "@rd 部署好了" });
    const push = await sentText("部署好了");
    fake.emit({ text: "再检查一遍", replyToExternalId: push.externalId });
    await posted("proj", "@rd-omp 再检查一遍");

    // 在这条推送开出的话题里接着说：回复的是话题里 Hive 不认得的一条，按话题最开始那条
    const before = db.latestSeq("proj");
    fake.emit({
      text: "话题里接着问",
      replyToExternalId: "someone-else",
      rootExternalId: push.externalId,
      threadId: "omt_1",
      context: {
        items: [{ relation: "parent", externalId: "someone-else", sender: "rd", text: "部署材料" }],
      },
    });
    const follow = await until(() =>
      db.getMessages("proj", before).find((item) => item.senderName === "rd"),
    );
    expect(follow.content).toContain("@rd-omp 话题里接着问");
    expect(follow.content).toContain("部署材料");
    expect(db.invocationsForMessage(follow.id).map((task) => task.agentName)).toEqual(["rd-omp"]);

    // 「已发到房间」这类回执文字也认得
    fake.emit({ text: "#zwork 先记一下" });
    await posted("zwork", "先记一下");
    const ack = await sentText("已发到房间「zwork」");
    fake.emit({ text: "补充一句", replyToExternalId: ack.externalId });
    await posted("zwork", "补充一句");

    // 回复 proj 的推送、开头又写了 #zwork：按写的
    fake.emit({ text: "#zwork 这个也看下", replyToExternalId: push.externalId });
    await posted("zwork", "这个也看下");

    // 智能分配开着时，引用了推送的也不去猜
    await api("POST", `/api/im/connections/${id}/auto-route`, { autoRoute: true });
    fake.emit({ text: "那订单接口的超时呢", replyToExternalId: push.externalId });
    await posted("proj", "@rd-omp 那订单接口的超时呢");
    expect(guesser.calls).toHaveLength(0);
  });

  it("智能分配：小模型有把握就分过去并附「改投」，粘住 15 分钟；拿不准、太短留在当前房间", async () => {
    let answer: RoomGuess | "unsure" = { roomId: "zwork", confidence: 0.9, by: "model" };
    const { fake, clock, guesser, rd, posted, currentRoom } = await setup({
      cards: true,
      answer: async () => answer,
    });
    rd.zwork!.send({ type: "message.send", clientMessageId: "z-1", content: "订单服务加了重试" });
    await posted("zwork", "订单服务加了重试");

    fake.emit({ text: "订单接口又超时了，帮我看下" });
    const moved = await posted("zwork", "订单接口又超时了，帮我看下");
    // 问小模型时带上各房间在聊什么，当前房间是 general
    expect(guesser.calls).toHaveLength(1);
    const input = guesser.calls[0]!;
    expect(input.currentRoomId).toBe("general");
    expect(input.rooms.map((room) => room.id).sort()).toEqual([
      "general",
      "proj",
      "zdocs",
      "zwork",
    ]);
    expect(input.rooms.find((room) => room.id === "zwork")!.recent).toEqual([
      "rd: 订单服务加了重试",
    ]);
    // 没有进度卡片：一张小卡片说去了哪，带「改投」
    const hint = await until(() =>
      fake.sent.find((item) => item.rich?.title === "已自动发到「zwork」"),
    );
    expect(hint.rich!.actions).toEqual([
      expect.objectContaining({
        label: "改投到别的房间",
        value: { do: "reroute", message: moved.id },
      }),
    ]);
    expect(await currentRoom()).toBe("general");

    // 15 分钟内接着说：留在 zwork，不再问小模型，也不再提示
    const hints = fake.sent.length;
    fake.emit({ text: "顺便看下重试次数" });
    await posted("zwork", "顺便看下重试次数");
    expect(guesser.calls).toHaveLength(1);
    expect(fake.sent.slice(hints).some((item) => item.rich?.title?.startsWith("已自动发到"))).toBe(
      false,
    );

    // 过了 15 分钟：重新判断；拿不准留在当前房间
    clock.offset += 16 * 60_000;
    answer = "unsure";
    fake.emit({ text: "下午的周会改到几点了" });
    await posted("general", "下午的周会改到几点了");
    expect(guesser.calls).toHaveLength(2);

    // 置信度不够也留下；太短的不问
    clock.offset += 16 * 60_000;
    answer = { roomId: "proj", confidence: 0.5, by: "model" };
    fake.emit({ text: "这个需求要不要做" });
    await posted("general", "这个需求要不要做");
    clock.offset += 16 * 60_000;
    fake.emit({ text: "好的" });
    await posted("general", "好的");
    expect(guesser.calls).toHaveLength(3);
  });

  it("自动分过去的房间有提问在等：只有引用提问、回选项字母才算作答，其余当普通消息并说一声；进当前房间的照旧", async () => {
    let answer: RoomGuess | "unsure" = { roomId: "zwork", confidence: 0.9, by: "model" };
    const { fake, clock, guesser, agents, posted, ask } = await setup({
      cards: true,
      answer: async () => answer,
    });
    const first = await ask("zwork", agents.codex, "rd-codex", "订单服务发到哪个环境？");

    // 小模型分到 zwork：房间是猜的，不再顺手当成对 zwork 提问的回答
    fake.emit({ text: "订单接口又超时了，帮我看下" });
    const plainMessage = await posted("zwork", "订单接口又超时了，帮我看下");
    expect(plainMessage.replyToMessageId).toBeUndefined();
    expect(plainMessage.answer).toBeUndefined();
    // 问小模型时，刚推来的提问单独标出来
    expect(guesser.calls[0]!.pushes).toEqual([
      expect.objectContaining({ roomId: "zwork", question: true }),
    ]);
    // 照常回「已自动发到」，带改投，并说明这条没算作回答、怎么作答
    const hint = await until(() =>
      fake.sent.find((item) => item.rich?.title === "已自动发到「zwork」"),
    );
    expect(hint.rich!.note).toContain("这条没算作回答");
    expect(hint.rich!.note).toContain("#zwork");
    expect(hint.rich!.actions).toEqual([
      expect.objectContaining({ value: { do: "reroute", message: plainMessage.id } }),
    ]);

    // 粘在 zwork（15 分钟内在聊）也一样：不算作答；粘住的平时不提示，这时也说一声
    const before = fake.sent.length;
    fake.emit({ text: "先发测试环境吧" });
    const sticky = await posted("zwork", "先发测试环境吧");
    expect(sticky.replyToMessageId).toBeUndefined();
    expect(guesser.calls).toHaveLength(1);
    const stickyHint = await until(() =>
      fake.sent.slice(before).find((item) => item.rich?.title === "已自动发到「zwork」"),
    );
    expect(stickyHint.rich!.note).toContain("这条没算作回答");

    // 回的是选项字母：算作答
    fake.emit({ text: "b" });
    const chosen = await agents.codex.next(
      (event) => event.type === "agent.mentioned" && event.message.content.startsWith("选择 B"),
    );
    expect((chosen as { message: ChatMessage }).message).toMatchObject({
      roomId: "zwork",
      replyToMessageId: first.message.id,
      answer: { selected: ["B"] },
    });

    // 引用回复了提问卡片：算作答（文字原样作为回答）
    const second = await ask("zwork", agents.codex, "rd-codex", "回滚脚本要不要一起发？");
    fake.emit({ text: "一起发，发完告诉我", replyToExternalId: second.card.externalId });
    const quoted = await posted("zwork", "一起发，发完告诉我");
    expect(quoted.replyToMessageId).toBe(second.message.id);

    // 没被分走、本来就进当前房间的：照旧，没 @ 谁就是在回答当前房间里等着的提问
    clock.offset += 16 * 60_000;
    answer = "unsure";
    const third = await ask("general", agents.helper, "helper", "周报发到哪个群？");
    const sentBefore = fake.sent.length;
    fake.emit({ text: "发到产品群就行" });
    const current = await posted("general", "发到产品群就行");
    expect(current.replyToMessageId).toBe(third.message.id);
    expect(
      fake.sent.slice(sentBefore).some((item) => item.rich?.note?.includes("没算作回答")),
    ).toBe(false);
  });

  it("分过去的没算作回答、又派了活（房间有主 Agent）：进度卡片上写明，改投在「…」里", async () => {
    const { api, fake, agents, posted, ask } = await setup({
      cards: true,
      answer: async () => ({ roomId: "zwork", confidence: 0.9, by: "model" }),
    });
    await ask("zwork", agents.codex, "rd-codex", "订单服务发到哪个环境？");
    expect(
      (await api("PATCH", "/api/rooms/zwork", { leadAgent: "rd-codex" })).body.room.leadAgent,
    ).toBe("rd-codex");
    fake.emit({ text: "订单接口又超时了，帮我看下" });
    const message = await posted("zwork", "订单接口又超时了，帮我看下");
    expect(message.replyToMessageId).toBeUndefined();
    const card = await until(() =>
      fake.sent.find((item) =>
        item.rich?.menu?.some(
          (entry) => entry.value.do === "reroute" && entry.value.message === message.id,
        ),
      ),
    );
    expect(card.rich!.note).toContain("自动分到了「zwork」");
    expect(card.rich!.note).toContain("这条没算作回答");
    // 有进度卡片就不再另发小卡片
    expect(fake.sent.some((item) => item.rich?.title === "已自动发到「zwork」")).toBe(false);
  });

  it("粘在别的房间时，在当前房间的卡片上点「继续问它」：之后直接打字发给它，卡片底部和提示对得上", async () => {
    const { fake, rd, agents, posted } = await setup({ cards: true });
    // 飞书里 @ 了只在 zwork 的 rd-codex：消息进 zwork，之后没写去处的先进 zwork（粘住）
    fake.emit({ text: "@rd-codex 查下订单接口" });
    await posted("zwork", "@rd-codex 查下订单接口");
    await agents.codex.next((event) => event.type === "agent.mentioned");
    // general 里 helper 回复房主从网页派的活，推到私聊
    rd.general!.send({
      type: "message.send",
      clientMessageId: "web-1",
      content: "@helper 看下构建",
    });
    const mentioned = await agents.helper.next((event) => event.type === "agent.mentioned");
    const trigger = (mentioned as { message: ChatMessage }).message;
    agents.helper.send({ type: "invocation.report", messageId: trigger.id, status: "running" });
    agents.helper.send({
      type: "message.send",
      clientMessageId: "helper-reply",
      content: "构建慢是缓存没命中",
      parentMessageId: trigger.id,
    });
    const card = await until(() =>
      fake.sent.find((item) => item.rich?.body?.includes("构建慢是缓存没命中")),
    );
    expect(card.rich!.footer).toBe("直接打字会发到 zwork，没选对话对象");

    // 点「继续问它」：选定的是 general 里的 helper，粘住也跟着回到 general
    expect(fake.click(card, { do: "follow", agent: "helper" })).toMatchObject({
      toast: { type: "success", text: "之后直接打字就发给 helper" },
      rich: { footer: "直接打字就是接着问它" },
    });
    fake.emit({ text: "再看一下错误日志吧" });
    await posted("general", "@helper 再看一下错误日志吧");
  });

  it("改投：撤回原房间那条（停掉任务），原样发到选的房间", async () => {
    const { fake, rd, agents, posted } = await setup({
      cards: true,
      answer: async () => ({ roomId: "proj", confidence: 0.9, by: "model" }),
    });
    fake.emit({ text: "@rd-codex 查下订单接口" });
    // @ 的 Agent 不在当前房间、只在 zwork：按写的发过去（不是猜的，不能改投）
    await posted("zwork", "@rd-codex 查下订单接口");
    await agents.codex.next((event) => event.type === "agent.mentioned");
    // 进度卡片底部写的是接着直接打字会进哪：刚和 zwork 说过话（粘住），下一条进 zwork，那里没选对话对象、也没主 Agent
    const taskCard = await until(() =>
      fake.sent.find((item) => item.rich?.steps?.some((step) => step.label.includes("rd-codex"))),
    );
    expect(taskCard.rich!.footer).toBe("直接打字会发到 zwork，没选对话对象");

    fake.emit({ text: "部署脚本还要改吗", externalId: "in-deploy" });
    // zwork 刚说过话（粘住），不问小模型
    const original = await posted("zwork", "部署脚本还要改吗");
    // 粘住的不提示，但进度卡片、提示卡片上能改投：直接点
    const picker = fake.click(
      { chatId: "chat-1", externalId: "no-card", text: "" },
      { do: "reroute", message: original.id },
    );
    expect(picker).toMatchObject({ toast: { text: "选一个房间" } });
    const card = await until(() =>
      fake.sent.find((item) => item.rich?.title === "改投到哪个房间？"),
    );
    expect(card.rich!.subtitle).toBe("现在在：zwork");
    // 原来的房间（general）排第一
    expect(card.rich!.actions![0]).toMatchObject({
      label: "general",
      value: { do: "reroute_to", room: "general" },
    });
    expect(card.rich!.actions!.some((action) => action.value.room === "zwork")).toBe(false);
    const target = card.rich!.actions!.find((action) => action.value.room === "proj")!;
    expect(fake.click(card, target.value)).toMatchObject({
      toast: { type: "success", text: "已改投到「项目」" },
    });
    await rd.zwork!.next(
      (event) => event.type === "message.deleted" && event.message.id === original.id,
    );
    const moved = await posted("proj", "部署脚本还要改吗");
    expect(moved.id).not.toBe(original.id);
    // 改投过的不能再从原来那条改投
    expect(fake.click(card, target.value)).toMatchObject({
      toast: { text: expect.stringContaining("不能改投") },
    });
  });

  type PickOptions = {
    withFile?: boolean;
    untargeted?: boolean;
    mention?: string;
    lead?: boolean;
  };

  /** 模型先分到 zwork，有主 Agent 时推送进度卡，否则发分房通知。general 已选子会话，默认选 helper。 */
  async function prepareMove({
    withFile = false,
    notification = false,
    untargeted = false,
    mention = "",
    lead = false,
    ambiguous = false,
  }: PickOptions & { notification?: boolean; ambiguous?: boolean }) {
    const ctx = await setup({
      cards: true,
      sessions: true,
      answer: async () => ({ roomId: "zwork", confidence: 0.9, by: "model" }),
    });
    const { api, fake, db, join, clock, posted, command } = ctx;
    await join("writer", "agent", "general");
    if (lead) await api("PATCH", "/api/rooms/general", { leadAgent: "helper" });
    if (!notification) await api("PATCH", "/api/rooms/zwork", { leadAgent: "rd-codex" });
    if (ambiguous) await join("helper2", "agent", "general");
    const session = db.createSession("general", "目标一");
    await command(`/session ${session}`);
    if (!untargeted) await command("/to helper");
    await command("/auto on");
    clock.offset += 16 * 60_000;
    const text = `${mention} 订单接口又超时了，帮我看下${ambiguous ? " @hel" : ""}`.trim();
    const input = fake.emit({
      text,
      ...(withFile ? { files: [{ kind: "file", key: "report" }] } : {}),
    });
    const original = await posted("zwork", text);
    const notice = await until(() =>
      fake.sent.find((item) =>
        (notification ? item.rich?.actions : item.rich?.menu)?.some(
          (entry) => entry.value.message === original.id && entry.value.do === "reroute",
        ),
      ),
    );
    fake.click(notice, { do: "reroute", message: original.id });
    const choice = await until(() =>
      fake.sent.find((item) => item.rich?.title === "改投到哪个房间？"),
    );
    const target = choice.rich!.actions!.find((action) => action.value.room === "general")!;
    expect(target.value.session).toBe(session);
    const deleteSession = async () => {
      const result = await api("DELETE", `/api/rooms/general/sessions/${session}`, {
        confirm: true,
        latestSeq: db.latestSeq("general", session),
      });
      expect(result.status).toBe(200);
    };
    const move = () => fake.click(choice, target.value);
    const refs = [input, choice.externalId, notice.externalId];
    return {
      ctx,
      move,
      command,
      session,
      input,
      text,
      original,
      notice,
      choice,
      deleteSession,
      refs,
    };
  }

  async function prepareRoomPick({
    withFile = false,
    untargeted = false,
    ambiguous = false,
    mention = ambiguous ? "@hel" : "",
    lead = false,
  }: PickOptions & { ambiguous?: boolean }) {
    const ctx = await setup({ cards: true, sessions: true });
    const { api, join, fake, db, command } = ctx;
    await api("POST", "/api/rooms", { id: "gen2", name: "gen2" });
    await join("rd", "human", "gen2");
    await join("writer", "agent", "general");
    if (lead) await api("PATCH", "/api/rooms/general", { leadAgent: "helper" });
    if (ambiguous) await join("helper2", "agent", "general");
    const session = db.createSession("general", "选房目标");
    await command(`/session ${session}`);
    if (!untargeted) await command("/to helper");
    const text = "请检查报告";
    const input = fake.emit({
      text: ["#gen", mention, text].filter(Boolean).join(" "),
      ...(withFile ? { files: [{ kind: "file", key: "report" }] } : {}),
    });
    const choice = await until(() => fake.sent.find((item) => item.replyTo === input));
    const general = choice.rich!.actions!.find((entry) => entry.value.room === "general")!;
    const move = () => fake.click(choice, general.value);
    return { ctx, command, session, input, text, choice, move, refs: [input, choice.externalId] };
  }

  describe.each(["选房", "改投"])("%s卡片校验", (kind) => {
    const prepare = kind === "选房" ? prepareRoomPick : prepareMove;
    const verifyNotSent = (pick: Awaited<ReturnType<typeof prepare>>, before: number) => {
      const { db, fake } = pick.ctx;
      expect(db.latestSeq("general")).toBe(before);
      if ("original" in pick) {
        const saved = db.getMessage(pick.original.id);
        expect(saved?.content).toBe(pick.original.content);
        expect(saved?.deletedAt).toBeUndefined();
      }
      expect(fake.download).not.toHaveBeenCalled();
    };

    it.each(["@helper", "@hel"])("点名 %s 且身份不变，仍派给原成员", async (mention) => {
      const { ctx, move, session } = await prepare({ mention, untargeted: true });
      const { db } = ctx;
      const recipient = db.findParticipant("general", "helper")!;
      expect(move()?.rich?.resolved?.ok).toBe(true);
      const messages = db.getMessages("general", 0, 10, session);
      expect(messages).toHaveLength(1);
      expect(db.invocationsForMessage(messages[0]!.id).map((task) => task.agentId)).toEqual([
        recipient.id,
      ]);
    });

    it.each([
      ["@helper", false],
      ["@helper", true],
      ["@hel", false],
      ["@hel", true],
    ] as const)("点名 %s 后成员改名，不交给同名新人（带附件 %s）", async (mention, withFile) => {
      const pick = await prepare({ withFile, mention, untargeted: true });
      const { db, fake } = pick.ctx;
      const rename = db
        .connection()
        .prepare(
          "UPDATE participants SET username = ?, username_key = ? WHERE room_id = 'general' AND username = ?",
        );
      expect(rename.run("renamed", "renamed", "helper").changes).toBe(1);
      expect(rename.run("helper", "helper", "writer").changes).toBe(1);
      const before = db.latestSeq("general");
      fake.download.mockClear();
      expect.soft(pick.move()?.toast?.type).toBe("error");
      verifyNotSent(pick, before);
    });

    it.each(["归档会话", "新增主 Agent", "更换主 Agent"])(
      "%s 后点击失败，恢复再点不补发",
      async (reason) => {
        const lead = reason === "更换主 Agent";
        const pick = await prepare({
          withFile: reason !== "新增主 Agent",
          untargeted: reason !== "归档会话",
          lead,
        });
        const { api, db, fake } = pick.ctx;
        const change = async (restore: boolean) => {
          const result =
            reason === "归档会话"
              ? await api("POST", "/api/rooms/general/sessions", {
                  id: pick.session,
                  archived: !restore,
                })
              : await api("PATCH", "/api/rooms/general", {
                  leadAgent: restore ? (lead ? "helper" : null) : "writer",
                });
          expect(result.status).toBe(200);
        };
        await change(false);
        const before = db.latestSeq("general");
        fake.download.mockClear();
        const first = pick.move();
        expect(first?.toast?.type).toBe("error");
        await change(true);
        expect.soft(pick.move()?.toast?.text).toBe(first?.toast?.text);
        verifyNotSent(pick, before);
      },
    );
  });

  it.each([
    ["选房", false],
    ["选房", true],
    ["改投", false],
    ["改投", true],
  ] as const)(
    "%s卡打开后关闭按钮，编号选人完成后首卡也更新（带附件 %s）",
    async (kind, withFile) => {
      const prepare = kind === "选房" ? prepareRoomPick : prepareMove;
      const { ctx, command, session, input, choice, move, text } = await prepare({
        withFile,
        ambiguous: true,
        untargeted: true,
      });
      const { fake, db, posted } = ctx;
      await command("/cards off");
      expect(move()?.toast?.type).toBe("info");
      const menu = await until(() =>
        fake.sent.find((item) => item.replyTo === input && item.text.includes("回复编号")),
      );
      const number = /^(\d+)\. helper$/m.exec(menu.text)?.[1];
      expect(number).toBeDefined();
      fake.emit({ text: number! });
      const message = await posted(
        "general",
        kind === "选房" ? `@helper ${text}` : text.replace("@hel", "@helper"),
      );
      expect(message.sessionId).toBe(session);
      expect(db.invocationsForMessage(message.id).map((task) => task.agentName)).toEqual([
        "helper",
      ]);
      expect(message.attachments?.length ?? 0).toBe(withFile ? 1 : 0);
      await vi.waitFor(() =>
        expect(fake.updates.get(choice.externalId)).toMatchObject({
          source: { roomId: "general", sessionId: session },
          resolved: { ok: true },
        }),
      );
    },
  );

  it.each([
    ["选房", "helper"],
    ["选房", "未选"],
    ["改投", "helper"],
    ["改投", "未选"],
  ])("%s卡打开后换会话和对象，文件仍按卡片打开时的选择（%s）投递", async (kind, target) => {
    const options = { withFile: true, untargeted: target === "未选" };
    const { ctx, command, session, move, text } =
      kind === "选房" ? await prepareRoomPick(options) : await prepareMove(options);
    await command("/session main");
    await command("/to writer");
    move();
    const posted = await until(() =>
      ctx.db.getMessages("general").find((item) => item.content.endsWith(text)),
    );
    expect(posted).toMatchObject({ sessionId: session, attachments: [{ name: "report.txt" }] });
    expect(ctx.db.invocationsForMessage(posted.id).map((task) => task.agentName)).toEqual(
      options.untargeted ? [] : [target],
    );
    ctx.fake.emit({ text: "新会话里的下一句" });
    expect((await ctx.posted("general", "@writer 新会话里的下一句")).sessionId).toBeUndefined();
  });

  it.each(["选房", "改投"])("%s后没有实际调用，引用原件或回执不自动派给后选的人", async (kind) => {
    const { ctx, command, session, refs, move, text } =
      kind === "选房"
        ? await prepareRoomPick({ untargeted: true })
        : await prepareMove({ untargeted: true });
    const { fake, db, posted } = ctx;
    expect(move()?.rich?.resolved?.ok).toBe(true);
    const original = await posted("general", text);
    expect(original.sessionId).toBe(session);
    expect(db.invocationsForMessage(original.id)).toHaveLength(0);
    await command("/session main");
    await command("/to writer");
    for (const ref of refs) {
      const before = db.latestSeq("general");
      const reply = fake.emit({ replyToExternalId: ref, text: "请看一下" });
      await until(
        () =>
          fake.sent.some((item) => item.replyTo === reply) || db.latestSeq("general") !== before,
      );
      expect.soft(db.latestSeq("general"), ref).toBe(before);
      expect
        .soft(fake.sent.find((item) => item.replyTo === reply)?.text ?? "", ref)
        .toMatch(/@|点名/);
      fake.emit({ rootExternalId: ref, threadId: "thread", text: "@helper 请看一下" });
      const named = await posted("general", "@helper 请看一下");
      expect(named.sessionId).toBe(session);
      expect(db.invocationsForMessage(named.id).map((task) => task.agentName)).toEqual(["helper"]);
    }
  });

  it.each([false, true])(
    "先选房再选人，首张卡等待最终结果且可引用（带附件 %s）",
    async (withFile) => {
      const { ctx, command, session, input, choice, move, text } = await prepareRoomPick({
        withFile,
        ambiguous: true,
        untargeted: true,
      });
      const { fake, db, posted } = ctx;
      const first = move();
      expect
        .soft(first?.toast)
        .toMatchObject({ type: "info", text: expect.stringMatching(/选人|选择 Agent/) });
      expect.soft(first?.rich?.resolved).toBeUndefined();
      expect(move()?.toast).toEqual(first?.toast);
      const agents = await until(() =>
        fake.sent.find(
          (item) =>
            item.replyTo === input &&
            item.rich?.actions?.some((entry) => entry.value.do === "pick"),
        ),
      );
      expect(db.getMessages("general").filter((item) => item.content.endsWith(text))).toHaveLength(
        0,
      );
      expect(fake.download).not.toHaveBeenCalled();
      const selected = agents.rich!.actions!.find((entry) => entry.value.agent === "helper")!;
      const second = fake.click(agents, selected.value);
      // 飞书重复回调不能让已发出或仍在上传的卡片改成失败，也不能再次下载。
      expect(fake.click(agents, selected.value)?.rich).toBeUndefined();
      const original = await posted("general", `@helper ${text}`);
      expect(original.sessionId).toBe(session);
      expect(db.invocationsForMessage(original.id).map((task) => task.agentName)).toEqual([
        "helper",
      ]);
      expect(original.attachments?.length ?? 0).toBe(withFile ? 1 : 0);
      expect(fake.download).toHaveBeenCalledTimes(withFile ? 1 : 0);
      expect(db.getMessages("general").filter((item) => item.content.endsWith(text))).toHaveLength(
        1,
      );
      await vi.waitFor(() => {
        for (const card of [
          fake.updates.get(choice.externalId),
          second?.rich ?? fake.updates.get(agents.externalId),
        ]) {
          expect(card).toMatchObject({
            source: { roomId: "general", sessionId: session },
            resolved: { ok: true },
          });
        }
      });
      await command("/session main");
      await command("/to writer");
      for (const replyToExternalId of [choice.externalId, agents.externalId, input]) {
        fake.emit({ text: "确认结果", replyToExternalId });
        const message = await posted("general", "@helper 确认结果");
        expect(message.sessionId).toBe(session);
        expect(db.invocationsForMessage(message.id).map((task) => task.agentName)).toEqual([
          "helper",
        ]);
      }
    },
  );

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "主 Agent 接手时，选人回执和重复点击都显示实际收件人（先选房 %s，带附件 %s）",
    async (pickRoom, withFile) => {
      const { fake, api, db, agents, join, posted, command } = await setup({
        cards: true,
        sessions: true,
      });
      const writer = await join("writer", "agent", "general");
      await join("helper2", "agent", "general");
      if (pickRoom) {
        await api("POST", "/api/rooms", { id: "gen2", name: "gen2" });
        await join("rd", "human", "gen2");
      }
      const session = db.createSession("general", "交接");
      await command(`/session ${session}`);
      const input = fake.emit({
        text: pickRoom ? "#gen @hel 复核" : "@hel 复核",
        ...(withFile ? { files: [{ kind: "file", key: "report" }] } : {}),
      });
      const roomCard = pickRoom
        ? await until(() => fake.sent.find((item) => item.replyTo === input))
        : undefined;
      if (roomCard) {
        const general = roomCard.rich!.actions!.find((entry) => entry.value.room === "general")!;
        expect(fake.click(roomCard, general.value)?.toast?.type).toBe("info");
      }
      const picker = await until(() =>
        fake.sent.find(
          (item) =>
            item.replyTo === input &&
            item.rich?.actions?.some((entry) => entry.value.do === "pick"),
        ),
      );
      agents.helper.socket.close();
      await until(() => db.findParticipant("general", "helper")?.status === "offline");
      await api("PATCH", "/api/rooms/general", { leadAgent: "writer" });
      // 让离线超过两分钟，只有此房间的模拟成员使用过去的时间。
      db.connection()
        .prepare("UPDATE participants SET last_seen_at = ? WHERE id = ?")
        .run(
          new Date(Date.now() - 150_000).toISOString(),
          db.findParticipant("general", "helper")!.id,
        );
      const select = picker.rich!.actions!.find((entry) => entry.value.agent === "helper")!;
      const click = () => fake.click(picker, select.value);
      const result = click();
      const message = await posted("general", "@helper 复核");
      expect(message.sessionId).toBe(session);
      expect(db.invocationsForMessage(message.id).map((task) => task.agentName)).toEqual([
        "writer",
      ]);
      await writer.next(
        (event) => event.type === "agent.mentioned" && event.message.id === message.id,
      );
      expect(message.attachments?.length ?? 0).toBe(withFile ? 1 : 0);
      const receipt = { resolved: { ok: true, text: "已发给 writer" } };
      await vi.waitFor(() => {
        expect(result?.rich ?? fake.updates.get(picker.externalId)).toMatchObject(receipt);
        if (roomCard) expect(fake.updates.get(roomCard.externalId)).toMatchObject(receipt);
      });
      expect(click()?.toast).toEqual({ type: "info", text: receipt.resolved.text });
      expect(fake.download).toHaveBeenCalledTimes(withFile ? 1 : 0);
    },
  );

  it("选好房间后子会话被归档，选人失败同时更新两张卡片，原输入不能被追问补投", async () => {
    const { ctx, command, session, input, choice, move } = await prepareRoomPick({
      withFile: true,
      ambiguous: true,
    });
    const { fake, db, api } = ctx;
    expect(move()?.toast?.type).toBe("info");
    const agents = await until(() =>
      fake.sent.find(
        (item) =>
          item.replyTo === input && item.rich?.actions?.some((entry) => entry.value.do === "pick"),
      ),
    );
    const selected = agents.rich!.actions!.find((entry) => entry.value.agent === "helper")!;
    await command("/session main");
    await command("/to writer");
    expect(
      (await api("POST", "/api/rooms/general/sessions", { id: session, archived: true })).status,
    ).toBe(200);
    const before = db.latestSeq("general");
    const result = fake.click(agents, selected.value);
    expect(result?.rich?.resolved?.ok).toBe(false);
    await vi.waitFor(() => expect(fake.updates.get(choice.externalId)?.resolved?.ok).toBe(false));
    expect(
      (await api("POST", "/api/rooms/general/sessions", { id: session, archived: false })).status,
    ).toBe(200);
    const repeated = fake.click(agents, selected.value);
    expect(repeated?.toast?.text).toBe(result?.rich?.resolved?.text);
    expect(repeated?.rich).toBeUndefined();
    for (const replyToExternalId of [choice.externalId, agents.externalId, input]) {
      const ref = fake.emit({ text: "继续", replyToExternalId });
      await until(() => fake.sent.find((item) => item.replyTo === ref));
    }
    expect(db.latestSeq("general")).toBe(before);
    expect(fake.download).not.toHaveBeenCalled();
  });

  it.each([
    ["进度卡", "正常"],
    ["进度卡", "归档"],
    ["进度卡", "删除"],
    ["分房通知", "正常"],
    ["分房通知", "归档"],
  ])("改投后引用旧%s、结果卡或原输入，目标子会话%s时不误派", async (kind, state) => {
    const { ctx, move, command, session, input, text, notice, choice, deleteSession } =
      await prepareMove({ notification: kind === "分房通知" });
    const { db, api, fake, posted, agents } = ctx;
    expect(move()?.rich?.resolved?.text).toContain("目标一");
    const moved = await posted("general", `@helper ${text}`);
    expect(moved.sessionId).toBe(session);

    await agents.helper.next(
      (event) => event.type === "agent.mentioned" && event.message.id === moved.id,
    );
    agents.helper.send({ type: "invocation.report", messageId: moved.id, status: "completed" });
    await until(() => db.invocationsForMessage(moved.id)[0]?.status === "completed");
    await command("/session main");
    await command("/to writer");
    if (state === "归档") {
      expect(
        (await api("POST", "/api/rooms/general/sessions", { id: session, archived: true })).status,
      ).toBe(200);
    } else if (state === "删除") {
      await deleteSession();
    }
    expect.soft(fake.updates.get(notice.externalId)?.resolved).toMatchObject({
      ok: true,
      text: expect.stringContaining("已改投"),
    });
    // 飞书可能仅提供 parent_id，也可能只给出话题根消息。
    const followups = [
      { replyToExternalId: input },
      { replyToExternalId: notice.externalId, rootExternalId: input },
      { replyToExternalId: notice.externalId, rootExternalId: notice.externalId },
      { replyToExternalId: choice.externalId },
      { rootExternalId: choice.externalId, threadId: "topic" },
    ];
    for (const [index, ref] of followups.entries()) {
      const suffix = `改投后追问${index}`;
      const incoming = fake.emit({ text: suffix, ...ref });
      const follow = () =>
        ["general", "zwork"]
          .flatMap((room) => db.getMessages(room))
          .find((item) => item.content.endsWith(suffix));
      await until(() => !!follow() || fake.sent.some((item) => item.replyTo === incoming));
      const message = follow();
      if (state === "正常") {
        expect.soft(message, suffix).toMatchObject({ roomId: "general", sessionId: session });
        expect
          .soft(
            message && db.invocationsForMessage(message.id).map((task) => task.agentName),
            suffix,
          )
          .toEqual(["helper"]);
      } else {
        expect.soft(message, suffix).toBeUndefined();
        expect
          .soft(fake.sent.find((item) => item.replyTo === incoming)?.text ?? "", suffix)
          .toMatch(/会话/);
      }
    }
  });

  async function failedMove() {
    const task = await prepareMove({});
    const { fake, agents, db, rd } = task.ctx;
    const messageId = task.original.id;
    agents.codex.send({ type: "invocation.report", messageId, status: "failed", detail: "异常" });
    const alert = await until(() => fake.sent.find((item) => item.rich?.tone === "danger"));
    expect(alert.externalId).not.toBe(task.notice.externalId);
    const recall = async () => {
      rd.zwork!.send({ type: "message.delete", messageId });
      await until(() => db.getMessage(messageId)?.deletedAt);
    };
    return { ...task, alertId: alert.externalId, recall };
  }

  it.each(["回复进度卡下载附件", "引用原输入等待选人"])(
    "失败任务在%s期间改投，原先的追问不再送到旧房间",
    async (stage) => {
      const { ctx, move, original, session, input, notice } = await failedMove();
      const { db, fake, join } = ctx;
      if (stage === "回复进度卡下载附件") {
        let resume!: () => void;
        fake.download.mockImplementationOnce(async () => {
          await new Promise<void>((resolve) => {
            resume = resolve;
          });
          return { name: "report.txt", data: Buffer.from("test") };
        });
        const id = fake.emit({
          text: "补充文件",
          replyToExternalId: notice.externalId,
          files: [{ kind: "file", key: "report" }],
        });
        await until(() => !!resume);
        try {
          expect(move()?.rich?.resolved?.ok).toBe(true);
        } finally {
          resume();
        }
        await until(() => fake.sent.find((item) => item.replyTo === id));
      } else {
        await join("rd-coder", "agent", "zwork");
        const id = fake.emit({ text: "请 @rd-cod 跟进", replyToExternalId: input });
        const picker = await until(() => fake.sent.find((item) => item.replyTo === id));
        const choice = picker.rich!.actions!.find((item) => item.value.agent === "rd-codex")!;
        expect(move()?.rich?.resolved?.ok).toBe(true);
        expect.soft(fake.click(picker, choice.value)?.rich?.resolved?.ok).toBe(false);
      }
      expect(db.getMessage(original.id)?.deletedAt).toBeTruthy();
      expect(db.getMessages("zwork", original.seq)).toEqual([]);
      expect(db.getMessages("general")).toMatchObject([
        { sessionId: session, mentions: ["helper"] },
      ]);
    },
  );

  it.each(["撤回", "改投", "改投后归档", "改投后删除"])(
    "失败任务%s，不能从独立的失败提醒把文字和文件派回旧房间",
    async (state) => {
      const { ctx, move, original, session, refs, input, alertId, recall, deleteSession } =
        await failedMove();
      const { db, fake, api, command, agents } = ctx;
      if (state === "撤回") await recall();
      else {
        expect(move()?.rich?.resolved?.ok).toBe(true);
        const target = db.getMessages("general", 0, 1, session)[0]!;
        await agents.helper.next(
          (event) => event.type === "agent.mentioned" && event.message.id === target.id,
        );
        agents.helper.send({
          type: "invocation.report",
          messageId: target.id,
          status: "completed",
        });
        await until(() => db.invocationsForMessage(target.id)[0]?.status === "completed");
        if (state === "改投后归档") {
          const result = await api("POST", "/api/rooms/general/sessions", {
            id: session,
            archived: true,
          });
          expect(result.status).toBe(200);
        } else if (state === "改投后删除") await deleteSession();
      }
      expect(db.getMessage(original.id)?.deletedAt).toBeTruthy();
      await command("/session main");
      await command("/to writer");
      // 进度卡、改投结果和原始输入都能指向新任务。失败提醒属于旧调用。
      if (state === "改投") {
        for (const [index, replyToExternalId] of refs.entries()) {
          const text = `改投后继续处理${index}`;
          fake.emit({ text, replyToExternalId });
          const message = await until(() =>
            db.getMessages("general").find((item) => item.content.endsWith(text)),
          );
          expect(message.sessionId).toBe(session);
          expect(db.invocationsForMessage(message.id).map((task) => task.agentName)).toEqual([
            "helper",
          ]);
        }
      }
      const latest = () => [db.latestSeq("general"), db.latestSeq("zwork")];
      const before = latest();
      for (const ref of [
        { replyToExternalId: alertId },
        { rootExternalId: alertId },
        { replyToExternalId: alertId, rootExternalId: input, threadId: "topic" },
      ]) {
        for (const file of [false, true]) {
          const id = fake.emit({
            ...ref,
            text: file ? "" : "旧提醒追问",
            ...(file ? { files: [{ kind: "file", key: "private" }] } : {}),
          });
          await until(() => fake.sent.find((item) => item.replyTo === id));
        }
      }
      expect(fake.download).not.toHaveBeenCalled();
      expect(latest()).toEqual(before);
    },
  );

  it("回复失败提醒后等待选人，原任务撤回则不再下载或派发", async () => {
    const { ctx, alertId, recall } = await failedMove();
    const { db, fake, join } = ctx;
    await join("rd-coder", "agent", "zwork");
    const before = db.latestSeq("zwork");
    const id = fake.emit({
      text: "请 @rd-cod 跟进",
      replyToExternalId: alertId,
      files: [{ kind: "file", key: "report" }],
    });
    const picker = await until(() => fake.sent.find((item) => item.replyTo === id));
    expect(picker.rich?.picker, picker.text).toBe(true);
    const choice = picker.rich!.actions!.find((item) => item.value.agent === "rd-codex")!;
    await recall();
    expect(fake.click(picker, choice.value)?.rich?.resolved?.ok).toBe(false);
    expect(fake.download).not.toHaveBeenCalled();
    expect(db.latestSeq("zwork")).toBe(before);
  });

  it.each([false, true])("回复失败提醒，下载附件时核对原件（途中撤回 %s）", async (withdraw) => {
    const { ctx, alertId, recall, original } = await failedMove();
    const { db, fake, agents } = ctx;
    const before = db.latestSeq("zwork");
    if (withdraw) {
      fake.download.mockImplementationOnce(async () => {
        await recall();
        return { name: "report.txt", data: Buffer.from("test") };
      });
    }
    const id = fake.emit({
      text: "跟进失败任务",
      replyToExternalId: alertId,
      files: [{ kind: "file", key: "report" }],
    });
    await until(() => fake.sent.find((item) => item.replyTo === id));
    expect(Boolean(db.getMessage(original.id)?.deletedAt)).toBe(withdraw);
    expect(fake.download).toHaveBeenCalledTimes(1);
    expect(db.getMessages("general")).toHaveLength(0);
    const messages = db.getMessages("zwork", before);
    expect(messages).toHaveLength(withdraw ? 0 : 1);
    if (!withdraw) {
      const message = messages[0]!;
      expect(message.attachments).toHaveLength(1);
      await agents.codex.next(
        (event) => event.type === "agent.mentioned" && event.message.id === message.id,
      );
    }
  });

  it("旧任务进度更新迟到也不会盖掉改投结果，引用仍进目标子会话并允许点名换人", async () => {
    const { ctx, move, command, session, original, notice } = await prepareMove({});
    const { fake, agents, db } = ctx;
    // 已展开改投选项，原任务恰好完成，飞书还没应用这次更新。
    let resume!: () => void;
    let applied = false;
    fake.updateRich.mockImplementationOnce(async (id, rich) => {
      await new Promise<void>((resolve) => {
        resume = resolve;
      });
      fake.updates.set(id, rich);
      applied = true;
    });
    agents.codex.send({ type: "invocation.report", messageId: original.id, status: "completed" });
    await until(() => !!resume);
    try {
      expect(fake.updateRich).toHaveBeenCalledWith(
        notice.externalId,
        expect.objectContaining({ steps: [expect.objectContaining({ state: "done" })] }),
      );
      expect(move()?.rich?.resolved?.text).toContain("目标一");
    } finally {
      resume();
    }
    await vi.waitFor(() => {
      expect(applied).toBe(true);
      expect(fake.updates.get(notice.externalId)?.resolved).toMatchObject({
        ok: true,
        text: expect.stringContaining("已改投"),
      });
    });
    await command("/session main");
    for (const [selected, text, agent] of [
      ["writer", "跟进订单", "helper"],
      ["helper", "writer 看看", "writer"],
    ] as const) {
      await command(`/to ${selected}`);
      fake.emit({ replyToExternalId: notice.externalId, text });
      const message = await until(() =>
        db.getMessages("general").find((item) => item.content.endsWith(text)),
      );
      expect(message.sessionId).toBe(session);
      expect(db.invocationsForMessage(message.id).map((task) => task.agentName)).toEqual([agent]);
    }
  });

  it.each(["选房前", "附件下载中"])(
    "%s设置主 Agent，原本没选人的文件不能派给后来的人",
    async (when) => {
      const { ctx, move, choice, text } = await prepareRoomPick({
        withFile: true,
        untargeted: true,
      });
      const { api, db, fake } = ctx;
      const setLead = async () => {
        const result = await api("PATCH", "/api/rooms/general", { leadAgent: "writer" });
        expect(result.status).toBe(200);
      };
      if (when === "选房前") {
        await setLead();
        expect(move()?.toast?.type).toBe("error");
        expect(fake.download).not.toHaveBeenCalled();
      } else {
        let resume!: () => void;
        fake.download.mockImplementationOnce(async () => {
          await new Promise<void>((resolve) => {
            resume = resolve;
          });
          return { name: "report.txt", data: Buffer.from("test") };
        });
        move();
        await until(() => !!resume);
        try {
          await setLead();
        } finally {
          resume();
        }
        const card = await until(() => fake.updates.get(choice.externalId));
        expect.soft(card.resolved?.ok).toBe(false);
        expect(fake.download).toHaveBeenCalledTimes(1);
      }
      expect(db.getMessages("general").some((item) => item.content.endsWith(text))).toBe(false);
    },
  );

  it("改投期间目标子会话被删，重下附件完成后两张卡都更新为未发送", async () => {
    const { ctx, notice, choice, move, text, deleteSession } = await prepareMove({
      withFile: true,
    });
    const { db, fake } = ctx;
    expect(fake.download).toHaveBeenCalledTimes(1);
    let resume!: () => void;
    fake.download.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        resume = resolve;
      });
      return { name: "report.txt", data: Buffer.from("test") };
    });
    const result = move();
    await until(() => !!resume);
    try {
      expect(result?.toast?.text).toContain("正在处理");
      expect(result?.rich).toBeUndefined();
      await deleteSession();
    } finally {
      resume();
    }
    await vi.waitFor(() => {
      for (const card of [notice, choice]) {
        expect(fake.updates.get(card.externalId)?.resolved, card.externalId).toMatchObject({
          ok: false,
          text: expect.stringContaining("没发出"),
        });
      }
    });
    expect(db.getMessages("general").some((message) => message.content.endsWith(text))).toBe(false);
  });

  it("小模型超时、失败：按关键词匹配，再对不上进当前房间；连续失败两次先只用关键词", async () => {
    const { fake, clock, guesser, posted } = await setup({
      answer: (_input, signal) =>
        new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined))),
    });
    fake.emit({ text: "rd-codex 那边的订单接口又挂了" });
    // 80ms 超时后关键词匹配：写到了只在 zwork 里的 Agent（开头写名字照旧算叫它）
    await posted("zwork", "@rd-codex 那边的订单接口又挂了");
    expect(guesser.calls).toHaveLength(1);

    // 过了粘住的时间又失败：关键词也对不上，进当前房间
    clock.offset += 16 * 60_000;
    guesser.answer = async () => {
      throw new Error("boom");
    };
    fake.emit({ text: "大家今天几点下班" });
    await posted("general", "大家今天几点下班");
    expect(guesser.calls).toHaveLength(2);

    // 连续两次失败：先只用关键词，不再等小模型
    clock.offset += 16 * 60_000;
    fake.emit({ text: "zwork 的日志再看下" });
    await posted("zwork", "zwork 的日志再看下");
    expect(guesser.calls).toHaveLength(2);
  });

  it("粘住的时候，消息里直接写到别的房间就换过去（不问小模型）", async () => {
    const { fake, guesser, posted } = await setup({ cards: true });
    fake.emit({ text: "#zwork 订单接口超时了" });
    await posted("zwork", "订单接口超时了");
    fake.emit({ text: "项目那边的部署也看下" });
    await posted("proj", "项目那边的部署也看下");
    await until(() => fake.sent.find((item) => item.rich?.title === "已自动发到「项目」"));
    // 写到的是当前房间：回当前房间
    fake.emit({ text: "general 里再说一声" });
    await posted("general", "general 里再说一声");
    expect(guesser.calls).toHaveLength(0);
  });

  it("小模型慢的时候，后面的消息排队，按发来的顺序进房间", async () => {
    let release: (() => void) | undefined;
    const { fake, rd, posted } = await setup({
      answer: () =>
        new Promise((resolve) => {
          release = () => resolve({ roomId: "zwork", confidence: 0.9, by: "model" });
        }),
    });
    fake.emit({ text: "订单接口又超时了" });
    await until(() => release);
    fake.emit({ text: "#zwork 第二条" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    // 第一条还没定下来，第二条也还没进去
    expect(
      rd.zwork!.events.some(
        (event) => event.type === "message.created" && event.message.content === "第二条",
      ),
    ).toBe(false);
    release!();
    const first = await posted("zwork", "订单接口又超时了");
    const second = await posted("zwork", "第二条");
    expect(first.seq).toBeLessThan(second.seq);
  });

  async function pauseGuess(
    { command, fake, clock, guesser }: Awaited<ReturnType<typeof setup>>,
    message: Pick<ImInbound, "text" | "files"> = { text: "请整理一份阶段性报告" },
    roomId = "zwork",
  ) {
    await command("/auto on");
    clock.offset += 17 * 60_000;
    let release!: () => void;
    guesser.answer = () =>
      new Promise((resolve) => {
        release = () => resolve({ roomId, confidence: 0.9, by: "model" });
      });
    const input = fake.emit(message);
    await until(() => release);
    return { input, release };
  }

  it.each(["正在分房的原件", "排队的普通文字", "排队的合并转发", "仍待手动选房的原件"])(
    "自动分房时立即追问%s，只有原件成功入库才按原收件人派发",
    async (stage) => {
      const ctx = await setup({ cards: true, sessions: true });
      const { fake, api, id, db, command } = ctx;
      const store = new ImStore(db.connection(), SecretBox.open(undefined));
      await api("PATCH", "/api/rooms/zwork", { leadAgent: "rd-codex" });
      await command("/to helper");
      const { input, release } = await pauseGuess(ctx);
      const pending = stage === "仍待手动选房的原件";
      const queued = stage.startsWith("排队");
      const mergedForwardId = stage === "排队的合并转发" ? "om_record" : undefined;
      let original = input;
      if (pending) original = fake.emit({ text: "#z 请核对数据" });
      if (queued)
        original = fake.emit({
          text: "#proj @rd-omp 归纳一下" + (mergedForwardId ? "\n\n转发记录" : ""),
          ...(mergedForwardId ? { mergedForwardId } : {}),
        });
      const parent = mergedForwardId ?? original;
      const follow = fake.emit({ replyToExternalId: parent, text: "请再加一项" });
      const file = fake.emit({
        rootExternalId: original,
        threadId: "topic",
        text: "",
        files: [{ kind: "file", key: "report" }],
      });
      try {
        await until(() => store.inboundId(id, file));
        expect(store.messageForExternal(id, original)).toBeUndefined();
        expect(fake.download).not.toHaveBeenCalled();
      } finally {
        release();
      }
      await until(() =>
        [original, follow, file].every((ext) => fake.sent.some((item) => item.replyTo === ext)),
      );
      expect(db.getMessages("general")).toEqual([]);
      if (pending) {
        expect(fake.download).not.toHaveBeenCalled();
        expect(db.getMessages("zwork")).toHaveLength(1);
        for (const ext of [original, follow, file])
          expect(store.messageForExternal(id, ext)).toBeUndefined();
        return;
      }
      const room = queued ? "proj" : "zwork";
      const recipient = db.findParticipant(room, queued ? "rd-omp" : "rd-codex")!;
      const first = store.messageForExternal(id, original);
      expect(first).toBeDefined();
      expect(fake.download).toHaveBeenCalledTimes(1);
      const messages = db.getMessages(room);
      expect(messages).toHaveLength(3);
      expect(messages[0]!.id).toBe(first);
      expect(messages[1]!.content).toContain("请再加一项");
      expect(messages[2]!.attachments).toMatchObject([{ name: "report.txt" }]);
      for (const message of messages) {
        if (message.id !== first) expect(message.quote?.messageId).toBe(first);
        expect(db.invocationsForMessage(message.id).map((task) => task.agentId)).toEqual([
          recipient.id,
        ]);
      }
    },
  );

  it("话题补读跨过自动选房完成，只认本私聊排队原件，不能借另一聊天的登记放行", async () => {
    const ctx = await setup({ cards: true, sessions: true });
    const { fake, api, db, command } = ctx;
    await api("PATCH", "/api/rooms/zwork", { leadAgent: "rd-codex" });
    await command("/to helper");
    const { input, release } = await pauseGuess(ctx);
    const events = fake.events!;
    const local = events.quoteStamp!(input, "chat-1");
    const outside = events.quoteStamp!(input, "chat-2");
    release();
    await until(() => fake.sent.some((item) => item.replyTo === input));
    for (const [chatId, stamp] of [
      ["chat-1", local],
      ["chat-2", outside],
    ] as const) {
      events.onMessage(
        {
          chatId,
          chatType: "p2p",
          senderId: "owner-open-id",
          externalId: "reply-" + chatId,
          replyToExternalId: input,
          threadId: "topic",
          text: "",
          files: [{ kind: "file", key: chatId }],
        },
        undefined,
        stamp,
      );
      await until(() => fake.sent.some((item) => item.replyTo === "reply-" + chatId));
    }
    expect(fake.download).toHaveBeenCalledOnce();
    expect(fake.download).toHaveBeenCalledWith(
      "reply-chat-1",
      expect.objectContaining({ key: "chat-1" }),
    );
    const [original, reply] = db.getMessages("zwork");
    expect(reply?.quote?.messageId).toBe(original?.id);
    expect(db.invocationsForMessage(reply!.id).map((task) => task.agentName)).toEqual(["rd-codex"]);
    expect(db.getMessages("general")).toEqual([]);
  });

  it("跨房点名等待期间简写变成另一成员的全名，要重新点名才发送附件", async () => {
    const ctx = await setup({ cards: true, sessions: true });
    const { fake, db, id, join } = ctx;
    const store = new ImStore(db.connection(), SecretBox.open(undefined));
    const { release } = await pauseGuess(ctx);
    const send = () => fake.emit({ text: "@rd-o 复核", files: [{ kind: "file", key: "report" }] });
    const stale = send();
    try {
      await until(() => store.inboundId(id, stale));
      // 原先唯一命中 rd-omp。后来出现更优先的全名匹配，房间没变，收件人却变了。
      await join("rd-o", "agent", "proj");
    } finally {
      release();
    }
    await until(() => fake.sent.some((item) => item.replyTo === stale));
    expect(db.getMessages("proj")).toEqual([]);
    expect(fake.download).not.toHaveBeenCalled();
    expect(store.messageForExternal(id, stale)).toBeUndefined();
    const retry = send();
    const message = await until(() => store.messageForExternal(id, retry));
    expect(db.invocationsForMessage(message).map((task) => task.agentName)).toEqual(["rd-o"]);
    expect(fake.download).toHaveBeenCalledTimes(1);
    expect(fake.download).toHaveBeenCalledWith(retry, expect.objectContaining({ key: "report" }));
  });

  async function replaceAgent(
    { db, join }: Awaited<ReturnType<typeof setup>>,
    peer: Peer,
    room: string,
    name: string,
  ) {
    const original = db.findParticipant(room, name)!;
    peer.socket.close();
    await until(() => db.getParticipant(original.id)?.status === "offline");
    const agent = db.createLocalAgent({
      provider: "codex",
      name,
      access: "read-only",
      cwd: null,
      model: null,
    });
    db.renameLocalAgent(agent.id, "renamed");
    await join("renamed", "agent", room);
    return join(name, "agent", room);
  }

  describe.each(["本条自动分房", "普通原件排队", "合并转发排队", "合并转发补读"])(
    "%s时异房同名不影响点名，目标房间换人则拒发",
    (stage) => {
      it.each(["异房新增", "本房替换"])("%s同名成员", async (change) => {
        const ctx = await setup({ cards: true, sessions: true });
        const { fake, db, id, agents, sentText, join } = ctx;
        const store = new ImStore(db.connection(), SecretBox.open(undefined));
        const helper = db.findParticipant("general", "helper")!;
        const text = "请 @helper 看看季度进度";
        const files: ImInbound["files"] = [{ kind: "image", key: "report" }];
        const replace = change === "本房替换";
        const changeMember = async () => {
          if (replace) await replaceAgent(ctx, agents.helper, "general", "helper");
          else await join("helper", "agent", "proj");
          expect(fake.download).not.toHaveBeenCalled();
        };
        const replies: string[] = [];
        let parentId: string | undefined;
        if (stage === "本条自动分房") {
          const { input, release } = await pauseGuess(ctx, { text, files }, "general");
          replies.push(input);
          try {
            await changeMember();
          } finally {
            release();
          }
        } else {
          // 话题根在 proj，直接引用的前一条稍后才会投到 general。
          agents.omp.send({ type: "message.send", clientMessageId: "root", content: "@rd 初稿" });
          const rootExternalId = (await sentText("初稿")).externalId;
          const merged = stage !== "普通原件排队";
          const post = () =>
            fake.emit({
              replyToExternalId: rootExternalId,
              externalId: "note",
              text: "#general 记录一下" + (merged ? "\n\n转发记录" : ""),
              ...(merged ? { mergedForwardId: "record" } : {}),
            });
          const inputs: ImInbound[] = (merged ? ["record", "note"] : ["note"]).map((ref) => ({
            chatId: "chat-1",
            chatType: "p2p",
            senderId: "owner-open-id",
            externalId: "reply-" + ref,
            rootExternalId,
            replyToExternalId: ref,
            text,
            ...(ref === "note" ? { files } : {}),
          }));
          replies.push(...inputs.map((message) => message.externalId));
          if (stage === "合并转发补读") {
            // 前一条仍在飞书侧补读，追问已到达，但要等原件交给中枢才会补全引用。
            const events = fake.events!;
            const checks = inputs.map((message) => events.watchMentions?.(message));
            await changeMember();
            post();
            inputs.forEach((message, i) =>
              events.onMessage(
                message,
                undefined,
                events.quoteStamp?.(message.replyToExternalId!, message.chatId),
                checks[i],
              ),
            );
          } else {
            const { release } = await pauseGuess(ctx);
            try {
              post();
              for (const input of inputs) fake.emit(input);
              expect(store.messageForExternal(id, "note")).toBeUndefined();
              await changeMember();
            } finally {
              release();
            }
          }
          parentId = await until(() => store.messageForExternal(id, "note"));
          expect(db.getMessage(parentId)?.roomId).toBe("general");
        }
        await until(() => replies.every((key) => fake.sent.some((item) => item.replyTo === key)));
        expect(fake.download).toHaveBeenCalledTimes(replace ? 0 : 1);
        for (const key of replies) {
          const messageId = store.messageForExternal(id, key);
          if (replace) {
            expect(messageId).toBeUndefined();
            expect(fake.sent.find((item) => item.replyTo === key)?.text).toMatch(/没发出/);
            continue;
          }
          expect(messageId).toBeDefined();
          const message = db.getMessage(messageId!)!;
          expect(message.roomId).toBe("general");
          expect(message.quote?.messageId).toBe(parentId);
          expect(db.invocationsForMessage(message.id).map((task) => task.agentId)).toEqual([
            helper.id,
          ]);
          const actual = await agents.helper.next(
            (event) => event.type === "agent.mentioned" && event.message.id === message.id,
          );
          if (key !== "reply-record") {
            expect(message.attachments).toHaveLength(1);
            expect(actual).toMatchObject({ message: { attachments: message.attachments } });
          }
        }
      });
    },
  );

  it.each([
    ["@helper", false],
    ["＠helper", false],
    ["@hel", false],
    ["请 @rd-omp", true],
  ] as const)(
    "引用推送点名 %s，排队换人后仅重新点名才发送文件（上一条排队发往另一房间 %s）",
    async (mention, pendingParent) => {
      const ctx = await setup({ cards: true, sessions: true });
      const { fake, db, id, command, agents, sentText, join } = ctx;
      const store = new ImStore(db.connection(), SecretBox.open(undefined));
      const room = pendingParent ? "proj" : "general";
      const name = pendingParent ? "rd-omp" : "helper";
      const original = db.findParticipant(room, name)!;
      agents.helper.send({ type: "message.send", clientMessageId: "origin", content: "@rd 初稿" });
      const push = await sentText("初稿");
      await join("writer", "agent", "general");
      await command(`/session ${db.createSession("general", "另一会话")}`);
      await command("/to writer");
      const before = db.latestSeq(room);
      const { release } = await pauseGuess(ctx);
      // 直接引用的上一条还在队列里，最终会投到 proj，不能只按已知根所在的 general 核对点名。
      const ref = pendingParent
        ? {
            replyToExternalId: fake.emit({
              text: "#proj 记录一项",
              replyToExternalId: push.externalId,
            }),
            rootExternalId: push.externalId,
          }
        : { replyToExternalId: push.externalId };
      const send = () =>
        fake.emit({
          ...ref,
          text: `${mention} 请复核这份资料`,
          files: [{ kind: "file", key: "private" }],
        });
      const stale = send();
      let retry: string;
      let recipient: Peer;
      try {
        await until(() => store.inboundId(id, stale));
        if (pendingParent)
          expect(store.messageForExternal(id, ref.replyToExternalId)).toBeUndefined();
        recipient = await replaceAgent(ctx, pendingParent ? agents.omp : agents.helper, room, name);
        // 同一队列里，第二次点名已经是新成员。
        retry = send();
        await until(() => store.inboundId(id, retry));
        expect(fake.download).not.toHaveBeenCalled();
      } finally {
        release();
      }
      const replacement = db.findParticipant(room, name)!;
      expect(replacement.id).not.toBe(original.id);
      await until(() =>
        [stale, retry].every((ext) => fake.sent.some((item) => item.replyTo === ext)),
      );
      expect(store.messageForExternal(id, stale)).toBeUndefined();
      expect(fake.download).toHaveBeenCalledTimes(1);
      expect(fake.download).toHaveBeenCalledWith(
        retry,
        expect.objectContaining({ key: "private" }),
      );
      const messages = db.getMessages(room, before);
      if (pendingParent) {
        expect(messages.shift()).toMatchObject({
          id: store.messageForExternal(id, ref.replyToExternalId),
          content: "记录一项",
        });
      }
      expect(messages).toMatchObject([
        {
          id: store.messageForExternal(id, retry),
          quote: { senderName: pendingParent ? "rd" : "renamed" },
          attachments: [{ name: "report.txt" }],
        },
      ]);
      expect(messages[0]!.sessionId).toBeUndefined();
      expect(db.invocationsForMessage(messages[0]!.id).map((task) => task.agentId)).toEqual([
        replacement.id,
      ]);
      const received = await recipient.next(
        (event) => event.type === "agent.mentioned" && event.message.id === messages[0]!.id,
      );
      expect(received).toMatchObject({
        message: { id: messages[0]!.id, attachments: messages[0]!.attachments },
      });
    },
  );

  it.each(["保留消息卡", "删除原房间", "保留失败提醒", "失败提醒过期"])(
    "等待上一条消息自动分房时%s，追问只认收到时的引用",
    async (change) => {
      const { fake, api, local, agents, command, join, db, clock, id, guesser, sentText } =
        await setup({ cards: true, sessions: true, local: true });
      const store = new ImStore(db.connection(), SecretBox.open(undefined));
      const failed = change.includes("失败提醒");
      let source: Sent;
      let root: string | undefined;
      if (failed) {
        root = fake.emit({ text: "@rd-omp 检查项目" });
        const task = await agents.omp.next((event) => event.type === "agent.mentioned");
        if (task.type !== "agent.mentioned") throw new Error("Expected agent.mentioned");
        agents.omp.send({
          type: "invocation.report",
          messageId: task.message.id,
          status: "failed",
          detail: "异常",
        });
        source = await until(() => fake.sent.find((item) => item.rich?.tone === "danger"));
      } else {
        agents.omp.send({ type: "message.send", clientMessageId: "p-1", content: "@rd 检查完了" });
        source = await sentText("检查完了");
      }
      const ref = source.externalId;
      await join("writer", "agent", "general");
      await command(`/session ${db.createSession("general", "当前会话")}`);
      await command("/to writer");
      await command("/auto on");
      // 保留每个连接最后一次投递。再推一张卡，旧提醒才会实际被回收。
      await command("/menu");
      clock.offset += 17 * 60_000;
      const before = db.latestSeq("proj");
      let release!: () => void;
      guesser.answer = () =>
        new Promise((resolve) => {
          release = () => resolve("unsure");
        });
      const blocker = fake.emit({ text: "先把下一步计划整理一下" });
      await until(() => release);
      const replies: string[] = [];
      try {
        expect(store.deliveryByExternal(id, ref)).toBeDefined();
        for (const quote of [
          { replyToExternalId: ref },
          { rootExternalId: ref },
          { replyToExternalId: ref, rootExternalId: ref },
          ...(root ? [{ replyToExternalId: ref, rootExternalId: root, threadId: "topic" }] : []),
        ]) {
          replies.push(fake.emit({ ...quote, text: "继续检查" }));
          replies.push(
            fake.emit({ ...quote, text: "", files: [{ kind: "file", key: "private" }] }),
          );
        }
        await until(() => replies.every((reply) => store.inboundId(id, reply)));
        expect(fake.download).not.toHaveBeenCalled();
        if (change === "删除原房间") {
          expect((await api("PATCH", "/api/rooms/proj", { archived: true })).status).toBe(200);
          const result = await local("POST", "/api/local/rooms/proj/delete", {
            username: "rd",
            confirmName: "项目",
          });
          expect(result.status).toBe(200);
        } else if (change === "失败提醒过期") {
          const expired = "2000-01-01T00:00:00.000Z";
          db.connection()
            .prepare("UPDATE im_deliveries SET updated_at=? WHERE external_id=?")
            .run(expired, ref);
          db.connection()
            .prepare("UPDATE im_external_rooms SET created_at=? WHERE external_id=?")
            .run(expired, ref);
          store.pruneDeliveries("2000-02-01T00:00:00.000Z");
          store.noteExternalRoom(id, "new-ack", "general");
        }
      } finally {
        release();
      }
      const keep = change.startsWith("保留");
      expect(Boolean(store.deliveryByExternal(id, ref))).toBe(keep);
      if (!keep) expect(store.externalRoute(id, ref)).toBeUndefined();
      if (root) expect(store.messageForExternal(id, root)).toBeDefined();
      await until(() =>
        [blocker, ...replies].every((reply) => fake.sent.some((item) => item.replyTo === reply)),
      );
      expect.soft(fake.download).toHaveBeenCalledTimes(keep ? replies.length / 2 : 0);
      expect
        .soft(db.getMessages("general"))
        .toMatchObject([
          { mentions: ["writer"], content: expect.stringContaining("先把下一步计划整理一下") },
        ]);
      const received = db.getMessages("proj", before);
      expect.soft(received).toHaveLength(keep ? replies.length : 0);
      expect
        .soft(received.filter((m) => m.attachments?.length))
        .toHaveLength(keep ? replies.length / 2 : 0);
      for (const message of received)
        expect(db.invocationsForMessage(message.id).map((item) => item.agentName)).toEqual([
          "rd-omp",
        ]);
    },
  );

  it("关掉智能分配：网页开关、/auto off；没写去处的都进当前房间，不问小模型", async () => {
    const { fake, api, id, guesser, posted, sentText } = await setup({
      answer: async () => ({ roomId: "zwork", confidence: 0.9, by: "model" }),
    });
    fake.emit({ text: "/auto" });
    await sentText("自动分房间：开。");
    fake.emit({ text: "/auto off" });
    await sentText("已关闭自动分房间");
    expect((await api("GET", "/api/im/connections")).body.connections[0].autoRoute).toBe(false);
    fake.emit({ text: "订单接口又超时了" });
    await posted("general", "订单接口又超时了");
    expect(guesser.calls).toHaveLength(0);
    // 写了去处照常
    fake.emit({ text: "#zwork 订单接口又超时了" });
    await posted("zwork", "订单接口又超时了");

    const on = await api("POST", `/api/im/connections/${id}/auto-route`, { autoRoute: true });
    expect(on.body.autoRoute).toBe(true);
    expect((await api("POST", `/api/im/connections/${id}/auto-route`, {})).status).toBe(400);
  });

  it("群里不受影响：开头的 #房间 原样进群绑定的房间，不问小模型", async () => {
    const { fake, guesser, api } = await setup({
      cards: true,
      answer: async () => ({ roomId: "zwork", confidence: 0.9, by: "model" }),
    });
    fake.group({ kind: "bot_added", chatId: "oc_team", operatorId: "owner-open-id", name: "Team" });
    await until(async () => (await api("GET", "/api/rooms/team/im/groups")).body.groups?.length);
    fake.emit({ text: "#zwork 订单接口又超时了", chatType: "group", chatId: "oc_team" });
    const messages = await until(async () => {
      const list = (await api("GET", "/api/rooms/team/messages")).body.messages as ChatMessage[];
      return list?.find((message) => message.content.includes("订单接口又超时了"));
    });
    expect(messages.content).toBe("#zwork 订单接口又超时了");
    expect(guesser.calls).toHaveLength(0);
  });
  it("房间被彻底删除：默认房间、粘住的房间、旧推送、改投都不再把消息投进去", async () => {
    const { fake, api, local, join, posted, currentRoom, sentText, db } = await setup({
      cards: true,
      local: true,
      // 小模型一直说 zdocs：删了以后也不能按它投进去
      answer: async () => ({ roomId: "zdocs", confidence: 0.95, by: "model" }),
    });
    const writer = await join("writer", "agent", "zdocs");
    // 智能分配分到 zdocs，带「改投」
    fake.emit({ text: "首页目录改一下" });
    const routed = await posted("zdocs", "首页目录改一下");
    const hint = await until(() =>
      fake.sent.find((item) => item.rich?.title === "已自动发到「Z 文档」"),
    );
    // 先切到项目、再切到 Z 文档：默认房间是 zdocs、也粘在 zdocs，最近切过 zdocs、proj、general
    fake.emit({ text: "#项目" });
    await sentText("已切换到房间「项目」");
    fake.emit({ text: "#Z 文档" });
    await sentText("已切换到房间「Z 文档」");
    expect(await currentRoom()).toBe("zdocs");
    writer.send({ type: "message.send", clientMessageId: "w-1", content: "@rd 首页改好了" });
    const push = await sentText("首页改好了");

    expect((await api("PATCH", "/api/rooms/zdocs", { archived: true })).status).toBe(200);
    const preview = await local("GET", "/api/local/rooms/zdocs/delete-preview");
    expect(preview.body.imConnections).toEqual({
      count: 1,
      movedTo: { id: "proj", name: "项目" },
    });
    const deleted = await local("POST", "/api/local/rooms/zdocs/delete", {
      username: "rd",
      confirmName: "Z 文档",
    });
    expect(deleted.status).toBe(200);
    // 默认房间改到最近切过的项目
    expect(await currentRoom()).toBe("proj");

    // 没写去处：不再粘在 zdocs，小模型说 zdocs 也进当前房间
    fake.emit({ text: "接着说首页的事" });
    await posted("proj", "接着说首页的事");
    // 原房间已删除，渠道也没有读到外部材料。不能把旧推送的回复当成当前房间的新消息。
    const before = db.latestSeq("proj");
    const reply = fake.emit({ text: "收到", replyToExternalId: push.externalId });
    expect((await sentText("无法确定原会话")).replyTo).toBe(reply);
    expect(db.latestSeq("proj")).toBe(before);
    // 写明 #zdocs：没这个房间了
    fake.emit({ text: "#zdocs 再看看" });
    await posted("proj", "#zdocs 再看看");
    await sentText("没找到房间 #zdocs，已发到「项目」。");
    // 旧的「改投」卡片：消息没了，提示已过期
    const reroute = hint.rich!.actions!.find((action) => action.value.do === "reroute")!;
    expect(reroute.value.message).toBe(routed.id);
    expect(fake.click(hint, reroute.value)).toMatchObject({
      toast: { type: "info", text: expect.stringContaining("这条已经不能改投了") },
    });
    expect((await api("GET", "/api/rooms?includeArchived=true")).body.rooms).not.toContainEqual(
      expect.objectContaining({ id: "zdocs" }),
    );
  });
});
