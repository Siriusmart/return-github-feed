import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteMention } from "@superhive/protocol";
import { HiveDatabase } from "../database.js";
import { renderFeishuCard } from "./feishu-card.js";
import { ImHub, type ImHubDeps } from "./im-hub.js";
import { ImStore, TRANSIENT_PENDING_MAX_MS } from "./im-store.js";
import { remoteMentionRich, remoteMentionText } from "./remote-mention-card.js";
import { SecretBox } from "./secret-box.js";
import type { ImChannelDriver, ImRich, ImTransportEvents } from "./types.js";

/**
 * 别人的 Hive 上有人 @ 你，推到房主自己的飞书私聊（ImHub.notifyOwnerRemoteMention）。
 * 用假的 IM 通道（飞书、个人微信各一个），不往真飞书发任何东西
 */
const disposers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
  vi.useRealTimers();
});

const KEY = "0123456789ab";
const MESSAGE_ID = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

const mention = (patch: Partial<RemoteMention> = {}): RemoteMention => ({
  key: KEY,
  roomId: "design",
  messageId: MESSAGE_ID,
  seq: 42,
  senderName: "小红",
  preview: "@rd 看一下这版设计稿",
  createdAt: "2026-12-15T07:00:00.000Z",
  ...patch,
});

type Sent = { chatId: string; rich?: ImRich; text: string };

async function setup(options: { channels?: Array<"feishu" | "wechat">; now?: () => number } = {}) {
  const database = new HiveDatabase(":memory:");
  disposers.push(() => database.close());
  const store = new ImStore(database.connection(), SecretBox.open(undefined));
  const sent: Sent[] = [];
  const callbacks: Partial<Record<"feishu" | "wechat", ImTransportEvents>> = {};
  const driver = (channel: "feishu" | "wechat"): ImChannelDriver => ({
    channel,
    maxTextLength: 5000,
    ...(channel === "feishu" ? { richTextLength: 5000 } : {}),
    login: async () => {
      throw new Error("not used");
    },
    createTransport: () => ({
      start: async (events) => {
        callbacks[channel] = events;
        events.onStatus("connected");
      },
      sendText: async (chatId, text) => {
        sent.push({ chatId, text });
        return `ext-${sent.length}`;
      },
      ...(channel === "feishu"
        ? {
            sendRich: async (chatId: string, rich: ImRich, text: string) => {
              sent.push({ chatId, rich, text });
              return `ext-${sent.length}`;
            },
          }
        : {}),
      close: async () => undefined,
    }),
  });
  const channels = options.channels ?? ["feishu", "wechat"];
  for (const channel of channels)
    store.createConnection({
      roomId: "general",
      channel,
      ownerName: "rd",
      ownerActorId: `${channel}-owner`,
      label: channel,
      config: { appId: "test", cardCallbacks: "1" },
      secret: "test",
    });
  const deps: ImHubDeps = {
    store,
    drivers: { feishu: driver("feishu"), wechat: driver("wechat") },
    getRoom: (id) => database.getRoom(id),
    listRoomNames: () => database.listRoomNames(),
    findParticipant: (id, name) => database.findParticipant(id, name),
    getMessage: () => undefined,
    getInvocation: () => undefined,
    invocationAncestors: () => [],
    post: () => {
      throw new Error("not used");
    },
    choose: () => {
      throw new Error("not used");
    },
    retry: () => undefined,
    cancel: () => undefined,
    dismiss: () => undefined,
    extendBudget: () => undefined,
    invocationsFor: () => [],
    readAttachment: async () => undefined,
    saveFiles: async () => ({}),
    participants: () => [],
    roomTasks: () => ({ running: 0, waiting: 0 }),
    isWaiting: () => false,
    webUrl: (roomId: string, query?: Record<string, string>) =>
      `https://hive.test/${query ? `?${new URLSearchParams(query).toString()}` : ""}#${roomId}`,
    loginUrl: (_connectionId, roomId, query) =>
      `https://hive.test/?${new URLSearchParams({ login: "ticket", ...query }).toString()}#${roomId}`,
    onConnectionsChanged: () => undefined,
    log: () => undefined,
    ...(options.now ? { now: options.now } : {}),
  };
  const hub = new ImHub(deps);
  disposers.push(() => hub.close());
  hub.start();
  for (const channel of channels) await vi.waitFor(() => expect(callbacks[channel]).toBeDefined());
  const rows = () =>
    database
      .connection()
      .prepare(
        "SELECT event_key, chat_id, status, text, rich_json FROM im_deliveries WHERE event_key LIKE 'remote-mention:%' ORDER BY rowid",
      )
      .all() as Array<{
      event_key: string;
      chat_id: string;
      status: string;
      text: string;
      rich_json: string | null;
    }>;
  return { hub, store, sent, rows };
}

