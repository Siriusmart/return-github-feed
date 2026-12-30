import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { AGENT_FEATURES, RETENTION_KEEP_RECENT, type ChatMessage } from "@superhive/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import type { HiveDatabase } from "./database.js";
import { renderFeishuCard } from "./im/feishu-card.js";
import { DIGEST_WINDOW_MS } from "./im/im-hub.js";
import { ImStore } from "./im/im-store.js";
import { SecretBox } from "./im/secret-box.js";
import type { ImChannelDriver, ImInbound, ImRich, ImTransportEvents } from "./im/types.js";
import { Peer } from "./test-peer.js";

type Sent = {
  chatId: string;
  externalId: string;
  replyTo?: string;
  text: string;
  rich?: ImRich;
};

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

function action(card: Sent, op: string) {
  const item = [...(card.rich?.actions ?? []), ...(card.rich?.menu ?? [])].find(
    ({ value }) => value.do === op,
  );
  expect(item, op).toBeDefined();
  return item!.value;
}

function helperNumber(menu: Sent) {
  const number = menu.text.match(/^(\d+)\. helper$/m)?.[1];
  expect(number).toBeDefined();
  return number!;
}

function replaceHelper(db: HiveDatabase) {
  const rename = db
    .connection()
    .prepare(
      "UPDATE participants SET username = ?, username_key = ? WHERE room_id = 'general' AND username = ?",
    );
  expect(rename.run("renamed", "renamed", "helper").changes).toBe(1);
  expect(rename.run("helper", "helper", "helper2").changes).toBe(1);
}

function renameHelper(db: HiveDatabase) {
  const agent = db.createLocalAgent({
    provider: "codex",
    name: "helper",
    access: "read-only",
    cwd: null,
    model: null,
  });
  db.renameLocalAgent(agent.id, "renamed");
}

// 真正的消息入库、Agent 派发、提问和推送队列。只有飞书一端用内存记录代替网络。
async function setup(options: { local?: boolean } = {}) {
  const sent: Sent[] = [];
  let events: ImTransportEvents | undefined;
  let sequence = 0;
  const clock = { offset: 0 };
  const record = (chatId: string, text: string, replyTo?: string, rich?: ImRich) => {
    const externalId = `out-${++sequence}`;
    sent.push({ chatId, externalId, text, ...(replyTo && { replyTo }), ...(rich && { rich }) });
    return externalId;
  };
  const uploadImage = vi.fn(async () => "mock-image");
  const download = vi.fn(async () => ({ name: "report.txt", data: Buffer.from("report") }));
  const feishu: ImChannelDriver = {
    channel: "feishu",
    maxTextLength: 400,
    richTextLength: 2000,
    login: async () => ({
      ownerActorId: "owner",
      label: "测试机器人",
      config: { appId: "bot", cardCallbacks: "1" },
      secret: "test",
      identityKey: "appId",
    }),
    createTransport: () => ({
      start: async (callbacks) => {
        events = callbacks;
      },
      sendText: async (chatId, text, replyTo) => record(chatId, text, replyTo),
      sendFile: async (chatId, file, replyTo) => record(chatId, file.name, replyTo),
      sendRich: async (chatId, rich, text, replyTo) => record(chatId, text, replyTo, rich),
      updateRich: async () => {},
      download,
      uploadImage,
      close: async () => {},
    }),
  };
  const token = "test-token";
  const headers = { Authorization: `Bearer ${token}` };
  const app = await buildApp({
    databasePath: ":memory:",
    webUrl: "http://127.0.0.1:5188",
    token,
    staticDir: "/definitely-not-present",
    now: () => Date.now() + clock.offset,
    imDrivers: { feishu },
    imRoomGuesser: false,
    ...(options.local
      ? {
          localAgents: {
            cli: { command: process.execPath, args: [] },
            serverUrl: "http://127.0.0.1:0",
            probe: async () => ({ installed: false, version: null }),
          },
        }
      : {}),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  closers.push(() => app.close());
  const db = (app as unknown as { hiveDatabase: HiveDatabase }).hiveDatabase;
  const host = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const join = async (username: string, roomId = "general") => {
    const peer = await Peer.connect(`ws://${host}/ws`);
    closers.push(() => peer.socket.close());
    peer.send({
      type: "participant.join",
      username,
      roomId,
      token,
      participantType: username === "rd" ? "human" : "agent",
      features: [AGENT_FEATURES.roomSessions],
    });
    await peer.next((event) => event.type === "room.snapshot");
    return peer;
  };
  const owner = await join("rd");
  const helper = await join("helper");
  const api = async (
    url: string,
    payload: object,
    method: "POST" | "DELETE" | "PATCH" = "POST",
  ) => {
    const response = await app.inject({ method, url, headers, payload });
    expect(response.statusCode, response.body).toBeLessThan(300);
  };
  await api("/api/rooms/general/im/login", { channel: "feishu", ownerName: "rd" });
  const transport = await vi.waitUntil(() => events);
  const emit = (text: string, input: Partial<ImInbound> = {}) => {
    const externalId = `in-${++sequence}`;
    transport.onMessage({
      externalId,
      text,
      chatId: "dm",
      chatType: "p2p",
      senderId: "owner",
      ...input,
    });
    return externalId;
  };
  const click = ({ chatId, externalId }: Sent, value: Record<string, string>) =>
    transport.onAction!({
      externalId,
      chatId,
      operatorId: "owner",
      value: { hive: "1", ...value },
    });
  const find = (match: (item: Sent) => boolean) =>
    vi.waitUntil(() => sent.find(match), { timeout: 3000, interval: 10 });
  const responseTo = (id: string) => find((item) => item.replyTo === id);
  const postedAfter = (before: number) =>
    vi.waitUntil(() => db.getMessages("general", before).find((item) => item.senderName === "rd"));
  const deliverOne = async (text: string, input: Partial<ImInbound>) => {
    const before = db.latestSeq("general");
    await responseTo(emit(text, input));
    const received = db.getMessages("general", before).filter((item) => item.senderName === "rd");
    expect(received, text).toHaveLength(1);
    return received[0]!;
  };
  const posted = (suffix: string, roomId = "general") =>
    vi.waitUntil(() =>
      db
        .getMessages(roomId)
        .find((item) => item.senderName === "rd" && item.content.endsWith(suffix)),
    );
  const send = (peer: Peer, sessionId: string, content: string) =>
    peer.send({
      type: "message.send",
      clientMessageId: `web-${++sequence}`,
      ...(sessionId === "main" ? {} : { sessionId }),
      content,
    });
  const push = (sessionId: string) => {
    send(helper, sessionId, "处理完了 @rd");
    return find((item) => item.rich?.body?.includes("处理完了") === true);
  };
  const ask = async (agent: Peer, agentName: string, sessionId: string, question: string) => {
    send(owner, sessionId, `@${agentName} 做准备`);
    const mention = await agent.next((event) => event.type === "agent.mentioned");
    if (mention.type !== "agent.mentioned") throw new Error("Expected agent.mentioned");
    const messageId = mention.message.id;
    agent.send({ type: "invocation.report", messageId, status: "running" });
    await owner.next(
      (event) =>
        event.type === "invocation.updated" &&
        event.invocation.messageId === messageId &&
        event.invocation.status === "running",
    );
    const client = new Client({ name: "session-test", version: "1.0.0" });
    closers.push(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://${host}/mcp`), {
        requestInit: {
          headers: {
            ...headers,
            "X-Hive-Room": "general",
            "X-Hive-Agent-Name": agentName,
            "X-Hive-Session": sessionId,
          },
        },
      }) as unknown as Transport,
    );
    const result = await client.callTool({
      name: "hive_ask_human",
      arguments: { question, options: ["测试", "生产"] },
    });
    expect(result.isError).not.toBe(true);
    const card = await find(
      (item) => item.rich?.tone === "question" && item.rich.body === question,
    );
    const message = db
      .getMessages("general")
      .find((item) => item.kind === "question" && item.parentMessageId === messageId)!;
    expect(message.sessionId).toBe(sessionId);
    return { card, message };
  };
  return {
    app,
    db,
    api,
    host,
    headers,
    sent,
    transport,
    helper,
    join,
    ask,
    emit,
    click,
    find,
    responseTo,
    postedAfter,
    deliverOne,
    posted,
    push,
    send,
    clock,
    download,
    uploadImage,
  };
}