const context = { hiveName: "小明的 Hive", roomName: "设计评审" };

describe("别人的 Hive 上 @ 你：推到飞书私聊", () => {
  it("只推飞书、不推微信：一张卡片写着谁、哪台 Hive 的哪个房间、开头一段，按钮打开本机界面的那一条", async () => {
    const { hub, sent } = await setup();
    expect(hub.notifyOwnerRemoteMention(mention(), context)).toBe(1);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const [card] = sent;
    expect(card!.chatId).toBe("user:feishu-owner");
    expect(card!.rich).toMatchObject({
      title: "小红 在 小明的 Hive 里 @ 了你",
      room: "设计评审",
      subtitle: "小明的 Hive",
      tone: "mention",
      body: "@rd 看一下这版设计稿",
      link: { label: "打开", button: true },
    });
    // 带房主登录票，打开 #@编号/房间 并跳到这一条
    const url = new URL(card!.rich!.link!.url);
    expect(url.hash).toBe(`#@${KEY}/design`);
    expect(url.searchParams.get("message")).toBe(MESSAGE_ID);
    expect(url.searchParams.get("login")).toBe("ticket");
    expect(card!.rich!.note).toContain("在这里回复不会发过去");
  });

  it("同一条只推一次：断线重连、本机重启后再交过来也不推第二次", async () => {
    const { hub, sent, rows } = await setup({ channels: ["feishu"] });
    hub.notifyOwnerRemoteMention(mention(), context);
    hub.notifyOwnerRemoteMention(mention(), context);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    // 另一台对方上同一个消息 ID（不可能撞上，但编号不同就是不同的一条）
    hub.notifyOwnerRemoteMention(mention({ key: "ba9876543210" }), context);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(rows().map((row) => row.event_key)).toEqual([
      `remote-mention:${KEY}:${MESSAGE_ID}`,
      `remote-mention:ba9876543210:${MESSAGE_ID}`,
    ]);
  });

  it("发出去以后推送队列里那一行没有正文，只留去重用的键", async () => {
    const { hub, sent, rows } = await setup({ channels: ["feishu"] });
    hub.notifyOwnerRemoteMention(mention(), context);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await vi.waitFor(() => expect(rows()[0]?.status).toBe("sent"));
    expect(rows()).toEqual([
      {
        event_key: `remote-mention:${KEY}:${MESSAGE_ID}`,
        chat_id: "user:feishu-owner",
        status: "sent",
        text: "",
        rich_json: null,
      },
    ]);
  });

  it("飞书一直断着：1 小时还没发出去的不再补发，整行删掉；别的推送不受影响", async () => {
    let now = Date.now();
    const { hub, store, rows } = await setup({ channels: ["feishu"], now: () => now });
    // 连接断着：直接排进队列，不发
    const connection = store.listConnections()[0]!;
    store.setStatus(connection.id, "error", "飞书断了");
    hub.notifyOwnerRemoteMention(mention(), context);
    store.enqueue({
      connectionId: connection.id,
      eventKey: "notice:other",
      chatId: "user:feishu-owner",
      text: "别的提醒",
    });
    await hub.pump();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.text).toContain("看一下这版设计稿");
    // 队列里的创建时间是真时间：把钟拨到它之后一小时多
    now = Date.now() + TRANSIENT_PENDING_MAX_MS + 60_000;
    await hub.pump();
    expect(rows()).toEqual([]);
    expect(store.pendingFor(connection.id).map((item) => item.eventKey)).toEqual(["notice:other"]);
  });

  it("飞书断着时排着的：那台忘掉了、身份结束了就删掉，飞书连上以后也不发；别的 Hive、别的推送不受影响", async () => {
    const { hub, store, sent, rows } = await setup({ channels: ["feishu"] });
    const connection = store.listConnections()[0]!;
    store.setStatus(connection.id, "error", "飞书断了");
    hub.notifyOwnerRemoteMention(mention(), context);
    hub.notifyOwnerRemoteMention(
      mention({
        key: "ba9876543210",
        messageId: "7a2b3c4d-5e6f-4a70-8b9c-0d1e2f3a4b5c",
        preview: "@rd 另一台的",
      }),
      context,
    );
    store.enqueue({
      connectionId: connection.id,
      eventKey: "notice:other",
      chatId: "user:feishu-owner",
      text: "别的提醒",
    });
    expect(hub.dropRemoteMentions(KEY)).toBe(1);
    expect(rows().map((row) => row.event_key)).toEqual([
      "remote-mention:ba9876543210:7a2b3c4d-5e6f-4a70-8b9c-0d1e2f3a4b5c",
    ]);
    store.setStatus(connection.id, "connected");
    await hub.pump();
    const texts = sent.map((item) => item.text).join("\n");
    expect(texts).not.toContain("看一下这版设计稿");
    expect(texts).toContain("另一台的");
    expect(texts).toContain("别的提醒");
  });

  it("没连飞书（只连了微信）：什么也不推", async () => {
    const { hub, sent, rows } = await setup({ channels: ["wechat"] });
    expect(hub.notifyOwnerRemoteMention(mention(), context)).toBe(0);
    await hub.pump();
    expect(sent).toEqual([]);
    expect(rows()).toEqual([]);
  });
});

describe("卡片里对方给的内容只是字", () => {
  const hostile = mention({
    senderName: "[点我](https://evil.test) <at id=all></at>",
    preview:
      '# 标题\n[领奖](https://evil.test/x) www.evil.test <at user_id="all">所有人</at>\n- 列表',
  });
  const hostileContext = {
    hiveName: "<at id=all></at> [官方](https://evil.test)",
    roomName: "# 房间",
  };

  it("飞书卡片：Markdown 里链接、网址、<at>、标题、列表都不生效；标题、房间、副标题按纯文本画", () => {
    const rich = remoteMentionRich("zh-CN", hostile, hostileContext, "https://hive.test/#@x/y");
    const card = renderFeishuCard(rich) as {
      header: { title: { tag: string }; subtitle: { tag: string } };
      body: { elements: Array<{ tag: string; content?: string }> };
    };
    expect(card.header.title.tag).toBe("plain_text");
    expect(card.header.subtitle.tag).toBe("plain_text");
    const markdown = card.body.elements
      .filter((element) => element.tag === "markdown")
      .map((element) => element.content ?? "")
      .join("\n");
    expect(markdown).toContain("领奖");
    // 链接写法被零宽空格打断，网址点不了
    expect(markdown).not.toMatch(/\]\(https?:/);
    expect(markdown).not.toContain("https://evil.test");
    expect(markdown).not.toContain("www.evil");
    // 尖括号成了实体，不会变成提及
    expect(markdown).not.toMatch(/<at\b/);
    // 行首的 # 和 - 不再是标题、列表
    expect(markdown).not.toMatch(/^#/m);
    expect(markdown).not.toMatch(/^- /m);
    // 通知栏预览（summary）是纯文字，只拦 <at>
    expect(JSON.stringify(card)).not.toMatch(/"summary":\{"content":"[^"]*<at/);
  });

  it("文字版：<at> 换成全角尖括号", () => {
    const text = remoteMentionText("zh-CN", hostile, hostileContext, undefined);
    expect(text).not.toMatch(/<at\b/i);
    expect(text).toContain("＜at");
  });

  it("英文", () => {
    const rich = remoteMentionRich("en", mention(), context, undefined);
    expect(rich.title).toBe("小红 mentioned you on 小明的 Hive");
    expect(rich.link).toBeUndefined();
    expect(rich.note).toContain("Replying here won't post there");
  });
});