describe("飞书私聊里的房间子会话", () => {
  it("点选同名子会话、新建和切房后按房间记忆，主对话可显式切回", async () => {
    const { db, api, join, click, emit, posted, responseTo } = await setup();
    const first = db.createSession("general", "发布");
    const second = db.createSession("general", "发布");
    await api("/api/rooms", { id: "side", name: "侧房" });
    await join("rd", "side");
    const picker = await responseTo(emit("/session"));
    const choices = (picker.rich?.actions ?? []).filter(({ value }) =>
      [first, second].includes(value.session!),
    );
    expect(choices).toHaveLength(2);
    expect(choices[0]!.label).not.toEqual(choices[1]!.label);
    click(picker, choices.find(({ value }) => value.session === first)!.value);
    emit("第一次发送");
    expect((await posted("第一次发送")).sessionId).toBe(first);
    await responseTo(emit("/room side"));
    await responseTo(emit("/session new 联调 准备"));
    const created = db.sessions("side").find((item) => item.title === "联调 准备");
    expect(created).toBeDefined();
    emit("第二次发送");
    expect((await posted("第二次发送", "side")).sessionId).toBe(created!.id);
    await responseTo(emit("/room general"));
    emit("返回后发送");
    expect((await posted("返回后发送")).sessionId).toBe(first);
    await responseTo(emit("/session main"));
    emit("回到主对话");
    expect((await posted("回到主对话")).sessionId).toBeUndefined();
  });

  it("引用和话题只影响这一条，切到此会话保留对象，继续问它同时切换会话和对象", async () => {
    const { db, join, push, emit, click, responseTo, posted, deliverOne } = await setup();
    const a = db.createSession("general", "编译");
    const b = db.createSession("general", "文档");
    await join("writer");
    await responseTo(emit(`/session ${b}`));
    await responseTo(emit("/to writer"));
    const card = await push(a);
    expect(card.rich?.sender?.meta).toContain("编译");
    expect(new URL(card.rich!.link!.url).hash).toBe(`#general?session=${a}`);
    expect(card.rich?.footer).toContain("文档");
    for (const [suffix, input] of [
      ["引用", { replyToExternalId: card.externalId }],
      ["仅根话题", { rootExternalId: card.externalId, threadId: "thread" }],
      [
        "话题",
        {
          replyToExternalId: "not-in-hive",
          rootExternalId: card.externalId,
          threadId: "thread",
          context: {
            items: [
              { relation: "parent", externalId: "not-in-hive", sender: "rd", text: "外部原文" },
            ],
          },
        },
      ],
    ] satisfies Array<[string, Partial<ImInbound>]>) {
      const reply = await deliverOne(suffix, input);
      expect(reply.content).toContain(suffix);
      expect(reply).toMatchObject({
        sessionId: a,
        mentions: ["helper"],
        quote: { senderName: "helper" },
      });
      emit(`${suffix}后直接发`);
      expect(await posted(`${suffix}后直接发`)).toMatchObject({
        sessionId: b,
        mentions: ["writer"],
      });
    }
    click(card, action(card, "goto"));
    emit("仅切会话");
    expect(await posted("仅切会话")).toMatchObject({ sessionId: a, mentions: ["writer"] });
    await responseTo(emit("/session main"));
    click(card, action(card, "follow"));
    emit("继续跟进");
    expect(await posted("继续跟进")).toMatchObject({ sessionId: a, mentions: ["helper"] });
    emit("第二次跟进");
    expect(await posted("第二次跟进")).toMatchObject({ sessionId: a, mentions: ["helper"] });
  });

  it("只有话题 ID，缺少父消息和根消息时，不能按当前会话或最近一条历史投递", async () => {
    const { db, join, emit, responseTo, download } = await setup();
    await join("writer");
    await responseTo(emit("/session new 甲"));
    const externalId = emit("@helper 只属于甲的资料");
    await responseTo(externalId);
    await responseTo(emit("/session new 乙"));
    await responseTo(emit("/to writer"));
    const before = db.latestSeq("general");
    for (const input of [
      { threadId: "topic" },
      {
        threadId: "topic",
        context: {
          items: [
            {
              relation: "thread" as const,
              externalId,
              sender: "rd",
              text: "@helper 只属于甲的资料",
            },
          ],
        },
        files: [{ kind: "image" as const, key: "picture" }],
      },
    ]) {
      const reply = await responseTo(emit("继续讨论", input));
      expect.soft(reply.text).toContain("无法确定");
    }
    expect(db.latestSeq("general")).toBe(before);
    expect(download).not.toHaveBeenCalled();
  });

  it.each(["根消息", "直接引用"])("%s追问只带同会话已投递的话题历史", async (kind) => {
    const {
      db,
      join,
      api,
      push,
      emit,
      posted,
      responseTo,
      download,
      deliverOne,
      click,
      postedAfter,
    } = await setup();
    await api("/api/rooms", { id: "side", name: "side" });
    await join("rd", "side");
    await join("helper2");
    const sessionId = db.createSession("general", "甲");
    const card = await push(sessionId);
    const thread = {
      threadId: "topic",
      rootExternalId: card.externalId,
      ...(kind === "直接引用" ? { replyToExternalId: card.externalId } : {}),
    };
    const local = emit("甲的上下文", thread);
    await responseTo(local);
    expect((await posted("甲的上下文")).sessionId).toBe(sessionId);
    const side = emit("#side 异房资料", thread);
    await posted("异房资料", "side");
    const other = db.createSession("general", "乙");
    await responseTo(emit(`/session ${other}`));
    const sibling = emit("乙的资料");
    await responseTo(sibling);
    expect((await posted("乙的资料")).sessionId).toBe(other);
    const pending = emit("@hel 等待选人", thread);
    const picker = await responseTo(pending);
    const pick = action(picker, "pick");
    if (kind === "直接引用") {
      await api("/api/rooms/general/sessions", { id: sessionId, archived: true });
      expect(click(picker, pick)?.toast?.type).not.toBe("success");
      await api("/api/rooms/general/sessions", { id: sessionId, archived: false });
    }
    let resume!: () => void;
    download.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        resume = resolve;
      });
      return { name: "report.txt", data: Buffer.from("report") };
    });
    const downloading = emit("下载中的资料", {
      ...thread,
      files: [{ kind: "file", key: "first" }],
    });
    await vi.waitUntil(() => !!resume);
    try {
      const history = [
        [local, "甲的上下文"],
        [side, "#side 异房资料"],
        [sibling, "乙的资料"],
        [pending, "@hel 等待选人"],
        [downloading, "下载中的资料 [文件]"],
      ] as const;
      const input: Partial<ImInbound> = {
        ...thread,
        context: {
          items: history.map(([externalId, text]) => ({
            relation: "thread",
            sender: "rd",
            externalId,
            text,
          })),
        },
      };
      const checkHistory = (follow: ChatMessage) => {
        expect(follow.sessionId).toBe(sessionId);
        expect.soft(follow.content).toContain("甲的上下文");
        expect(follow.content).not.toMatch(/异房资料|乙的资料|等待选人|下载中的资料|\[文件\]/);
        expect(db.invocationsForMessage(follow.id).map((task) => task.agentName)).toEqual([
          "helper",
        ]);
      };
      checkHistory(await deliverOne("继续讨论", input));
      for (const method of ["卡片", "编号"]) {
        if (method === "编号") await responseTo(emit("/cards off"));
        const before = db.latestSeq("general");
        const choose = await responseTo(emit(`@hel ${method}追问`, input));
        if (method === "编号") emit(helperNumber(choose));
        else
          click(choose, choose.rich!.actions!.find(({ value }) => value.agent === "helper")!.value);
        checkHistory(await postedAfter(before));
      }
    } finally {
      resume();
      await posted("下载中的资料");
    }
  });

  it("合并转发记录和留言后，分别引用两条输入仍能找到原会话和对象", async () => {
    const { db, emit, posted, responseTo } = await setup();
    const sessionId = db.createSession("general", "整理记录");
    await responseTo(emit(`/session ${sessionId}`));
    const note = emit("@helper 整理一下\n\n转发记录", { mergedForwardId: "om_forward" });
    await responseTo(note);
    await responseTo(emit("/session main"));
    await responseTo(emit("/to writer"));
    for (const id of ["om_forward", note]) {
      const follow = "补充" + id;
      emit(follow, { replyToExternalId: id });
      expect(await posted(follow)).toMatchObject({ sessionId, mentions: ["helper"] });
    }
  });

  it("引用转发读取失败，即使补全带回了原图，留言和两条输入的追问也不投递", async () => {
    const { db, join, push, emit, responseTo, download } = await setup();
    const card = await push(db.createSession("general", "甲"));
    await join("writer");
    await responseTo(emit("/session new 乙"));
    await responseTo(emit("/to writer"));
    const before = db.latestSeq("general");
    const mergedForwardId = "om_unreadable";
    const note = emit("请归纳", {
      mergedForwardId,
      replyToExternalId: card.externalId,
      unsupported: true,
      unsupportedKind: "forward",
      files: [{ kind: "image", key: "old-picture", messageId: card.externalId }],
    });
    expect((await responseTo(note)).text).toMatch(/转发|重发/);
    for (const replyToExternalId of [mergedForwardId, note]) {
      await responseTo(emit("补充内容", { replyToExternalId }));
    }
    expect(db.latestSeq("general")).toBe(before);
    expect(download).not.toHaveBeenCalled();
  });

  // 模拟飞书先询问上下文，等转发记录或话题读完后才连同最初的引用一起交出。
  function beginRead(
    transport: ImTransportEvents,
    {
      pendingCard,
      ...input
    }: Omit<ImInbound, "chatId" | "chatType" | "senderId"> & {
      chatId?: string;
      pendingCard?: boolean;
    },
    comment?: Pick<ImInbound, "externalId" | "text">,
  ) {
    const sender = { chatId: "dm", chatType: "p2p", senderId: "owner" } as const;
    const message: ImInbound = { ...sender, ...input };
    const version = transport.sessionVersion!();
    const request = transport.contextWanted?.(message);
    const direct = message.replyToExternalId
      ? transport.quoteStamp?.(message.replyToExternalId, message.chatId)
      : undefined;
    const quote =
      direct === undefined && message.rootExternalId
        ? transport.quoteStamp?.(message.rootExternalId, message.chatId)
        : direct;
    const check = transport.watchMentions?.(
      comment ? { ...message, ...comment, mergedForwardId: message.externalId } : message,
      pendingCard,
    );
    return {
      version,
      request,
      finish: (completion: Partial<ImInbound> = {}) =>
        transport.onMessage({ ...message, ...completion }, version, quote, check),
    };
  }

  it.each(["补读为空", "补读被拒", "原件已入库"])(
    "跨私聊引用转发或附言（%s）不下载、不派发，同一私聊仍能追问",
    async (stage) => {
      const { db, api, join, emit, push, responseTo, transport, download, deliverOne } =
        await setup();
      await api("/api/rooms", { id: "side", name: "侧房" });
      await join("rd", "side");
      const runner = await join("runner", "side");
      const root = await push(db.createSession("general", "原话题"));
      expect(root.chatId).toBe("user:owner");
      const forward = "om_forward";
      const note = "om_note";
      const posted = stage === "原件已入库";
      const replies = [forward, note].flatMap((id): ImInbound[] => {
        const from = { chatId: "other-dm", chatType: "p2p", senderId: "owner" } as const;
        return [
          {
            ...from,
            externalId: `text-${id}`,
            text: "跨聊天追问",
            ...(posted ? { rootExternalId: id } : { replyToExternalId: id }),
          },
          {
            ...from,
            externalId: `file-${id}`,
            text: "",
            files: [{ kind: "file", key: "private" }],
            replyToExternalId: id,
            ...(posted ? { rootExternalId: root.externalId } : {}),
          },
        ];
      });
      // 第二个私聊先开始补读。到平台返回空或拒绝时，第一个私聊已经写入同 ID 的原件。
      const pending = posted ? [] : replies.map((reply) => beginRead(transport, reply));
      for (const read of pending) expect(read.request?.parent).toBe(true);

      emit("#side @runner 核对\n\n转发记录", { externalId: note, mergedForwardId: forward });
      await responseTo(note);
      await runner.next((event) => event.type === "agent.mentioned");
      const before = db.latestSeq("general");
      const [original] = db.getMessages("side");
      for (const [index, reply] of replies.entries()) {
        const read = pending[index];
        if (read) {
          read.finish({
            context: stage === "补读被拒" ? { items: [], unavailable: "denied" } : { items: [] },
          });
        } else {
          // 已入库、不需补读的消息直接到达中枢，没有渠道额外提供的原件标识。
          transport.onMessage(reply);
        }
        const result = await responseTo(reply.externalId);
        expect(result.chatId).toBe("other-dm");
        expect.soft(result.text).toContain("没发出");
      }
      expect(download).not.toHaveBeenCalled();
      expect(db.latestSeq("general")).toBe(before);
      expect(db.getMessages("side")).toEqual([original]);

      for (const follow of [
        emit("同聊天追问", { replyToExternalId: forward }),
        emit("", { rootExternalId: note, files: [{ kind: "file", key: "valid" }] }),
      ]) {
        await responseTo(follow);
        const received = await runner.next((event) => event.type === "agent.mentioned");
        expect(received).toMatchObject({ message: { quote: { messageId: original!.id } } });
      }
      expect(download).toHaveBeenCalledOnce();
      // 按用户 ID 推出的卡片仍允许从聊天 ID 正常引用。
      expect(await deliverOne("继续", { replyToExternalId: root.externalId })).toMatchObject({
        mentions: ["helper"],
      });
    },
  );

  it("跨私聊的回执和话题根不能派发，也不能把另一聊天的历史带进有效追问", async () => {
    const { db, emit, responseTo, deliverOne, download } = await setup();
    const same = emit("@helper 这边的原件");
    await responseTo(same);
    const other = emit("@helper 另一边的资料", { chatId: "other-dm" });
    const receipt = await responseTo(other);
    expect(receipt.chatId).toBe("other-dm");
    const before = db.latestSeq("general");
    for (const ref of [
      { replyToExternalId: receipt.externalId },
      { replyToExternalId: same, rootExternalId: other },
      { replyToExternalId: other, rootExternalId: same },
    ]) {
      const result = await responseTo(
        emit("继续", { ...ref, files: [{ kind: "file", key: "report" }] }),
      );
      expect.soft(result.text).toContain("无法确定");
    }
    expect(download).not.toHaveBeenCalled();
    expect(db.latestSeq("general")).toBe(before);
    const reply = await deliverOne("补充", {
      threadId: "t",
      replyToExternalId: same,
      context: {
        items: [{ externalId: other, relation: "thread", sender: "rd", text: "另一边的资料" }],
      },
    });
    expect(reply.content).toContain("这边的原件");
    expect(reply.content).not.toContain("另一边的资料");
  });

  it("补读时别的房间新增同名成员，不影响引用已明确的收件人", async () => {
    const { db, join, push, responseTo, transport, download, api } = await setup();
    const sessionId = db.createSession("general", "原话题");
    const { externalId } = await push(sessionId);
    const { finish } = beginRead(transport, {
      externalId: "fixed",
      replyToExternalId: externalId,
      threadId: "topic",
      text: "@helper 请复核",
      files: [{ kind: "file", key: "report" }],
    });
    await api("/api/rooms", { id: "side", name: "侧房" });
    await join("rd", "side");
    await join("helper", "side");
    const before = db.latestSeq("general");
    finish();
    await responseTo("fixed");
    expect(download).toHaveBeenCalledOnce();
    const [message] = db.getMessages("general", before);
    expect(message?.sessionId).toBe(sessionId);
    expect(db.invocationsForMessage(message!.id).map((task) => task.agentId)).toEqual([
      db.findParticipant("general", "helper")!.id,
    ]);
    expect(db.getMessages("side")).toEqual([]);
  });

  it.each([
    ["话题", "@helper"],
    ["话题", "@hel"],
    ["转发附言", "@helper"],
    ["转发附言", "@hel"],
    ["转发附言", "helper"],
  ])("补读%s期间 %s 换人，旧附件不下载，换人后主动点名仍可发送", async (kind, mention) => {
    const { db, helper, join, push, emit, responseTo, transport, download } = await setup();
    const sessionId = db.createSession("general", "甲");
    const { externalId: replyToExternalId } = await push(sessionId);
    await join("writer");
    await responseTo(emit("/session new 乙"));
    await responseTo(emit("/to writer"));
    const start = (externalId: string) => {
      const text = mention === "helper" ? mention : `${mention} 请复核这份资料`;
      if (kind === "话题") {
        const { request, finish } = beginRead(transport, {
          externalId,
          replyToExternalId,
          text,
          threadId: "topic",
          files: [{ kind: "image", key: "image" }],
        });
        expect(request?.thread).toBeGreaterThan(0);
        return () => finish();
      }
      const mergedForwardId = `forward-${externalId}`;
      const { finish } = beginRead(
        transport,
        { externalId: mergedForwardId, replyToExternalId, text: "" },
        { externalId, text },
      );
      return () =>
        finish({
          externalId,
          mergedForwardId,
          text: `${text}\n\n转发记录`,
          files: [{ kind: "file", key: "file", messageId: "child" }],
        });
    };
    const original = db.findParticipant("general", "helper")!;
    const finish = start("stale");
    helper.socket.close();
    await vi.waitUntil(() => db.getParticipant(original.id)?.status === "offline");
    renameHelper(db);
    await join("renamed");
    const newcomer = await join("helper");
    const id = db.findParticipant("general", "helper")!.id;
    expect(id).not.toBe(original.id);
    const before = db.latestSeq("general");
    finish();
    const result = await responseTo("stale");
    expect(download).not.toHaveBeenCalled();
    expect(db.latestSeq("general")).toBe(before);
    expect(result.text).toMatch(/没发出|重新引用/);

    start("fresh")();
    await responseTo("fresh");
    expect(download).toHaveBeenCalledOnce();
    const [message] = db.getMessages("general", before);
    expect(message).toMatchObject({ sessionId, mentions: ["helper"] });
    expect(message!.attachments).toHaveLength(1);
    expect(db.invocationsForMessage(message!.id).map((task) => task.agentId)).toEqual([id]);
    expect(await newcomer.next((event) => event.type === "agent.mentioned")).toMatchObject({
      message: { id: message!.id },
    });
  });

  it.each(["@helper", "@hel"])("补读原卡才出现 %s 时按入队前的成员核对", async (mention) => {
    const { db, helper, join, emit, responseTo, transport, download } = await setup();
    const writer = await join("writer");
    await responseTo(emit("/to writer"));
    const start = (externalId: string, title = "") =>
      beginRead(transport, {
        externalId,
        text: `[卡片] ${title}`,
        pendingCard: true,
        replyToExternalId: "file",
      });
    const content = {
      text: `[卡片] ${mention} 整理附件`,
      files: [{ kind: "file" as const, key: "report", messageId: "file" }],
      context: {
        items: [{ relation: "parent" as const, externalId: "file", sender: "rd", text: "资料" }],
      },
    };
    const stale = start("old");
    const plain = start("plain", "@helper");
    const original = db.findParticipant("general", "helper")!;
    helper.socket.close();
    await vi.waitUntil(() => db.getParticipant(original.id)?.status === "offline");
    renameHelper(db);
    const newcomer = await join("helper");
    const id = db.findParticipant("general", "helper")!.id;
    expect(id).not.toBe(original.id);
    const before = db.latestSeq("general");
    stale.finish(content);
    expect((await responseTo("old")).text).toContain("没发出");
    expect(download).not.toHaveBeenCalled();
    expect(db.latestSeq("general")).toBe(before);
    // 升级提示里的旧标题不能替代原卡正文。正文没点名时仍送给已选的 writer。
    plain.finish({ ...content, text: "[卡片] 整理附件" });
    await responseTo("plain");
    await writer.next((event) => event.type === "agent.mentioned");
    start("retry").finish(content);
    await responseTo("retry");
    const messages = db.getMessages("general", before);
    expect(download).toHaveBeenCalledTimes(2);
    expect(
      messages.map((message) => db.invocationsForMessage(message.id).map((task) => task.agentId)),
    ).toEqual([[db.findParticipant("general", "writer")!.id], [id]]);
    expect(await newcomer.next((event) => event.type === "agent.mentioned")).toMatchObject({
      message: { id: messages[1]!.id },
    });
  });

  it.each(["保留", "删除"])(
    "补全合并转发和附言期间%s被引用的房间，不交给当前对象",
    async (change) => {
      const { app, db, api, join, emit, send, find, transport, responseTo, download } = await setup(
        {
          local: true,
        },
      );
      await api("/api/rooms", { id: "side", name: "侧房" });
      await join("rd", "side");
      const runner = await join("runner", "side");
      const sessionId = db.createSession("side", "原会话");
      await responseTo(emit("/room side"));
      send(runner, sessionId, "侧房资料 @rd");
      const card = await find((item) => item.rich?.body?.includes("侧房资料") === true);
      await join("writer");
      await responseTo(emit("/room general"));
      await responseTo(emit("/session new 当前会话"));
      await responseTo(emit("/to writer"));

      const mergedForwardId = "om_forward";
      const { request, finish } = beginRead(transport, {
        externalId: mergedForwardId,
        text: "",
        replyToExternalId: card.externalId,
      });
      expect(request?.parent).not.toBe(true);
      const before = db.latestSeq("general");
      if (change === "删除") {
        await api("/api/rooms/side", { archived: true }, "PATCH");
        const local = await app.inject({
          url: "/api/local/session",
          headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
        });
        const deleted = await app.inject({
          method: "POST",
          url: "/api/local/rooms/side/delete",
          headers: { "x-hive-owner": local.json<{ ownerToken: string }>().ownerToken },
          payload: { username: "rd", confirmName: "侧房" },
        });
        expect(deleted.statusCode, deleted.body).toBe(200);
      }
      // 补全完成后以附言 ID 交出，原引用来自转发记录。
      const comment = "om_comment";
      finish({
        externalId: comment,
        mergedForwardId,
        text: "请归纳\n\n转发记录",
        files: [{ kind: "file", key: "private", messageId: "om_child" }],
      });
      const result = await responseTo(comment);
      if (change === "删除") {
        expect(download).not.toHaveBeenCalled();
        expect(result.text).toContain("无法确定");
        for (const replyToExternalId of [mergedForwardId, comment])
          expect((await responseTo(emit("追问", { replyToExternalId }))).text).toContain(
            "无法确定",
          );
      } else {
        expect(download).toHaveBeenCalledTimes(1);
        const message = db.getMessages("side").find((item) => item.senderName === "rd")!;
        expect(message).toMatchObject({
          sessionId,
          content: expect.stringContaining("请归纳\n\n转发记录"),
          attachments: [{ name: "report.txt" }],
        });
        expect(db.invocationsForMessage(message.id).map((task) => task.agentName)).toEqual([
          "runner",
        ]);
      }
      expect(db.latestSeq("general")).toBe(before);
    },
  );

  it.each(["保留提醒", "提醒过期", "外部材料"])(
    "补全话题时直接父引用为%s，只有原引用仍有效才沿用话题根",
    async (kind) => {
      const { db, helper, join, emit, find, transport, responseTo, download } = await setup();
      const sessionId = db.createSession("general", "原会话");
      await responseTo(emit(`/session ${sessionId}`));
      const rootExternalId = emit("@helper 检查");
      const task = await helper.next((event) => event.type === "agent.mentioned");
      if (task.type !== "agent.mentioned") throw new Error("Expected agent.mentioned");
      helper.send({
        type: "invocation.report",
        messageId: task.message.id,
        status: "failed",
        detail: "失败",
      });
      const notice = await find((card) => card.rich?.tone === "danger");
      await join("writer");
      await responseTo(emit("/session new 当前会话"));
      await responseTo(emit("/to writer"));
      // 让提醒不再是最后一条投递，才能按保留期清掉。
      await responseTo(emit("/menu"));
      const external = kind === "外部材料";
      const replyToExternalId = external ? "om_external" : notice.externalId;
      const externalId = "om_follow";
      const { request, finish } = beginRead(transport, {
        externalId,
        threadId: "thread",
        text: "核对文件",
        replyToExternalId,
        rootExternalId,
        files: [{ kind: "file", key: "private" }],
      });
      expect(request?.thread).toBeGreaterThan(0);
      expect(Boolean(request?.parent)).toBe(external);
      if (kind === "提醒过期") {
        const store = new ImStore(db.connection(), SecretBox.open(undefined));
        const { id } = store.listConnections()[0]!;
        db.connection()
          .prepare("UPDATE im_deliveries SET updated_at=? WHERE external_id=?")
          .run("2000-01-01T00:00:00.000Z", replyToExternalId);
        db.connection()
          .prepare("UPDATE im_external_rooms SET created_at=? WHERE external_id=?")
          .run("2000-01-01T00:00:00.000Z", replyToExternalId);
        store.pruneDeliveries("2000-02-01T00:00:00.000Z");
        store.noteExternalRoom(id, "new-ack", "general");
        expect(store.deliveryByExternal(id, replyToExternalId)).toBeUndefined();
        expect(store.externalRoute(id, replyToExternalId)).toBeUndefined();
      }
      // 空话题不会附带上下文。确实读到外部的父消息时仍允许带入材料。
      const before = db.latestSeq("general");
      if (external)
        finish({
          context: {
            items: [
              { relation: "parent", externalId: replyToExternalId, sender: "rd", text: "外部原文" },
            ],
          },
        });
      else finish();
      const result = await responseTo(externalId);
      if (kind === "提醒过期") {
        expect(download).not.toHaveBeenCalled();
        expect(result.text).toContain("无法确定");
        expect(db.latestSeq("general")).toBe(before);
      } else {
        const [message] = db.getMessages("general", before);
        expect(message).toMatchObject({ sessionId, attachments: [{ name: "report.txt" }] });
        expect(db.invocationsForMessage(message!.id).map((task) => task.agentName)).toEqual([
          "helper",
        ]);
        if (external) expect(message!.content).toContain("外部原文");
      }
    },
  );

  it("话题补全中进度卡已改投，先前的文件不跟着改投，新追问仍可送达", async () => {
    const { db, api, join, emit, find, click, transport, responseTo, clock, download } =
      await setup();
    await api("/api/rooms", { id: "side", name: "侧房" });
    await join("rd", "side");
    await join("runner", "side");
    db.updateRoom("side", { leadAgent: "runner", leadMode: "manual" });
    await responseTo(emit("/to helper"));
    await responseTo(emit("/auto on"));
    clock.offset += 16 * 60_000;
    const rootExternalId = emit("帮我检查一下侧房的资料");
    const card = await find(
      (item) => !!item.rich?.menu?.some(({ value }) => value.do === "reroute"),
    );
    click(card, action(card, "reroute"));
    const picker = await find(
      (item) => !!item.rich?.actions?.some(({ value }) => value.do === "reroute_to"),
    );
    const externalId = "om_follow";
    const { request, finish, version } = beginRead(transport, {
      externalId,
      text: "原任务的附件",
      replyToExternalId: card.externalId,
      rootExternalId,
      threadId: "thread",
      files: [{ kind: "file", key: "private" }],
    });
    expect(request?.thread).toBeGreaterThan(0);
    expect(click(picker, action(picker, "reroute_to"))?.rich?.resolved?.ok).toBe(true);
    expect(transport.sessionVersion!()).toBe(version);
    finish();
    const result = await responseTo(externalId);
    expect(download).not.toHaveBeenCalled();
    expect(result.text).toContain("无法确定");
    expect(db.getMessages("general")).toHaveLength(1);
    await responseTo(emit("重新追问", { replyToExternalId: card.externalId }));
    expect(db.getMessages("general")).toMatchObject([
      { mentions: ["helper"] },
      { mentions: ["helper"] },
    ]);
  });

  it("进度卡和自己发出的原消息都能定位原会话，直接消息仍进主对话", async () => {
    const { db, emit, posted, responseTo } = await setup();
    const id = db.createSession("general", "跑测试");
    await responseTo(emit(`/session ${id}`));
    const input = emit("@helper 检查");
    const task = await responseTo(input);
    expect(task.rich?.steps?.[0]?.label).toBe("helper");
    expect(task.rich?.room).toContain("跑测试");
    await responseTo(emit("/session main"));
    emit("有结果吗", { replyToExternalId: task.externalId });
    expect(await posted("有结果吗")).toMatchObject({ sessionId: id, mentions: ["helper"] });
    emit("再查一下", { replyToExternalId: input });
    expect((await posted("再查一下")).sessionId).toBe(id);
    emit("新消息");
    expect((await posted("新消息")).sessionId).toBeUndefined();
  });

  it.each(["原输入", "进度卡", "回复卡"])(
    "引用%s时邮箱、引号和代码里的名字不能覆盖原对象，真正点名才换人",
    async (kind) => {
      const { db, join, push, emit, responseTo, deliverOne } = await setup();
      await join("writer");
      await join("lead");
      db.updateRoom("general", { leadAgent: "lead", leadMode: "manual" });
      const sessionId = db.createSession("general", "检查");
      await responseTo(emit(`/session ${sessionId}`));
      const input = emit("@helper 复核一下");
      const progress = await responseTo(input);
      const target =
        kind === "原输入"
          ? input
          : kind === "进度卡"
            ? progress.externalId
            : (await push(sessionId)).externalId;
      await responseTo(emit("/session main"));
      await responseTo(emit("/to writer"));
      for (const [text, agent] of [
        ["联系 me@example.invalid", "helper"],
        ["书写「@writer」", "helper"],
        ["示例 `@writer`", "helper"],
        ["> @writer 这是引用", "helper"],
        ["```txt\n@writer 这是示例\n```", "helper"],
        ["图片标注 me@example.invalid", "helper"],
        ["邮箱简写 me@wri", "helper"],
        ["@writer 请改", "writer"],
      ] as const) {
        const message = await deliverOne(text, {
          ...(kind === "进度卡" ? { rootExternalId: target } : { replyToExternalId: target }),
          ...(text.startsWith("图片") ? { files: [{ kind: "image", key: "example" }] } : {}),
        });
        expect.soft(message.content.endsWith(text), text).toBe(true);
        expect.soft(message.sessionId, text).toBe(sessionId);
        expect
          .soft(
            db.invocationsForMessage(message.id).map((task) => task.agentName),
            text,
          )
          .toEqual([agent]);
        if (text.startsWith("图片")) expect(message.attachments).toHaveLength(1);
      }
    },
  );

  it.each(["选定对象", "继续问它"])("%s后单发图片和文件也派给选中对象", async (kind) => {
    const { db, join, push, emit, click, responseTo, deliverOne } = await setup();
    await join("lead");
    db.updateRoom("general", { leadAgent: "lead", leadMode: "manual" });
    const sessionId = db.createSession("general", "图片");
    if (kind === "继续问它") {
      const card = await push(sessionId);
      expect(click(card, action(card, "follow"))?.toast?.type).toBe("success");
    } else {
      await responseTo(emit(`/session ${sessionId}`));
      await responseTo(emit("/to helper"));
    }
    for (const type of ["image", "file"] as const) {
      const message = await deliverOne("", { files: [{ kind: type, key: type }] });
      expect(message.sessionId).toBe(sessionId);
      expect(message.attachments).toHaveLength(1);
      expect
        .soft(
          db.invocationsForMessage(message.id).map((task) => task.agentName),
          type,
        )
        .toEqual(["helper"]);
    }
  });

  it("未派活的原文件不会沿用后选对象，明确点名时可在原会话追问", async () => {
    const { db, emit, responseTo, join, posted } = await setup();
    await join("writer");
    const sessionId = db.createSession("general", "留档");
    await responseTo(emit(`/session ${sessionId}`));
    const input = emit("", { files: [{ kind: "file", key: "first" }] });
    await responseTo(input);
    const file = db
      .getMessages("general")
      .find((message) => message.sessionId === sessionId && message.senderName === "rd")!;
    expect(file.attachments).toHaveLength(1);
    expect(db.invocationsForMessage(file.id)).toEqual([]);
    await responseTo(emit("/session main"));
    await responseTo(emit("/to writer"));
    const before = db.latestSeq("general");
    for (const ref of [{ replyToExternalId: input }, { rootExternalId: input }]) {
      await responseTo(emit("继续分析", ref));
      expect.soft(db.latestSeq("general")).toBe(before);
    }
    emit("@helper 读文件", { replyToExternalId: input });
    const follow = await posted("读文件");
    expect(follow.sessionId).toBe(sessionId);
    expect(db.invocationsForMessage(follow.id).map((task) => task.agentName)).toEqual(["helper"]);
  });

  it.each(["换对象", "设主 Agent"])(
    "收到未派活的文字回执后%s，引用回执不能自动派活",
    async (change) => {
      const { db, emit, responseTo, join, download, postedAfter } = await setup();
      await join("writer");
      const sessionId = db.createSession("general", "留档");
      if (change === "设主 Agent") await responseTo(emit("/cards off"));
      await responseTo(emit(`/session ${sessionId}`));
      const receipts = [
        await responseTo(emit("一条记录")),
        await responseTo(emit("", { files: [{ kind: "file", key: "archive" }] })),
      ];
      const records = db.getMessages("general").filter((item) => item.senderName === "rd");
      expect(records).toHaveLength(2);
      for (const record of records) expect(db.invocationsForMessage(record.id)).toEqual([]);
      await responseTo(emit("/session main"));
      if (change === "换对象") await responseTo(emit("/to writer"));
      else db.updateRoom("general", { leadAgent: "writer", leadMode: "manual" });
      const before = db.latestSeq("general");
      for (const { externalId, text } of receipts) {
        expect(text).toContain("已发到房间");
        const missing = await responseTo(emit("@unknown 追问", { replyToExternalId: externalId }));
        expect.soft(missing.text).toContain("找不到你点名的成员");
        expect.soft(db.latestSeq("general")).toBe(before);
        for (const ref of [
          { replyToExternalId: externalId },
          { rootExternalId: externalId },
          {
            rootExternalId: externalId,
            threadId: "topic",
            files: [{ kind: "file" as const, key: "report" }],
          },
        ]) {
          const reply = await responseTo(emit("继续", ref));
          expect.soft(reply.text).toContain("没有交给任何 Agent");
          expect.soft(db.latestSeq("general")).toBe(before);
        }
      }
      expect(download).toHaveBeenCalledTimes(1);
      emit("@helper 继续", { replyToExternalId: receipts[0]!.externalId });
      const follow = await postedAfter(before);
      expect(follow.sessionId).toBe(sessionId);
      expect(db.invocationsForMessage(follow.id).map((task) => task.agentName)).toEqual(["helper"]);
    },
  );

  it("引用回复卡下单独发来的文件，跟随原发言人和会话，原件失效后不改派", async () => {
    const { db, host, headers, helper, join, emit, find, responseTo, postedAfter } = await setup();
    await join("writer");
    const sessionId = db.createSession("general", "附件来源");
    const form = new FormData();
    form.append("file", new Blob(["notes"]), "notes.txt");
    const upload = await fetch(`http://${host}/api/rooms/general/attachments`, {
      method: "POST",
      headers,
      body: form,
    });
    expect(upload.status).toBe(201);
    const { id } = (await upload.json()) as { id: string };
    helper.send({
      type: "message.send",
      clientMessageId: "report",
      content: "请查看文件 @rd",
      sessionId,
      attachmentIds: [id],
    });
    const file = await find((item) => item.text === "notes.txt");
    expect(file.replyTo).toBeTruthy();
    await responseTo(emit("/to writer"));
    for (const ref of [
      { replyToExternalId: file.externalId },
      { rootExternalId: file.externalId, threadId: "topic" },
    ]) {
      const before = db.latestSeq("general");
      emit("补充一下", ref);
      const follow = await postedAfter(before);
      expect.soft(follow.sessionId).toBe(sessionId);
      expect
        .soft(db.invocationsForMessage(follow.id).map((task) => task.agentName))
        .toEqual(["helper"]);
    }
    const source = db
      .getMessages("general")
      .find((item) => item.attachments?.some((attachment) => attachment.id === id))!;
    db.deleteMessage(db.findParticipant("general", "helper")!, source.id);
    const before = db.latestSeq("general");
    const rejected = await responseTo(emit("继续", { replyToExternalId: file.externalId }));
    expect(rejected.text).toContain("无法确定");
    expect(db.latestSeq("general")).toBe(before);
  });

  it("普通文字没有收件人时，直接引用和仅给根 ID 均可原地追加记录", async () => {
    const { db, emit, responseTo, deliverOne } = await setup();
    const sessionId = db.createSession("general", "记录");
    await responseTo(emit(`/session ${sessionId}`));
    const rootExternalId = emit("未派活的原始文字");
    await responseTo(rootExternalId);
    await responseTo(emit("/session main"));
    for (const ref of [
      { replyToExternalId: rootExternalId },
      { rootExternalId, replyToExternalId: rootExternalId },
      { rootExternalId },
    ]) {
      const reply = await deliverOne("补充", ref);
      expect(reply.sessionId).toBe(sessionId);
      expect(db.invocationsForMessage(reply.id)).toEqual([]);
    }
  });

  it.each([
    ["主对话", "卡片"],
    ["子会话", "卡片"],
    ["主对话", "文字"],
    ["子会话", "文字"],
  ])("%s、%s模式下可沿未派活的文字和回执连续回复", async (kind, mode) => {
    const { db, emit, responseTo } = await setup();
    const child = db.createSession("general", "随手记录");
    const sessionId = kind === "主对话" ? "main" : child;
    if (mode === "文字") await responseTo(emit("/cards off"));
    await responseTo(emit(`/session ${sessionId}`));
    const rootExternalId = emit("原始记录");
    const receipt = await responseTo(rootExternalId);
    expect(receipt.text).toContain("已发到房间");
    await responseTo(emit(`/session ${sessionId === "main" ? child : "main"}`));
    const append = async (replyToExternalId: string, text: string, threadId?: string) => {
      const before = db.latestSeq("general");
      const id = emit(text, { replyToExternalId, rootExternalId, ...(threadId && { threadId }) });
      await responseTo(id);
      const messages = db.getMessages("general", before);
      expect.soft(messages, text).toHaveLength(1);
      for (const message of messages) {
        expect(message.sessionId ?? "main").toBe(sessionId);
        expect(message.content.endsWith(text)).toBe(true);
        expect(db.invocationsForMessage(message.id)).toEqual([]);
      }
      return id;
    };
    const direct = await append(rootExternalId, "直接补充");
    await append(direct, "继续补充");
    const note = await append(receipt.externalId, "回复文字回执");
    await append(receipt.externalId, "话题内回复文字回执", "topic");
    const next = await append(note, "补充回执下的记录");
    await append(next, "再补充一次");
  });

  it("回复无调用文字时，选房前后切换对象都不能让开卡时的对象收到追问", async () => {
    const { db, api, join, emit, responseTo, click } = await setup();
    await api("/api/rooms", { id: "gen2", name: "gen2" });
    await join("rd", "gen2");
    await join("writer");
    const rootExternalId = emit("不用派活的记录");
    const receipt = await responseTo(rootExternalId);
    const before = db.latestSeq("general");
    for (const ref of [{}, { rootExternalId }]) {
      await responseTo(emit("/to writer"));
      const choice = await responseTo(
        emit("#gen 补充记录", { replyToExternalId: receipt.externalId, ...ref }),
      );
      const room = choice.rich!.actions!.find((item) => item.value.room === "general")!;
      await responseTo(emit("/to off"));
      expect(click(choice, room.value)?.toast?.type).not.toBe("success");
      expect(db.latestSeq("general")).toBe(before);
    }
  });

  it("无调用文字回复链拒绝无关的根消息、附件和后来指定的收件人", async () => {
    const { db, join, emit, responseTo, push, download } = await setup();
    await join("writer");
    const sessionId = db.createSession("general", "备忘");
    await responseTo(emit(`/session ${sessionId}`));
    const rootExternalId = emit("第一条记录");
    const receipt = await responseTo(rootExternalId);
    const follow = emit("补充记录", { replyToExternalId: rootExternalId });
    await responseTo(follow);
    const unrelated = emit("同会话的另一条记录");
    await responseTo(unrelated);
    const task = emit("@helper 整理");
    await responseTo(task);
    const file = emit("", { files: [{ kind: "file", key: "archive" }] });
    await responseTo(file);
    const author = await push(sessionId);
    await responseTo(emit("/session main"));
    const other = emit("另一会话的记录");
    await responseTo(other);
    const records = db.getMessages("general").filter((item) => item.senderName === "rd");
    expect(records).toHaveLength(6);
    expect(records[1]?.quote?.messageId).toBe(records[0]?.id);
    expect(db.invocationsForMessage(records[3]!.id)).toHaveLength(1);
    expect(records[4]?.attachments).toHaveLength(1);
    expect(records[5]?.sessionId).toBeUndefined();
    const before = db.latestSeq("general");
    const reject = async (ref: Partial<ImInbound>) => {
      await responseTo(emit("不能追加", ref));
      expect(db.latestSeq("general"), JSON.stringify(ref)).toBe(before);
    };
    for (const replyToExternalId of [receipt.externalId, follow]) {
      for (const root of [unrelated, task, file, author.externalId, other, "unknown"]) {
        await reject({ replyToExternalId, rootExternalId: root });
      }
      await reject({ replyToExternalId, rootExternalId, files: [{ kind: "file", key: "next" }] });
    }
    expect(download).toHaveBeenCalledTimes(1);
    await responseTo(emit("/to writer"));
    for (const replyToExternalId of [receipt.externalId, follow]) {
      await reject({ replyToExternalId, rootExternalId });
    }
    await responseTo(emit("/to off"));
    db.updateRoom("general", { leadAgent: "writer", leadMode: "manual" });
    for (const replyToExternalId of [receipt.externalId, follow]) {
      await reject({ replyToExternalId, rootExternalId });
    }
  });

  it("同名会话各自合并推送，引用和单节追问都能回到原会话", async () => {
    const { db, clock, emit, send, helper, find, posted, click, responseTo } = await setup();
    const a = db.createSession("general", "讨论");
    const b = db.createSession("general", "讨论");
    await responseTo(emit("/level agents"));
    for (const n of ["1", "2"]) {
      send(helper, a, `甲${n}`);
      send(helper, b, `乙${n}`);
    }
    await vi.waitUntil(() => db.getMessages("general").some((item) => item.content === "乙2"));
    clock.offset += DIGEST_WINDOW_MS + 1_000;
    emit("/menu");
    for (const [id, name] of [
      [a, "甲"],
      [b, "乙"],
    ] as const) {
      const card = await find(
        (item) => item.rich?.sections?.some((section) => section.body === `${name}1`) === true,
      );
      const sections = card.rich!.sections!;
      expect(sections.map((section) => section.body)).toEqual([`${name}1`, `${name}2`]);
      expect(card.rich!.room).toContain("讨论");
      expect(card.rich!.room).toContain(id.slice(0, 6));
      expect(new URL(card.rich!.link!.url).hash).toBe(`#general?session=${id}`);
      emit(`整卡${name}`, { replyToExternalId: card.externalId });
      expect((await posted(`整卡${name}`)).sessionId).toBe(id);
      click(card, sections[1]!.menu!.find(({ value }) => value.do === "follow")!.value);
      emit(`单节${name}`);
      expect(await posted(`单节${name}`)).toMatchObject({ sessionId: id, mentions: ["helper"] });
    }
  });

  it("合并推送含不同 Agent 时不任选一位，点单节仍可继续", async () => {
    const { db, clock, emit, send, helper, join, find, posted, click, responseTo } = await setup();
    const id = db.createSession("general", "上线");
    const other = await join("other");
    await responseTo(emit("/level agents"));
    send(helper, id, "前端检查");
    send(other, id, "后端检查");
    await vi.waitUntil(
      () => db.getMessages("general").filter((item) => item.content.endsWith("检查")).length === 2,
    );
    clock.offset += DIGEST_WINDOW_MS + 1_000;
    emit("/menu");
    const card = await find((item) => item.rich?.sections?.length === 2);
    const before = db.latestSeq("general");
    const hint = await responseTo(emit("接着做", { replyToExternalId: card.externalId }));
    expect(hint.text).toContain("继续问它");
    expect(db.latestSeq("general")).toBe(before);
    const section = card.rich!.sections!.find((item) => item.body === "后端检查")!;
    click(card, section.menu!.find(({ value }) => value.do === "follow")!.value);
    emit("只看后端");
    expect(await posted("只看后端")).toMatchObject({ sessionId: id, mentions: ["other"] });
  });

  it.each(["图片", "文件", "旧文字", "点名带图"])(
    "回复多人合并卡的%s不会任选一条或派给主 Agent",
    async (kind) => {
      const { db, clock, emit, send, helper, join, find, posted, responseTo, download } =
        await setup();
      const id = db.createSession("general", "复核");
      const other = await join("other");
      await join("lead");
      db.updateRoom("general", { leadAgent: "lead", leadMode: "manual" });
      await responseTo(emit("/level agents"));
      send(helper, id, "第一段");
      await vi.waitUntil(() => db.latestSeq("general", id) === 1);
      send(other, id, "第二段");
      await vi.waitUntil(() => db.latestSeq("general", id) === 2);
      clock.offset += DIGEST_WINDOW_MS + 1000;
      emit("/menu");
      const card = await find((item) => item.rich?.sections?.length === 2);
      const replyToExternalId = card.externalId;
      if (kind === "旧文字") {
        await responseTo(emit("菜单"));
        const store = new ImStore(db.connection(), SecretBox.open(undefined));
        const connection = store.listConnections()[0]!;
        db.connection()
          .prepare("UPDATE im_deliveries SET updated_at=? WHERE external_id=?")
          .run("2000-01-01T00:00:00.000Z", replyToExternalId);
        store.pruneDeliveries("2000-02-01T00:00:00.000Z");
        expect(store.deliveryByExternal(connection.id, replyToExternalId)).toBeUndefined();
        expect(store.linkedMessageIds(connection.id, replyToExternalId)).toHaveLength(2);
      }
      if (kind === "点名带图") {
        emit("@other 再看", { replyToExternalId, files: [{ kind: "image", key: "reply" }] });
        const message = await posted("再看");
        expect(message.sessionId).toBe(id);
        expect(message.attachments).toHaveLength(1);
        expect(db.invocationsForMessage(message.id).map((task) => task.agentName)).toEqual([
          "other",
        ]);
        expect(message.quote?.senderName).toBe("other");
        expect(message.content).not.toContain("第一段");
        return;
      }
      for (const reference of [
        { replyToExternalId },
        { rootExternalId: replyToExternalId, threadId: "topic" },
      ]) {
        const before = db.latestSeq("general");
        const input =
          kind === "旧文字"
            ? emit("谁能接着做", reference)
            : emit("", {
                ...reference,
                files: [{ kind: kind === "图片" ? "image" : "file", key: "reply" }],
              });
        const result = await responseTo(input);
        expect(db.latestSeq("general")).toBe(before);
        expect(result.text).toContain("继续问它");
        expect(download).not.toHaveBeenCalled();
      }
    },
  );

  it("已无法定位原会话的机器人推送和已撤回消息不猜去处", async () => {
    const { db, emit, responseTo } = await setup();
    await responseTo(emit("/session new 另一个会话"));
    const before = db.latestSeq("general");
    const replyToExternalId = "out-expired";
    for (const context of [
      {
        items: [
          {
            relation: "parent" as const,
            fromSelf: true,
            sender: "机器人",
            externalId: replyToExternalId,
            text: "此前的消息",
          },
        ],
      },
      { items: [], unavailable: "deleted" as const },
    ]) {
      expect((await responseTo(emit("迟到的追问", { replyToExternalId, context }))).text).toContain(
        "无法确定",
      );
    }
    expect(db.latestSeq("general")).toBe(before);
  });

  it.each(["denied", "failed", "empty"] as const)(
    "已删会话的去向过期，补全 %s 时不回落当前主对话",
    async (failure) => {
      const { db, api, push, emit, responseTo, transport, download } = await setup();
      const id = db.createSession("general", "待删除");
      const { externalId } = await push(id);
      await responseTo(emit("菜单"));
      await api(
        `/api/rooms/general/sessions/${id}`,
        { confirm: true, latestSeq: db.latestSeq("general", id) },
        "DELETE",
      );
      const store = new ImStore(db.connection(), SecretBox.open(undefined));
      const connection = store.listConnections()[0]!;
      expect(store.externalRoute(connection.id, externalId)?.sessionId).toBe(id);
      db.connection()
        .prepare("UPDATE im_external_rooms SET created_at=? WHERE external_id=?")
        .run("2000-01-01T00:00:00.000Z", externalId);
      store.noteExternalRoom(connection.id, "new-ack", "general");
      expect(store.externalRoute(connection.id, externalId)).toBeUndefined();
      const input = emit("@helper 仍可定位的根消息");
      const progress = await responseTo(input);
      const mergedForwardId = "om_forward";
      const comment = emit("@helper 归纳一下\n\n转发记录", { mergedForwardId });
      await responseTo(comment);
      const before = db.latestSeq("general");
      for (const [index, ref] of [
        { replyToExternalId: externalId },
        { rootExternalId: externalId },
        { rootExternalId: externalId, threadId: "topic" },
        { replyToExternalId: externalId, rootExternalId: input },
        { replyToExternalId: externalId, rootExternalId: progress.externalId, threadId: "topic" },
        { replyToExternalId: externalId, rootExternalId: comment },
        { replyToExternalId: externalId, rootExternalId: mergedForwardId },
        { replyToExternalId: externalId, rootExternalId: mergedForwardId, threadId: "topic" },
      ].entries()) {
        const context = { items: [], ...(failure === "empty" ? {} : { unavailable: failure }) };
        const hint = await responseTo(emit("过期的追问", { ...ref, context }));
        expect(db.latestSeq("general")).toBe(before);
        expect(hint.text).toContain("无法确定");
        const image: ImInbound = {
          ...ref,
          externalId: "slash-" + index,
          chatId: "dm",
          chatType: "p2p",
          senderId: "owner",
          text: "/docs 下的配图",
          files: [{ kind: "image", key: "example" }],
        };
        const request = transport.contextWanted?.(image);
        expect(request).toMatchObject(ref.replyToExternalId ? { parent: true } : { root: true });
        if (request?.parent || request?.root) image.context = context;
        if (ref.replyToExternalId && ref.rootExternalId && request?.files)
          image.files!.push({ kind: "image", key: "old-picture", messageId: externalId });
        transport.onMessage(image);
        expect((await responseTo(image.externalId)).text).toContain("无法确定");
        expect(db.latestSeq("general")).toBe(before);
        expect(download).not.toHaveBeenCalled();
      }
    },
  );

  it("选定会话暂停自动分房，在菜单里恢复不会丢掉原选择", async () => {
    const { db, api, join, emit, responseTo, posted, click } = await setup();
    await api("/api/rooms", { id: "side", name: "side" });
    await join("rd", "side");
    const id = db.createSession("general", "固定");
    await responseTo(emit(`/session ${id}`));
    const menu = await responseTo(emit("菜单"));
    expect(action(menu, "auto_route").on).toBe("1");
    emit("#side 临时派给其他房间");
    await posted("临时派给其他房间", "side");
    emit("仍在这里");
    expect((await posted("仍在这里")).sessionId).toBe(id);
    expect(click(menu, action(menu, "auto_route"))?.toast?.text).toContain("已打开");
    emit("#side 换个房间接着说");
    await posted("换个房间接着说", "side");
    emit("继续");
    expect((await posted("继续", "side")).content).toBe("继续");
    await responseTo(emit("/room general"));
    emit("回到固定会话");
    expect((await posted("回到固定会话")).sessionId).toBe(id);
  });

  it("私聊直接发空卡和空富文本不能消耗待答题，随后仍能发 B 作答", async () => {
    const { db, helper, ask, emit, responseTo, download } = await setup();
    const sessionId = db.createSession("general", "甲");
    await responseTo(emit(`/session ${sessionId}`));
    const { card, message } = await ask(helper, "helper", sessionId, "发到哪里？");
    const before = db.latestSeq("general");
    for (const ref of [
      {},
      { replyToExternalId: card.externalId },
      { rootExternalId: card.externalId, threadId: "topic" },
    ]) {
      const id = emit("[卡片] [图片]", { ...ref, placeholderOnly: true });
      expect(db.invocationsForMessage(message.parentMessageId!)).toMatchObject([
        { status: "waiting_human", questionMessageId: message.id },
      ]);
      expect((await responseTo(id)).text).toContain("没读到正文或附件");
    }
    // 补读带回的附件属于被引用的消息，不能让本次空输入变成有效投递。
    await responseTo(
      emit("```TypeScript\n\n```", {
        placeholderOnly: true,
        replyToExternalId: card.externalId,
        files: [{ kind: "image", key: "from-parent", messageId: card.externalId }],
      }),
    );
    expect(download).not.toHaveBeenCalled();
    expect(db.latestSeq("general")).toBe(before);
    emit("B");
    expect(await helper.next((event) => event.type === "agent.mentioned")).toMatchObject({
      message: { sessionId, replyToMessageId: message.id, answer: { selected: ["B"] } },
    });
  });

  it("空卡不能成为后续文件的去向，输入相同字样的正文仍能正常追问", async () => {
    const { db, join, emit, responseTo, deliverOne, download } = await setup();
    await join("writer");
    const sessionId = db.createSession("general", "甲");
    await responseTo(emit(`/session ${sessionId}`));
    await responseTo(emit("/to helper"));
    const text = "[卡片] [图片]";
    const before = db.latestSeq("general");
    const empty = emit(text, { placeholderOnly: true });
    expect(db.latestSeq("general")).toBe(before);
    expect((await responseTo(empty)).text).toContain("没读到正文或附件");
    const literal = emit(text);
    await responseTo(literal);
    await responseTo(emit("/session main"));
    await responseTo(emit("/to writer"));
    const files = [{ kind: "file" as const, key: "report" }];
    const start = db.latestSeq("general");
    await responseTo(emit("", { replyToExternalId: empty, rootExternalId: literal, files }));
    expect(db.latestSeq("general")).toBe(start);
    expect(download).not.toHaveBeenCalled();
    expect(await deliverOne("", { replyToExternalId: literal, files })).toMatchObject({
      sessionId,
      mentions: ["helper"],
    });
    expect(download).toHaveBeenCalledTimes(1);
  });

  it("补读发现父消息或根消息来自另一私聊，不能沿本地提问作答或下载附件", async () => {
    const { db, helper, ask, emit, responseTo, download } = await setup();
    const sessionId = db.createSession("general", "甲");
    await responseTo(emit(`/session ${sessionId}`));
    const { card, message } = await ask(helper, "helper", sessionId, "发到哪里？");
    const before = db.latestSeq("general");
    for (const ref of [
      { replyToExternalId: "om_foreign", rootExternalId: card.externalId },
      { replyToExternalId: card.externalId, rootExternalId: "om_foreign" },
    ]) {
      const input = { ...ref, context: { items: [], foreignChat: true } };
      expect((await responseTo(emit("A", input))).text).toContain("无法确定原会话");
      const file = emit("", { ...input, files: [{ kind: "file", key: "private" }] });
      expect((await responseTo(file)).text).toContain("无法确定原会话");
    }
    expect(download).not.toHaveBeenCalled();
    expect(db.latestSeq("general")).toBe(before);
    expect(db.invocationsForMessage(message.parentMessageId!)).toMatchObject([
      { status: "waiting_human", questionMessageId: message.id },
    ]);
    emit("B");
    expect(await helper.next((event) => event.type === "agent.mentioned")).toMatchObject({
      message: { sessionId, replyToMessageId: message.id, answer: { selected: ["B"] } },
    });
  });

  it.each([
    { kind: "未展开的转发", text: "[转发的聊天记录，读不出来]", unavailable: true },
    { kind: "空白原文", text: "  ", unavailable: false },
  ])("直接引用$kind，不能代答话题根的提问或下载附件", async ({ text, unavailable }) => {
    const { db, helper, ask, emit, responseTo, download } = await setup();
    const sessionId = db.createSession("general", "甲");
    await responseTo(emit(`/session ${sessionId}`));
    const { card, message } = await ask(helper, "helper", sessionId, "发到哪里？");
    const before = db.latestSeq("general");
    const replyToExternalId = "om_external";
    const ref = {
      replyToExternalId,
      rootExternalId: card.externalId,
      context: {
        items: [
          {
            relation: "parent" as const,
            externalId: replyToExternalId,
            sender: "rd",
            text,
            unavailable,
          },
          { relation: "thread" as const, externalId: "om_other", sender: "rd", text: "这条能读到" },
        ],
      },
    };
    const id = emit("A", ref);
    expect(db.invocationsForMessage(message.parentMessageId!)).toMatchObject([
      { status: "waiting_human", questionMessageId: message.id },
    ]);
    expect((await responseTo(id)).text).toContain("无法确定");
    const file = emit("", { ...ref, threadId: "topic", files: [{ kind: "file", key: "private" }] });
    expect((await responseTo(file)).text).toContain("无法确定");
    expect(download).not.toHaveBeenCalled();
    expect(db.latestSeq("general")).toBe(before);
    emit("B");
    expect(await helper.next((event) => event.type === "agent.mentioned")).toMatchObject({
      message: { sessionId, replyToMessageId: message.id, answer: { selected: ["B"] } },
    });
  });

  it("两个会话都有待答时不猜，引用和卡片分别作答，在主对话直接发不替子会话作答", async () => {
    const { db, helper, join, ask, emit, responseTo, click, posted } = await setup();
    const a = db.createSession("general", "甲任务");
    const b = db.createSession("general", "乙任务");
    const first = await ask(helper, "helper", a, "甲发到哪里？");
    const second = await ask(await join("other"), "other", b, "乙发到哪里？");
    expect(first.card.rich?.room).toContain("甲任务");
    expect(second.card.rich?.room).toContain("乙任务");
    const before = db.latestSeq("general");
    const hint = await responseTo(emit("A"));
    expect(hint.text).toContain("引用");
    expect(db.latestSeq("general")).toBe(before);
    const answer = (question: ChatMessage) =>
      db.getMessages("general").find((item) => item.replyToMessageId === question.id);
    emit("B", { rootExternalId: first.card.externalId, threadId: "thread" });
    expect(await vi.waitUntil(() => answer(first.message))).toMatchObject({
      sessionId: a,
      answer: { selected: ["B"] },
    });
    emit("另外一件事");
    expect((await posted("另外一件事")).sessionId).toBeUndefined();
    expect(answer(second.message)).toBeUndefined();
    click(second.card, { do: "answer", key: "A" });
    expect(answer(second.message)).toMatchObject({ sessionId: b, answer: { selected: ["A"] } });
  });

  it.each(["归档", "删除"])(
    "%s后拦住直接发送、旧卡按钮和引用，明确重选后才恢复",
    async (operation) => {
      const { db, api, push, click, emit, responseTo, posted } = await setup();
      const id = db.createSession("general", "即将失效");
      const card = await push(id);
      click(card, action(card, "follow"));
      // forgetMessages 会保留最后一次推送。再发一张卡，确保删除会话时能清掉原投递。
      await responseTo(emit("/menu"));
      if (operation === "归档") await api("/api/rooms/general/sessions", { id, archived: true });
      else
        await api(
          `/api/rooms/general/sessions/${id}`,
          { confirm: true, latestSeq: db.latestSeq("general", id) },
          "DELETE",
        );
      const before = db.latestSeq("general");
      const notice = await responseTo(emit("不能发出去"));
      expect(notice.text).toMatch(/会话|归档|删除/);
      await responseTo(emit("仍不能发出去"));
      await responseTo(emit("/session main"));
      expect(click(card, action(card, "follow"))?.toast?.type).not.toBe("success");
      await responseTo(emit("旧卡追问", { replyToExternalId: card.externalId }));
      expect(db.latestSeq("general")).toBe(before);
      emit("重新选择后");
      expect((await posted("重新选择后")).sessionId).toBeUndefined();
    },
  );

  it("附件下载中和消歧待选中切换会话，仍按原来的会话发", async () => {
    const { db, download, join, click, emit, posted, responseTo } = await setup();
    const id = db.createSession("general", "留在这里");
    await join("helper2");
    await responseTo(emit(`/session ${id}`));
    const picker = await responseTo(emit("@hel 看一下"));
    let release!: () => void;
    download.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { name: "report.txt", data: Buffer.from("report") };
    });
    emit("附件内容", { files: [{ kind: "file", key: "report" }] });
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
    await responseTo(emit("/session main"));
    release();
    click(picker, action(picker, "pick"));
    expect(await posted("附件内容")).toMatchObject({
      sessionId: id,
      attachments: [{ name: "report.txt" }],
    });
    expect((await posted("看一下")).sessionId).toBe(id);
  });

  it.each(["保留", "归档", "删除"])(
    "原件仍在下载时引用，不把原件带到后选会话（%s）",
    async (state) => {
      const { db, api, join, emit, transport, responseTo, download, posted } = await setup();
      const id = db.createSession("general", "客户资料");
      await join("writer");
      await responseTo(emit(`/session ${id}`));
      let finish!: () => void;
      download.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return { name: "report.txt", data: Buffer.from("report") };
      });
      const input = emit("@helper 原件", { files: [{ kind: "file", key: "pending" }] });
      await vi.waitUntil(() => !!finish);
      const before = db.latestSeq("general");
      try {
        await responseTo(emit("/session main"));
        await responseTo(emit("/to writer"));
        if (state === "归档") await api("/api/rooms/general/sessions", { id, archived: true });
        if (state === "删除")
          await api(
            `/api/rooms/general/sessions/${id}`,
            { confirm: true, latestSeq: db.latestSeq("general", id) },
            "DELETE",
          );
        const follow: ImInbound = {
          externalId: "pending-reply",
          senderId: "owner",
          chatId: "dm",
          chatType: "p2p",
          text: "追问附件",
          replyToExternalId: input,
        };
        const request = transport.contextWanted?.(follow);
        if (request?.files) follow.files = [{ kind: "file", key: "pending", messageId: input }];
        transport.onMessage(follow);
        await responseTo(follow.externalId);
        expect(db.latestSeq("general")).toBe(before);
        expect(download).toHaveBeenCalledTimes(1);
        expect(request?.files).not.toBe(true);
      } finally {
        finish();
      }
      if (state === "保留") {
        expect((await posted("原件")).sessionId).toBe(id);
        emit("入库后追问", { replyToExternalId: input });
        expect(await posted("入库后追问")).toMatchObject({ sessionId: id, mentions: ["helper"] });
      } else {
        expect((await responseTo(input)).text).toMatch(/会话|删除|归档/);
        await responseTo(emit("原件失败后追问", { rootExternalId: input, threadId: "topic" }));
        expect(db.latestSeq("general")).toBe(before);
      }
    },
  );

  it("纯文件下载失败后引用原输入，不重下附件或派给后选对象", async () => {
    const { db, emit, responseTo, download, join, transport } = await setup();
    await join("writer");
    await responseTo(emit("/session new 待上传"));
    download.mockRejectedValueOnce(new Error("模拟文件读取失败"));
    const original = emit("", { files: [{ kind: "file", key: "missing" }] });
    expect((await responseTo(original)).text).toContain("没能收下附件");
    await responseTo(emit("/session main"));
    await responseTo(emit("/to writer"));
    const before = db.latestSeq("general");
    const follow: ImInbound = {
      externalId: "after-failure",
      senderId: "owner",
      chatId: "dm",
      chatType: "p2p",
      text: "重试",
      replyToExternalId: original,
    };
    const request = transport.contextWanted?.(follow);
    transport.onMessage(follow);
    await responseTo(follow.externalId);
    expect(db.latestSeq("general")).toBe(before);
    expect(request?.files).not.toBe(true);
    expect(download).toHaveBeenCalledTimes(1);
  });

  async function awaitingChoice(kind: string) {
    const context = await setup();
    const { db, api, join, emit, responseTo } = context;
    const id = db.createSession("general", "目标");
    await api("/api/rooms", { id: "gen2", name: "gen2" });
    await join("rd", "gen2");
    await join("helper2");
    await join("writer");
    await responseTo(emit(`/session ${id}`));
    const input = emit(kind === "选房" ? "#gen @helper 测试选择" : "@hel 测试选择");
    const picker = await responseTo(input);
    const choice = picker.rich!.actions!.find((item) =>
      kind === "选房" ? item.value.room === "general" : item.value.agent === "helper",
    )!;
    await responseTo(emit("/session main"));
    await responseTo(emit("/to writer"));
    return { ...context, id, input, picker, choice };
  }

  it.each(["选房", "选人"])("%s前引用原输入需等待，原会话删除后仍不能发到主对话", async (kind) => {
    const { db, api, id, input, picker, choice, click, emit, responseTo } =
      await awaitingChoice(kind);
    const seq = db.latestSeq("general");
    for (const replyToExternalId of [input, picker.externalId]) {
      await responseTo(emit("尚未选好", { replyToExternalId }));
      expect(db.latestSeq("general")).toBe(seq);
    }
    await api(
      `/api/rooms/general/sessions/${id}`,
      { confirm: true, latestSeq: db.latestSeq("general", id) },
      "DELETE",
    );
    expect(click(picker, choice.value)?.toast?.type).not.toBe("success");
    await responseTo(emit("已不能选择", { replyToExternalId: input }));
    expect(db.latestSeq("general")).toBe(seq);
  });

  it("选人卡打开后其他成员接替旧名，点卡和引用旧回复都不能派给同名新人", async () => {
    const { db, picker, choice, click, push, id, emit, responseTo } = await awaitingChoice("选人");
    const card = await push(id);
    const before = db.latestSeq("general");
    replaceHelper(db);
    expect(click(picker, choice.value)?.toast?.type).not.toBe("success");
    await responseTo(emit("继续检查", { replyToExternalId: card.externalId }));
    expect(db.latestSeq("general")).toBe(before);
  });

  it.each(["继续问它", "旧版配置"])("%s选定后切房，跟随原成员改名而不认同名新人", async (kind) => {
    const { db, api, join, emit, push, click, responseTo, postedAfter } = await setup();
    await join("helper2");
    const original = db.findParticipant("general", "helper")!;
    await api("/api/rooms", { id: "side", name: "侧房" });
    await join("rd", "side");
    await join("helper", "side");
    const store = new ImStore(db.connection(), SecretBox.open(undefined));
    const connection = store.listConnections()[0]!;
    if (kind === "旧版配置") {
      await responseTo(emit("/to helper"));
      store.kvDelete(connection.id, "targetId:general");
      const menu = await responseTo(emit("/to"));
      expect(menu.rich?.tag).toContain("helper");
    } else {
      const card = await push(db.createSession("general", "测试"));
      expect(click(card, action(card, "follow"))?.toast?.type).toBe("success");
    }
    expect(store.kvKeys(connection.id, "targetId:")).toContain("targetId:general");
    await responseTo(emit("/room side"));
    await responseTo(emit("/to helper"));
    replaceHelper(db);
    await responseTo(emit("/room general"));
    const before = db.latestSeq("general");
    emit("继续处理");
    const message = await postedAfter(before);
    expect(message.mentions).toEqual(["renamed"]);
    expect(db.invocationsForMessage(message.id).map((task) => task.agentId)).toEqual([original.id]);
  });

  it("选定的人被移出房间后文字、文件都不改派；手动取消指定后恢复主 Agent", async () => {
    const { db, join, emit, responseTo, postedAfter, download } = await setup();
    await join("helper2");
    await join("lead");
    db.updateRoom("general", { leadAgent: "lead", leadMode: "manual" });
    await responseTo(emit("/to helper"));
    replaceHelper(db);
    db.setRoomBlocked(db.findParticipant("general", "renamed")!, true);
    const before = db.latestSeq("general");
    expect((await responseTo(emit("先查一下"))).text).toContain("切换对象");
    const file = emit("", { files: [{ kind: "file", key: "private" }] });
    expect((await responseTo(file)).text).toContain("切换对象");
    expect(download).not.toHaveBeenCalled();
    expect(db.latestSeq("general")).toBe(before);
    await responseTo(emit("/to off"));
    emit("重新发送");
    const message = await postedAfter(before);
    expect(db.invocationsForMessage(message.id).map((task) => task.agentName)).toEqual(["lead"]);
  });

  it.each(["回复卡", "合并卡", "编号菜单"])(
    "%s不能把原成员的对话交给接替旧名的新人",
    async (kind) => {
      const { db, join, push, emit, send, clock, find, helper, click, responseTo, postedAfter } =
        await setup();
      await join("helper2");
      const writer = await join("writer");
      const source = db.createSession("general", "甲");
      const current = db.createSession("general", "乙");
      await responseTo(emit(`/session ${current}`));
      await responseTo(emit("/to writer"));
      if (kind === "编号菜单") {
        await responseTo(emit("/cards off"));
        const number = helperNumber(await responseTo(emit("/to")));
        replaceHelper(db);
        expect.soft((await responseTo(emit(number))).text).toContain("已失效");
      } else {
        let card: Sent;
        if (kind === "合并卡") {
          await responseTo(emit("/level agents"));
          send(helper, source, "甲的结果");
          send(writer, source, "甲的补充");
          await vi.waitUntil(() => db.getMessages("general", 0, undefined, source).length === 2);
          clock.offset += DIGEST_WINDOW_MS + 1_000;
          emit("/menu");
          card = await find((item) => item.rich?.sections?.length === 2);
        } else card = await push(source);
        const section = card.rich?.sections?.find((item) => item.body === "甲的结果");
        const follow = section
          ? section.menu!.find(({ value }) => value.do === "follow")!.value
          : action(card, "follow");
        replaceHelper(db);
        expect.soft(click(card, follow)?.toast?.type).not.toBe("success");
      }
      const writerId = db.findParticipant("general", "writer")!.id;
      for (const type of ["text", "image", "file"] as const) {
        const before = db.latestSeq("general");
        if (type === "text") emit("继续写");
        else emit("", { files: [{ kind: type, key: type }] });
        const message = await postedAfter(before);
        if (type !== "text") expect(message.attachments).toHaveLength(1);
        expect.soft(message.sessionId).toBe(current);
        expect
          .soft(db.invocationsForMessage(message.id).map((task) => task.agentId))
          .toEqual([writerId]);
      }
    },
  );

  it.each(["选房", "选人"])("%s完成后原输入和结果卡都跟随实际选择", async (kind) => {
    const { db, api, id, input, picker, choice, click, emit, responseTo, posted } =
      await awaitingChoice(kind);
    const result = click(picker, choice.value);
    expect(result?.toast?.type).toBe("success");
    expect(await posted("测试选择")).toMatchObject({ sessionId: id, mentions: ["helper"] });
    const follow = async (text: string, ref: Partial<ImInbound>) => {
      emit(text, ref);
      const message = await posted(text);
      expect(message.sessionId).toBe(id);
      expect(db.invocationsForMessage(message.id).map((task) => task.agentName)).toEqual([
        "helper",
      ]);
    };
    await follow("跟结果卡", { replyToExternalId: picker.externalId });
    expect(result?.rich?.source).toEqual({ roomId: "general", sessionId: id });
    expect(new URL(result!.rich!.link!.url).hash).toBe(`#general?session=${id}`);
    await responseTo(emit("/room gen2"));
    await follow("结果卡话题", { rootExternalId: picker.externalId, threadId: "topic" });
    await follow("跟原消息", { replyToExternalId: input });
    await api("/api/rooms/general/sessions", { id, archived: true });
    const before = db.latestSeq("general");
    const other = db.latestSeq("gen2");
    await responseTo(emit("已归档的结果", { replyToExternalId: picker.externalId }));
    expect(db.latestSeq("general")).toBe(before);
    expect(db.latestSeq("gen2")).toBe(other);
    emit("仍在当前房间");
    expect((await posted("仍在当前房间", "gen2")).sessionId).toBeUndefined();
  });

  it("单步选人失败后恢复会话再点，不误报已发送，也不重新投递", async () => {
    const { db, api, id, picker, choice, click } = await awaitingChoice("选人");
    const before = db.latestSeq("general");
    await api("/api/rooms/general/sessions", { id, archived: true });
    const result = click(picker, choice.value);
    expect(result?.toast?.text).toContain("已归档");
    await api("/api/rooms/general/sessions", { id, archived: false });
    const repeated = click(picker, choice.value);
    expect(repeated?.toast?.text).not.toContain("已经发出");
    expect(repeated?.toast?.type).not.toBe("success");
    expect(db.latestSeq("general")).toBe(before);
  });

  it("缩写选人上传中重复点击不误报已发送，只发一次并保留原输入的文件和会话", async () => {
    const { db, join, emit, click, download, responseTo, posted } = await setup();
    const id = db.createSession("general", "附件任务");
    await join("helper2");
    await responseTo(emit(`/session ${id}`));
    const picker = await responseTo(
      emit("@hel 检查报告", { files: [{ kind: "file", key: "report" }] }),
    );
    await responseTo(emit("/session main"));
    let resume!: () => void;
    download.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        resume = resolve;
      });
      return { name: "report.txt", data: Buffer.from("report") };
    });
    const select = () =>
      click(picker, picker.rich!.actions!.find((item) => item.value.agent === "helper")!.value);
    const before = db.latestSeq("general");
    select();
    await vi.waitUntil(() => !!resume);
    try {
      const repeated = select();
      expect.soft(repeated?.toast?.text).toContain("正在处理附件");
      expect.soft(repeated?.toast?.type).not.toBe("success");
      expect(db.latestSeq("general")).toBe(before);
    } finally {
      resume();
    }
    expect(await posted("检查报告")).toMatchObject({
      sessionId: id,
      mentions: ["helper"],
      attachments: [{ name: "report.txt" }],
    });
    expect(download).toHaveBeenCalledTimes(1);
    expect(
      db.getMessages("general", before).filter((message) => message.senderName === "rd"),
    ).toHaveLength(1);
  });

  it("补全期间只切换对话对象，先前的消息不能发给新对象", async () => {
    const { db, join, transport, responseTo, emit } = await setup();
    await join("writer");
    await responseTo(emit("/to helper"));
    const version = transport.sessionVersion!();
    await responseTo(emit("/to writer"));
    const before = db.latestSeq("general");
    transport.onMessage(
      {
        externalId: "before-target",
        senderId: "owner",
        chatId: "dm",
        chatType: "p2p",
        text: "仍问原对象",
      },
      version,
    );
    await responseTo("before-target");
    expect(db.latestSeq("general")).toBe(before);
  });

  it("控制面板打开选择卡，新建只执行一次，跨房旧卡和非房主不能新建", async () => {
    const { api, db, emit, posted, join, transport, find, click, responseTo } = await setup();
    const menu = await responseTo(emit("菜单"));
    expect(click(menu, action(menu, "sessions"))?.toast?.type).toBe("info");
    const picker = await find((item) => !!item.rich?.sessionForm);
    const create = (card: Sent, name: string, operatorId = "owner") =>
      transport.onAction!({
        operatorId,
        chatId: card.chatId,
        externalId: card.externalId,
        value: { do: "session_create" },
        form: { session_title: name },
      });
    expect(create(picker, "", "owner")?.toast?.type).toBe("error");
    expect(create(picker, "尝试", "visitor")?.toast?.type).toBe("error");
    expect(create(picker, "  飞书   联调  ")?.toast?.type).toBe("success");
    expect(create(picker, "  飞书   联调  ")?.toast?.type).toBe("error");
    const sessions = db.listSessionNames("general");
    expect(sessions).toMatchObject([{ title: "飞书 联调" }]);
    emit("新建后");
    expect((await posted("新建后")).sessionId).toBe(sessions[0]!.id);
    const card = await responseTo(emit("切换会话"));
    await api("/api/rooms", { id: "other", name: "另外" });
    await join("rd", "other");
    await responseTo(emit("/room other"));
    expect(create(card, "不应该新建")?.toast?.type).toBe("error");
    expect(click(card, action(card, "session"))?.toast?.type).toBe("error");
    expect(db.listSessionNames("other")).toEqual([]);
    expect(db.listSessionNames("general")).toHaveLength(1);
  });

  it("长名单分页后可选到最早的会话，英文卡片各页都在大小限制内", async () => {
    const { db, emit, click, responseTo, posted } = await setup();
    const ids = Array.from({ length: 93 }, () => db.createSession("general", "长".repeat(80)));
    db.archiveSession("general", ids.pop()!, true);
    await responseTo(emit("/lang en"));
    const card = await responseTo(emit("/session"));
    let rich = card.rich!;
    const seen = new Set<string>();
    for (let page = 0; page < 4; page++) {
      expect(rich.title).toBe("Switch session");
      expect(Buffer.byteLength(JSON.stringify(renderFeishuCard(rich)))).toBeLessThan(30000);
      for (const item of [...rich.actions!, ...(rich.more?.actions ?? [])]) {
        if (item.value.session && item.value.session !== "main") seen.add(item.value.session);
      }
      const next = rich.actions!.find((item) => item.value.page === String(page + 1));
      if (page < 3) rich = click(card, next!.value)!.rich!;
      else expect(next).toBeUndefined();
    }
    expect(seen).toEqual(new Set(ids));
    const last = rich.actions!.find((item) => item.value.session === ids[0])!;
    expect(click(card, last.value)?.toast?.type).toBe("success");
    emit("oldest");
    expect((await posted("oldest")).sessionId).toBe(ids[0]);
  });

  it("旧连接用编号切换，引用数字不抢选，回执文字能保留原会话", async () => {
    const { db, emit, posted, responseTo } = await setup();
    const id = db.createSession("general", "旧连接");
    await responseTo(emit("/cards off"));
    const main = await responseTo(emit("主对话记录"));
    const list = await responseTo(emit("/session"));
    expect(list.text).toContain("2. 旧连接");
    emit("2", { replyToExternalId: main.externalId });
    expect((await posted("2")).sessionId).toBeUndefined();
    const selection = await responseTo(emit("2"));
    const ack = await responseTo(emit("收到回执"));
    expect(ack.text).toContain("旧连接");
    await responseTo(emit("/session main"));
    emit("引用编号回执", { replyToExternalId: selection.externalId });
    expect((await posted("引用编号回执")).sessionId).toBe(id);
    emit("引用回执", { replyToExternalId: ack.externalId });
    expect((await posted("引用回执")).sessionId).toBe(id);
    emit("直接发送");
    expect((await posted("直接发送")).sessionId).toBeUndefined();
  });

  it("卡片切换早于飞书补全消息，旧消息不发给新会话", async () => {
    const { db, emit, transport, responseTo } = await setup();
    const version = transport.sessionVersion!();
    await responseTo(emit("/session new 新选择"));
    const before = db.latestSeq("general");
    transport.onMessage(
      { externalId: "late", text: "已过期", senderId: "owner", chatId: "dm", chatType: "p2p" },
      version,
    );
    expect((await responseTo("late")).text).toContain("没发出");
    expect(db.latestSeq("general")).toBe(before);
  });

  it("下载后完成不能让新房间的下一句回到之前的子会话", async () => {
    const { db, api, join, emit, posted, responseTo, download } = await setup();
    const original = db.createSession("general", "先前");
    await api("/api/rooms", { id: "side", name: "侧房" });
    await join("rd", "side");
    await responseTo(emit(`/session ${original}`));
    let finish!: () => void;
    download.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { name: "file.txt", data: Buffer.from("ok") };
    });
    emit("原来的附件", { files: [{ kind: "file", key: "old" }] });
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
    await responseTo(emit("/room side"));
    finish();
    expect((await posted("原来的附件")).sessionId).toBe(original);
    emit("好");
    expect((await posted("好", "side")).sessionId).toBeUndefined();
  });

  it("引用跨房子会话只影响一条，房间前缀要点选时仍保留原引用会话", async () => {
    const { db, api, join, emit, push, click, posted, responseTo } = await setup();
    await api("/api/rooms", { id: "gen2", name: "gen2" });
    await join("rd", "gen2");
    const id = db.createSession("general", "被引用");
    const card = await push(id);
    await responseTo(emit("/room gen2"));
    emit("先看这里", { replyToExternalId: card.externalId });
    expect((await posted("先看这里")).sessionId).toBe(id);
    emit("现在");
    expect((await posted("现在", "gen2")).sessionId).toBeUndefined();
    const choice = await responseTo(emit("#gen 临时回复", { replyToExternalId: card.externalId }));
    const room = choice.rich!.actions!.find((item) => item.value.room === "general")!;
    expect(room.label).toContain("被引用");
    await responseTo(emit("/room general"));
    await responseTo(emit("/session new 另一个"));
    click(choice, room.value);
    expect((await posted("临时回复")).sessionId).toBe(id);
  });

  it("选房期间原提问已被回答，点原房间不误报成功", async () => {
    const { db, api, join, ask, helper, emit, responseTo, click } = await setup();
    await api("/api/rooms", { id: "gen2", name: "gen2" });
    await join("rd", "gen2");
    const id = db.createSession("general", "联调");
    const first = await ask(helper, "helper", id, "发到哪里？");
    const pick = await responseTo(emit("#gen A", { replyToExternalId: first.card.externalId }));
    const room = pick.rich!.actions!.find((item) => item.value.room === "general")!;
    click(first.card, { do: "answer", key: "B" });
    const before = db.latestSeq("general");
    const result = click(pick, room.value);
    expect(result?.toast?.type).toBe("warning");
    expect(result?.toast?.text).toContain("没发出");
    expect(db.latestSeq("general")).toBe(before);
  });

  it("头像上传期间删除子会话，完成上传也不再推送", async () => {
    const { db, api, send, helper, uploadImage, emit, responseTo, sent } = await setup();
    const id = db.createSession("general", "即将删除");
    let finish!: (image: string) => void;
    uploadImage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    send(helper, id, "这条要撤下 @rd");
    await vi.waitUntil(() => !!finish);
    try {
      await api(
        `/api/rooms/general/sessions/${id}`,
        { confirm: true, latestSeq: db.latestSeq("general", id) },
        "DELETE",
      );
    } finally {
      finish("mock-image");
    }
    await responseTo(emit("菜单"));
    expect(sent.some((item) => item.rich?.body?.includes("这条要撤下"))).toBe(false);
  });

  it("已删子会话的合并推送在发送前取消", async () => {
    const { db, api, clock, send, helper, emit, responseTo, sent } = await setup();
    const id = db.createSession("general", "稍后删除");
    await responseTo(emit("/level agents"));
    send(helper, id, "不再合并推送");
    await vi.waitUntil(() => db.latestSeq("general", id) > 0);
    await api(
      `/api/rooms/general/sessions/${id}`,
      { confirm: true, latestSeq: db.latestSeq("general", id) },
      "DELETE",
    );
    clock.offset += DIGEST_WINDOW_MS + 1000;
    await responseTo(emit("/menu"));
    await responseTo(emit("/menu"));
    expect(sent.some((item) => item.text.includes("不再合并推送"))).toBe(false);
  });

  it("群里发消息不继承私聊的子会话和对话对象，群消息也不改变私聊去向", async () => {
    const { db, join, emit, responseTo, posted } = await setup();
    const group = { chatType: "group", chatId: "group", mentionsBot: true } as const;
    const id = db.createSession("general", "私聊选择");
    await join("writer");
    await responseTo(emit("/bind general", group));
    await responseTo(emit(`/session ${id}`));
    await responseTo(emit("/to writer"));
    emit("群内派活", group);
    const message = await posted("群内派活");
    expect(message.sessionId).toBeUndefined();
    expect(message.mentions).not.toContain("writer");
    emit("私聊派活");
    expect(await posted("私聊派活")).toMatchObject({ sessionId: id, mentions: ["writer"] });
  });

  it("移出原成员后，引用失败提醒也不能把附件交给主 Agent", async () => {
    const { db, helper, join, emit, responseTo, find, download, sent } = await setup();
    await join("writer");
    const session = db.createSession("general", "异常提醒");
    await responseTo(emit(`/session ${session}`));
    emit("@helper 检查一下");
    const task = await helper.next((event) => event.type === "agent.mentioned");
    if (task.type !== "agent.mentioned") throw new Error("Expected agent.mentioned");
    helper.send({
      type: "invocation.report",
      messageId: task.message.id,
      status: "failed",
      detail: "失败",
    });
    const notice = await find((card) => card.rich?.tone === "danger");
    helper.socket.close();
    await vi.waitUntil(() => db.findParticipant("general", "helper")?.status === "offline");
    db.setRoomBlocked(db.findParticipant("general", "helper")!, true);
    db.updateRoom("general", { leadAgent: "writer", leadMode: "manual" });
    const before = db.latestSeq("general");
    const id = emit("", {
      replyToExternalId: notice.externalId,
      files: [{ kind: "file", key: "private" }],
    });
    await vi.waitUntil(
      () => db.latestSeq("general") > before || sent.some((item) => item.replyTo === id),
    );
    expect(download).not.toHaveBeenCalled();
    expect(db.latestSeq("general")).toBe(before);
  });

  it.each(["原文撤回", "会话归档"])(
    "引用后等待选人时%s，说明原因且不下载文件也不派活",
    async (change) => {
      const { db, api, join, emit, responseTo, push, click, download } = await setup();
      await join("helper2");
      const session = db.createSession("general", "选人");
      const card = await push(session);
      const picker = await responseTo(
        emit("@hel 看下文件", {
          replyToExternalId: card.externalId,
          files: [{ kind: "file", key: "private" }],
        }),
      );
      const value = picker.rich!.actions!.find((item) => item.value.agent === "helper")!.value;
      const original = db.getMessages("general", 0, undefined, session)[0]!;
      if (change === "会话归档")
        await api("/api/rooms/general/sessions", { id: session, archived: true });
      else db.deleteMessage(db.findParticipant("general", "helper")!, original.id);
      const failed = click(picker, value);
      expect(failed?.rich?.resolved?.ok).toBe(false);
      expect(failed?.toast?.text).toContain(change === "会话归档" ? "已归档" : "无法确定");
      expect(download).not.toHaveBeenCalled();
      expect(db.listInvocations("general")).toEqual([]);
    },
  );

  async function digestFixture(multiple = false, main = false) {
    const state = await setup();
    const { db, join, helper, push, emit, responseTo, send, clock, find } = state;
    const writer = await join("writer");
    const source = main ? "main" : db.createSession("general", "甲");
    const current = db.createSession("general", "乙");
    const single = await push(source);
    await responseTo(emit("/level agents"));
    send(helper, source, "第一段");
    await vi.waitUntil(() => db.getMessages("general").some((m) => m.content === "第一段"));
    send(multiple ? writer : helper, source, "第二段");
    await vi.waitUntil(() => db.getMessages("general").some((m) => m.content === "第二段"));
    clock.offset += DIGEST_WINDOW_MS + 1_000;
    emit("/menu");
    const digest = await find((item) => item.rich?.sections?.length === 2);
    const follow = (body: string) =>
      digest
        .rich!.sections!.find((section) => section.body === body)!
        .menu!.find(({ value }) => value.do === "follow")!.value;
    await responseTo(emit(`/session ${current}`));
    db.updateRoom("general", { leadAgent: "writer", leadMode: "manual" });
    const original = db.findParticipant("general", "helper")!;
    return { ...state, source, single, digest, follow, original };
  }

  type DigestFixture = Awaited<ReturnType<typeof digestFixture>>;

  // 保留子会话本身。后面补足最近消息窗口，少补一条就会留下合并卡的最后一段。
  async function pruneCards({ app, db, clock, source }: DigestFixture, keepLast = false) {
    const originals = db.getMessages("general", 0, undefined, source);
    expect(originals).toHaveLength(3);
    const owner = db.findParticipant("general", "rd")!;
    const count = keepLast ? RETENTION_KEEP_RECENT - 1 : RETENTION_KEEP_RECENT;
    for (let i = 0; i < count; i++) {
      db.createMessage(owner, { content: "近期消息", clientMessageId: `keep-${i}` });
    }
    const offset = clock.offset;
    try {
      clock.offset += 8 * 86_400_000;
      const session = await app.inject({
        method: "GET",
        url: "/api/local/session",
        headers: { "x-hive-owner": (app as unknown as { localSecret: string }).localSecret },
      });
      const result = await app.inject({
        method: "POST",
        url: "/api/local/rooms/general/prune",
        headers: { "x-hive-owner": session.json().owner.ownerToken },
        payload: { username: "rd", days: 7, scope: "all" },
      });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().messages).toBe(keepLast ? 2 : 3);
    } finally {
      clock.offset = offset;
    }
    if (source !== "main") expect(db.session("general", source)?.archived).toBe(0);
    expect(originals.filter((m) => db.getMessage(m.id))).toEqual(
      keepLast ? originals.slice(-1) : [],
    );
  }

  async function checkPrunedReplies(
    { db, emit, sent, download }: DigestFixture,
    { externalId }: Sent,
  ) {
    const before = db.latestSeq("general");
    for (const ref of [
      { replyToExternalId: externalId },
      { rootExternalId: externalId },
      { replyToExternalId: externalId, rootExternalId: externalId },
    ]) {
      for (const file of [false, true]) {
        const last = db.latestSeq("general");
        const id = file
          ? emit("", { ...ref, files: [{ kind: "file", key: "private" }] })
          : emit("请再检查", ref);
        await vi.waitUntil(
          () => db.latestSeq("general") > last || sent.some((item) => item.replyTo === id),
          { interval: 10 },
        );
      }
    }
    expect.soft(download).not.toHaveBeenCalled();
    expect.soft(db.latestSeq("general")).toBe(before);
    expect.soft(db.listInvocations("general")).toHaveLength(0);
  }

  it.each(["清理前移出", "清理后移出", "撤回全部原文", "另选对象"])(
    "清理历史（%s），子会话单卡与合并卡都不能派给其他人",
    async (change) => {
      const state = await digestFixture();
      const { db, original, source, single, digest, emit, responseTo } = state;
      if (change === "清理前移出") db.setRoomBlocked(original, true);
      if (change === "撤回全部原文") {
        for (const m of db.getMessages("general", 0, undefined, source))
          db.deleteMessage(original, m.id);
      }
      if (change === "另选对象") {
        db.updateRoom("general", { leadAgent: null, leadMode: "manual" });
        await responseTo(emit("/to writer"));
      }
      // 保证旧卡不是连接最后一次投递，否则清理时它的投递记录会留下。
      await responseTo(emit("/menu"));
      await pruneCards(state);
      if (change === "清理后移出") db.setRoomBlocked(original, true);
      await checkPrunedReplies(state, single);
      await checkPrunedReplies(state, digest);
    },
  );

  it.each(["同人", "多人"])("%s合并卡只清理第一段，仍可继续问第二段", async (kind) => {
    const state = await digestFixture(kind === "多人");
    const { db, digest, follow, original, click, posted, source, emit, responseTo } = state;
    if (kind === "同人") {
      const first = db.getMessages("general").find((m) => m.content === "第一段")!;
      db.deleteMessage(original, first.id);
    }
    await responseTo(emit("/menu"));
    await pruneCards(state, true);
    if (kind === "多人") await checkPrunedReplies(state, digest);
    const legacy = { ...follow("第一段") };
    delete legacy.message;
    expect(click(digest, legacy)?.toast?.type).toBe("error");
    expect(click(digest, follow("第一段"))?.toast?.type).toBe("error");
    expect(click(digest, follow("第二段"))?.toast?.type).toBe("success");
    emit("确认存留段");
    const message = await posted("确认存留段");
    expect(message.sessionId).toBe(source);
    expect(db.invocationsForMessage(message.id).map((task) => task.agentName)).toEqual([
      kind === "多人" ? "writer" : "helper",
    ]);
  });

  it("等待选人时清理历史，点选后不能下载或投递", async () => {
    const state = await digestFixture();
    const { db, join, digest, click, emit, responseTo, download } = state;
    await join("helper2");
    const picker = await responseTo(
      emit("@hel 核对", {
        replyToExternalId: digest.externalId,
        files: [{ kind: "file", key: "private" }],
      }),
    );
    const value = picker.rich!.actions!.find((item) => item.value.agent === "helper")!.value;
    await pruneCards(state);
    const before = db.latestSeq("general");
    expect.soft(click(picker, value)?.rich?.resolved?.ok).toBe(false);
    expect(download).not.toHaveBeenCalled();
    expect(db.latestSeq("general")).toBe(before);
  });

  it.each(["主对话", "主对话（聊天 ID）", "子会话"])(
    "%s合并卡缺段，投递记录过期也不猜剩余的发言人",
    async (location) => {
      const state = await digestFixture(true, location !== "子会话");
      const { db, digest, emit, responseTo } = state;
      await responseTo(emit("/menu"));
      if (location === "主对话（聊天 ID）") {
        // 任务来自飞书时，私聊推送可以回到已有聊天，而非按用户 ID 新发。
        for (const table of ["im_links", "im_deliveries"]) {
          const result = db
            .connection()
            .prepare(`UPDATE ${table} SET chat_id = 'dm' WHERE external_id = ?`)
            .run(digest.externalId);
          expect(result.changes).toBe(2);
        }
      }
      await pruneCards(state, true);
      const store = new ImStore(db.connection(), SecretBox.open(undefined));
      const { id } = store.listConnections()[0]!;
      const expired = "2000-01-01T00:00:00.000Z";
      db.connection()
        .prepare("UPDATE im_deliveries SET updated_at=? WHERE external_id=?")
        .run(expired, digest.externalId);
      db.connection()
        .prepare("UPDATE im_external_rooms SET created_at=? WHERE external_id=?")
        .run(expired, digest.externalId);
      store.pruneDeliveries("2000-02-01T00:00:00.000Z");
      store.noteExternalRoom(id, "new-ack", "general");
      expect(store.deliveryByExternal(id, digest.externalId)).toBeUndefined();
      expect(store.linkedMessageIds(id, digest.externalId)).toHaveLength(1);
      await checkPrunedReplies(state, digest);
    },
  );

  it("下载附件时清理历史，回复旧卡不再入库", async () => {
    const state = await digestFixture();
    const { db, single, emit, responseTo, download } = state;
    let resume!: () => void;
    download.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        resume = resolve;
      });
      return { name: "report.txt", data: Buffer.from("report") };
    });
    const id = emit("", {
      rootExternalId: single.externalId,
      files: [{ kind: "file", key: "private" }],
    });
    await vi.waitUntil(() => !!resume);
    try {
      await pruneCards(state);
    } finally {
      resume();
    }
    await responseTo(id);
    expect(db.getMessages("general", 0, undefined, state.source)).toEqual([]);
    expect(db.listInvocations("general")).toEqual([]);
  });

  it.each(["移出", "改名后移出", "改名后仍在房间"])(
    "同一人连续发言后%s，直接引用合并卡按原成员身份核对文字和文件",
    async (change) => {
      const { db, source, digest, helper, original, join, emit, sent, download } =
        await digestFixture();
      helper.socket.close();
      await vi.waitUntil(() => db.getParticipant(original.id)?.status === "offline");
      if (change !== "移出") {
        renameHelper(db);
        await join("helper");
        expect(db.findParticipant("general", "helper")!.id).not.toBe(original.id);
      }
      const stays = change === "改名后仍在房间";
      if (stays) await join("renamed");
      else db.setRoomBlocked(db.getParticipant(original.id)!, true);
      const rootExternalId = digest.externalId;
      const replyToExternalId = rootExternalId;
      const reply = async (text: string, ref: Partial<ImInbound>) => {
        const last = db.latestSeq("general");
        const id = emit(text, ref);
        await vi.waitUntil(
          () => db.latestSeq("general") > last || sent.some((item) => item.replyTo === id),
          { interval: 10 },
        );
      };
      for (const away of stays ? [false] : [false, true]) {
        // 离线超过两分钟后，房间会把没人接的消息交给主 Agent。
        if (away)
          db.connection()
            .prepare("UPDATE participants SET last_seen_at = ? WHERE id = ?")
            .run(new Date(Date.now() - 160_000).toISOString(), original.id);
        const before = db.latestSeq("general");
        for (const ref of [
          { replyToExternalId },
          { rootExternalId },
          { replyToExternalId, rootExternalId },
        ]) {
          await reply("继续核对", ref);
          await reply("", { ...ref, files: [{ kind: "file", key: "private" }] });
        }
        const messages = db.getMessages("general", before);
        expect.soft(download).toHaveBeenCalledTimes(stays ? 3 : 0);
        expect.soft(messages).toHaveLength(stays ? 6 : 0);
        expect.soft(messages.filter((m) => m.attachments?.length)).toHaveLength(stays ? 3 : 0);
        for (const message of messages) expect(message.sessionId).toBe(source);
        const recipients = messages.flatMap((m) =>
          db.invocationsForMessage(m.id).map((task) => task.agentId),
        );
        expect.soft(recipients).toEqual(stays ? Array(6).fill(original.id) : []);
      }
    },
  );

  it("单条及同人合并推送的原文全部撤回后，不能引用、发文件或继续问它", async () => {
    const { db, single, digest, original, source, follow, click, emit, responseTo, download } =
      await digestFixture();
    const messages = db.getMessages("general", 0, undefined, source);
    expect(messages).toHaveLength(3);
    for (const message of messages) db.deleteMessage(original, message.id);
    const before = db.latestSeq("general");
    for (const card of [single, digest]) {
      const value = card === single ? action(single, "follow") : follow("第一段");
      expect.soft(click(card, value)?.toast?.type).toBe("error");
      await responseTo(emit("继续核对", { replyToExternalId: card.externalId }));
      await responseTo(
        emit("", { rootExternalId: card.externalId, files: [{ kind: "file", key: "private" }] }),
      );
    }
    expect(download).not.toHaveBeenCalled();
    expect(db.latestSeq("general")).toBe(before);
    expect(db.listInvocations("general")).toEqual([]);
  });

  it.each(["同人", "多人"])("%s合并卡只撤回一段时，仅存留的段落可以继续问它", async (kind) => {
    const { db, source, digest, original, follow, click, emit, posted } = await digestFixture(
      kind === "多人",
    );
    const first = db.getMessages("general").find((m) => m.content === "第一段")!;
    db.deleteMessage(original, first.id);
    expect.soft(click(digest, follow("第一段"))?.toast?.type).toBe("error");
    expect(click(digest, follow("第二段"))?.toast?.type).toBe("success");
    emit("只问第二段");
    const message = await posted("只问第二段");
    expect(message.sessionId).toBe(source);
    expect(db.invocationsForMessage(message.id).map((task) => task.agentName)).toEqual([
      kind === "多人" ? "writer" : "helper",
    ]);
  });

  it.each(["单卡", "合并卡"])("引用%s后，文件下载期间撤回全部原文，不能继续投递", async (kind) => {
    const { db, source, single, digest, original, emit, responseTo, download } =
      await digestFixture();
    const before = db.latestSeq("general");
    let resume!: () => void;
    download.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        resume = resolve;
      });
      return { name: "report.txt", data: Buffer.from("report") };
    });
    const input = emit("补充材料", {
      ...(kind === "单卡"
        ? { replyToExternalId: single.externalId }
        : { rootExternalId: digest.externalId }),
      files: [{ kind: "file", key: "private" }],
    });
    await vi.waitUntil(() => !!resume);
    try {
      for (const m of db.getMessages("general", 0, undefined, source))
        db.deleteMessage(original, m.id);
    } finally {
      resume();
    }
    await responseTo(input);
    expect(db.latestSeq("general")).toBe(before);
    expect(db.listInvocations("general")).toEqual([]);
  });
});
