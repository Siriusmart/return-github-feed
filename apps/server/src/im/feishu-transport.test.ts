import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FeishuItem } from "./feishu-content.js";
import { buildBotMenu } from "./im-bot-menu.js";
import type { ImInbound, ImQuoteStamp, ImRich, ImTransport, ImTransportEvents } from "./types.js";

type RequestOptions = { method?: string; url: string; params?: Record<string, unknown> };

const handlers: Record<string, (data: unknown) => unknown> = {};
const request = vi.fn<(options: RequestOptions) => Promise<unknown>>();
const chatGet = vi.fn<(options: unknown) => Promise<unknown>>(async () => ({}));
const resourceGet = vi.fn<(options: unknown) => Promise<unknown>>(async () => ({
  getReadableStream: () => Readable.from([Buffer.from("img")]),
}));
type SendOptions = { data: { msg_type: string; content: string } };
const messageCreate = vi.fn<(options: SendOptions) => Promise<unknown>>(async () => ({
  code: 0,
  data: { message_id: "om_sent" },
}));
const imageCreate = vi.fn<(options: unknown) => Promise<unknown>>(async () => ({
  image_key: "img_v3_up",
}));
const registerApp = vi.fn<(options: Record<string, any>) => Promise<unknown>>(async () => ({}));
/** SDK 的 Client、WSClient 被构造时拿到的参数（看有没有把我们自己的 logger 交进去） */
const sdkParams: Array<Record<string, any>> = [];
vi.mock("@larksuiteoapi/node-sdk", () => ({
  registerApp: (options: Record<string, any>) => registerApp(options),
  Client: class {
    constructor(params: Record<string, any>) {
      sdkParams.push(params);
    }
    request = (options: RequestOptions) => request(options);
    im = {
      chat: { get: (options: unknown) => chatGet(options) },
      messageResource: { get: (options: unknown) => resourceGet(options) },
      message: { create: (options: SendOptions) => messageCreate(options) },
      image: { create: (options: unknown) => imageCreate(options) },
    };
  },
  EventDispatcher: class {
    register(map: Record<string, (data: unknown) => unknown>) {
      Object.assign(handlers, map);
      return this;
    }
  },
  WSClient: class {
    constructor(params: Record<string, any>) {
      sdkParams.push(params);
    }
    start = async () => undefined;
    close = () => undefined;
  },
  Domain: { Feishu: "feishu", Lark: "lark" },
  LoggerLevel: { error: "error" },
}));

const { feishuDriver } = await import("./feishu.js");

/** GET /messages/{id} 返回什么；thread 列表返回什么；哪些 id 拉取时报错 */
const messages = new Map<string, FeishuItem[]>();
const threads = new Map<string, FeishuItem[]>();
const failures = new Map<string, unknown>();

const BOT = "ou_bot";
const T0 = new Date(new Date().getFullYear(), 10, 30, 9, 0).getTime();
const at = (minutes: number) => String(T0 + minutes * 60_000);
const user = (id: string, name?: string) => ({
  id,
  id_type: "open_id",
  sender_type: "user",
  ...(name ? { sender_name: name } : {}),
});
const text = (value: string) => ({ content: JSON.stringify({ text: value }) });

function event(
  message: Record<string, unknown> & { message_id: string },
  senderId = "ou_owner",
): unknown {
  return {
    sender: { sender_id: { open_id: senderId }, sender_type: "user" },
    message: {
      chat_id: "oc_1",
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: "hi" }),
      ...message,
    },
  };
}

async function started(
  events: Partial<
    Pick<
      ImTransportEvents,
      | "contextWanted"
      | "nameOf"
      | "onAction"
      | "onMessage"
      | "sessionVersion"
      | "quoteStamp"
      | "watchMentions"
    >
  > = {},
  config: Record<string, string> = {},
) {
  const transport: ImTransport = feishuDriver.createTransport({
    config: { appId: "cli_app", ...config },
    secret: "secret",
    kv: { get: () => undefined, set: () => undefined, delete: () => undefined },
  });
  const received: ImInbound[] = [];
  await transport.start({
    onMessage: (message) => received.push(message),
    onStatus: () => undefined,
    ...events,
  });
  const emit = (value: unknown) => handlers["im.message.receive_v1"]!(value);
  return { transport, received, emit };
}

const getCalls = () =>
  request.mock.calls
    .map(([options]) => options)
    .filter((options) => /\/messages\/./.test(options.url));

beforeEach(() => {
  messages.clear();
  threads.clear();
  failures.clear();
  request.mockReset();
  chatGet.mockClear();
  resourceGet.mockClear();
  messageCreate.mockClear();
  imageCreate.mockClear();
  request.mockImplementation(async (options) => {
    if (options.url === "/open-apis/bot/v3/info") return { bot: { open_id: BOT } };
    const match = /\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(options.url);
    if (match) {
      const id = match[1]!;
      if (failures.has(id)) throw failures.get(id);
      return { code: 0, data: { items: messages.get(id) ?? [] } };
    }
    if (options.url === "/open-apis/im/v1/messages") {
      const id = String(options.params?.container_id);
      if (failures.has(id)) throw failures.get(id);
      return { code: 0, data: { items: threads.get(id) ?? [], has_more: false } };
    }
    return { code: 0, data: {} };
  });
});

describe("飞书转发的聊天记录", () => {
  it("私聊补全期间排队的消息保留各自到达时的会话选择版本", async () => {
    let version = 1;
    const onMessage = vi.fn<ImTransportEvents["onMessage"]>();
    const { emit } = await started({
      onMessage,
      sessionVersion: () => version,
      contextWanted: () => ({ parent: true }),
    });
    emit(event({ chat_type: "p2p", message_id: "om_first", parent_id: "om_parent" }));
    emit(event({ chat_type: "p2p", message_id: "om_next" }));
    version++;
    emit(event({ chat_type: "p2p", message_id: "om_last" }));
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(3));
    expect(onMessage.mock.calls.map(([message, v]) => [message.externalId, v])).toEqual([
      ["om_first", 1],
      ["om_next", 1],
      ["om_last", 2],
    ]);
  });
  it("拉出每一条：原发送人的名字、时间、内容；@ 不叫醒房间里的 Agent，图片照常收下", async () => {
    messages.set("om_fw", [
      {
        message_id: "om_fw",
        msg_type: "merge_forward",
        body: { content: "Merged and Forwarded Message" },
      },
      {
        message_id: "om_s1",
        upper_message_id: "om_fw",
        msg_type: "text",
        create_time: at(1),
        sender: user("ou_a", "张三"),
        body: text("@_user_1 周五能发版吗"),
        mentions: [{ key: "@_user_1", id: "ou_b", name: "helper" }],
      },
      {
        message_id: "om_s2",
        upper_message_id: "om_fw",
        msg_type: "image",
        create_time: at(2),
        sender: user("ou_b"),
        body: { content: JSON.stringify({ image_key: "img_1" }) },
      },
      {
        message_id: "om_s0",
        upper_message_id: "om_fw",
        msg_type: "text",
        create_time: at(0),
        sender: { id: "cli_other", id_type: "app_id", sender_type: "app" },
        body: text("构建失败"),
      },
    ]);
    const { received, emit } = await started({
      nameOf: (id) => (id === "ou_b" ? "李四" : undefined),
    });
    emit(
      event({
        message_id: "om_fw",
        message_type: "merge_forward",
        content: JSON.stringify({ content: "Merged and Forwarded Message" }),
        mentions: [{ key: "@_user_1", id: { open_id: BOT }, name: "bot" }],
      }),
    );
    await vi.waitFor(() => expect(received).toHaveLength(1));
    const message = received[0]!;
    expect(message.unsupported).toBeFalsy();
    expect(message.text.split("\n")).toEqual([
      "**转发的聊天记录（3 条，11-30）**",
      "> **机器人** 09:00：构建失败",
      "> **张三** 09:01：＠helper 周五能发版吗",
      "> **李四** 09:02：[图片]",
    ]);
    expect(message.text).not.toContain("ou_");
    // 记录里的图片按最外层那条转发的 id 下载（飞书不认子消息的 id）
    expect(message.files).toEqual([{ kind: "image", key: "img_1", messageId: "om_fw" }]);
    expect(getCalls()[0]).toMatchObject({
      method: "GET",
      url: "/open-apis/im/v1/messages/om_fw",
      params: { with_sender_name: true, card_msg_content_type: "user_card_content" },
    });
  });

  it("套着的记录：同一次返回里没有它的子消息时再拉一次；套得太深的只写一句", async () => {
    const forward = (id: string, upper: string, minutes: number): FeishuItem => ({
      message_id: id,
      upper_message_id: upper,
      msg_type: "merge_forward",
      create_time: at(minutes),
      sender: user("ou_a", "张三"),
      body: { content: "Merged and Forwarded Message" },
    });
    const leaf = (id: string, upper: string, value: string): FeishuItem => ({
      message_id: id,
      upper_message_id: upper,
      msg_type: "text",
      create_time: at(5),
      sender: user("ou_c", "王五"),
      body: text(value),
    });
    messages.set("om_l1", [
      { message_id: "om_l1", msg_type: "merge_forward" },
      forward("om_l2", "om_l1", 1),
    ]);
    messages.set("om_l2", [
      { message_id: "om_l2", msg_type: "merge_forward" },
      leaf("om_x", "om_l2", "第二层"),
      {
        message_id: "om_x_img",
        upper_message_id: "om_l2",
        msg_type: "image",
        create_time: at(5),
        sender: user("ou_c", "王五"),
        body: { content: JSON.stringify({ image_key: "img_l2" }) },
      },
      forward("om_l3", "om_l2", 6),
    ]);
    messages.set("om_l3", [
      { message_id: "om_l3", msg_type: "merge_forward" },
      leaf("om_y", "om_l3", "第三层"),
      forward("om_l4", "om_l3", 7),
    ]);
    const { received, emit } = await started();
    emit(event({ message_id: "om_l1", message_type: "merge_forward", content: "{}" }));
    await vi.waitFor(() => expect(received).toHaveLength(1));
    const value = received[0]!.text;
    expect(value).toContain("> > **王五** 09:05：第二层");
    expect(value).toContain("> > > **王五** 09:05：第三层");
    // 第四层不再拉
    expect(getCalls().map((call) => call.url.split("/").pop())).toEqual([
      "om_l1",
      "om_l2",
      "om_l3",
    ]);
    expect(value).toMatch(/套得太深/);
    // 里层记录里的图片也按最外层的 id 下载（拿里层记录的 id 飞书同样不认）
    expect(received[0]!.files).toEqual([{ kind: "image", key: "img_l2", messageId: "om_l1" }]);
  });

  it("拉不出来（没权限、撤回）：照旧按不支持的「转发的聊天记录」回一句", async () => {
    failures.set("om_fw", { response: { data: { code: 230002, msg: "no permission" } } });
    const { received, emit } = await started();
    emit(event({ message_id: "om_fw", message_type: "merge_forward", content: "{}" }));
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toMatchObject({ unsupported: true, unsupportedKind: "forward" });
  });

  const privateForward = (ref: Record<string, string> = {}) =>
    event({
      chat_type: "p2p",
      message_id: "om_records",
      message_type: "merge_forward",
      content: "{}",
      ...ref,
    });
  const privateText = (id: string, value: string) =>
    event({ chat_type: "p2p", message_id: id, ...text(value) });

  it("按附言和后续点名各自到达时的成员核对，不按转发记录到达时或解包完成时的名单", async () => {
    let member = "first";
    const checked: Array<[string, boolean | undefined]> = [];
    const { emit } = await started({
      watchMentions: (input) => {
        if (!input.text.startsWith("@hel")) return undefined;
        expect(input.replyToExternalId).toBe("om_card");
        const original = member;
        return () => member === original;
      },
      onMessage: (input, _version, _quote, check) => {
        checked.push([input.externalId, check?.()]);
      },
    });
    messages.set("om_records", [
      {
        message_id: "om_child",
        upper_message_id: "om_records",
        msg_type: "text",
        body: text("材料"),
      },
    ]);
    vi.useFakeTimers();
    try {
      emit(privateForward({ parent_id: "om_card" }));
      emit(privateText("om_note", "@hel 请复核"));
      member = "second";
      emit(
        event({
          chat_type: "p2p",
          message_id: "om_next",
          parent_id: "om_card",
          ...text("@helper 查看附件"),
        }),
      );
      await vi.advanceTimersByTimeAsync(1501);
      expect(checked).toEqual([
        ["om_note", false],
        ["om_next", true],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("转发和排队消息保留各自到达时的原件，直接父消息可以是前一条待补全的转发", async () => {
    const stamps = new Map<string, string | null>([
      ["om_card", "original"],
      ["om_root", "root"],
      ["om_lost", null],
    ]);
    const received: Array<[string, ImQuoteStamp | undefined]> = [];
    const { emit } = await started({
      quoteStamp: (id) => stamps.get(id),
      onMessage: (message, _version, quote) => {
        received.push([message.externalId, quote]);
        if (message.mergedForwardId) stamps.set(message.mergedForwardId, "merged");
      },
    });
    messages.set("om_records", [
      { message_id: "om_records", msg_type: "merge_forward" },
      {
        message_id: "om_piece",
        upper_message_id: "om_records",
        msg_type: "text",
        sender: user("ou_a", "甲"),
        body: text("资料"),
      },
    ]);
    vi.useFakeTimers();
    try {
      emit(privateForward({ parent_id: "om_card" }));
      emit(privateText("om_note", "请整理"));
      const reply = (id: string, parent_id?: string) =>
        emit(event({ chat_type: "p2p", message_id: id, parent_id, root_id: "om_root" }));
      reply("follow", "om_records");
      reply("queued", "om_card");
      reply("root");
      reply("lost", "om_lost");
      stamps.set("om_card", "moved");
      stamps.set("om_lost", "restored");
      stamps.delete("om_root");
      await vi.advanceTimersByTimeAsync(1501);
      expect(received).toEqual([
        ["om_note", "original"],
        ["follow", "merged"],
        ["queued", "original"],
        ["root", "root"],
        ["lost", null],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["空记录", { parent_id: "om_original" }, { replyToExternalId: "om_original" }],
    ["拒绝读取", { root_id: "om_original" }, { rootExternalId: "om_original" }],
    ["超时", { thread_id: "omt_thread" }, { threadId: "omt_thread" }],
  ] as const)(
    "引用的转发%s时，留言与记录共同失败，保留引用和两个 ID",
    async (mode, ref, origin) => {
      const { received, emit } = await started({
        contextWanted: (message) =>
          message.externalId === "om_records"
            ? { parent: true, root: true, files: true }
            : undefined,
      });
      messages.set("om_original", [
        {
          message_id: "om_original",
          msg_type: "image",
          body: { content: JSON.stringify({ image_key: "origin-image" }) },
        },
      ]);
      if (mode === "拒绝读取") failures.set("om_records", { response: { data: { code: 230027 } } });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (mode === "超时")
        request.mockImplementationOnce(async () => {
          await gate;
          return { code: 0, data: { items: [] } };
        });
      vi.useFakeTimers();
      try {
        emit(privateForward(ref));
        emit(privateText("om_note", "请归纳"));
        emit(event({ chat_type: "p2p", message_id: "om_follow", parent_id: "om_note" }));
        await vi.advanceTimersByTimeAsync(10_001);
        expect(received).toHaveLength(2);
        expect(received[0]).toMatchObject({
          ...origin,
          externalId: "om_note",
          mergedForwardId: "om_records",
          unsupported: true,
          unsupportedKind: "forward",
        });
        expect(received[0]?.files).toBeUndefined();
        expect(received[1]).toMatchObject({
          externalId: "om_follow",
          replyToExternalId: "om_note",
        });
        release();
        await vi.advanceTimersByTimeAsync(1);
        expect(received).toHaveLength(2);
        expect(getCalls()).toHaveLength(1);
      } finally {
        release();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["读到记录", true, true],
    ["记录不可用", true, false],
    ["普通转发", false, true],
  ] as const)(
    "%s时在转发和留言之间切换对象，只有引用转发沿用原版本",
    async (_, quoted, readable) => {
      let version = 1;
      const onMessage = vi.fn<ImTransportEvents["onMessage"]>();
      const { emit } = await started({ sessionVersion: () => version, onMessage });
      if (readable) {
        messages.set("om_records", [
          { message_id: "om_records", msg_type: "merge_forward" },
          {
            message_id: "om_piece",
            upper_message_id: "om_records",
            msg_type: "text",
            sender: user("ou_a", "甲"),
            body: text("记录"),
          },
        ]);
      }
      vi.useFakeTimers();
      try {
        emit(privateForward(quoted ? { root_id: "om_card" } : {}));
        await vi.advanceTimersByTimeAsync(500);
        version++;
        emit(privateText("om_note", "概括一下"));
        emit(privateText("om_next", "下一条"));
        await vi.advanceTimersByTimeAsync(1_001);
        const calls = onMessage.mock.calls;
        if (quoted) {
          expect(calls).toMatchObject([
            [
              { externalId: "om_note", mergedForwardId: "om_records", rootExternalId: "om_card" },
              1,
            ],
            [{ externalId: "om_next", text: "下一条" }, 2],
          ]);
          if (readable) expect(calls[0]![0].text).toContain("概括一下");
          else
            expect(calls[0]![0]).toMatchObject({ unsupported: true, unsupportedKind: "forward" });
        } else {
          expect(calls).toMatchObject([
            [{ externalId: "om_records" }, 1],
            [{ externalId: "om_note", text: "概括一下" }, 2],
            [{ externalId: "om_next", text: "下一条" }, 2],
          ]);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["/docs 下的记录", "/session main", "/to writer", "切换会话"])(
    "引用转发后的「%s」单独解析，也不再把下一条文字并入记录",
    async (command) => {
      const { received, emit } = await started();
      vi.useFakeTimers();
      try {
        emit(privateForward({ parent_id: "om_card" }));
        emit(privateText("om_command", command));
        emit(privateText("om_next", "普通消息"));
        await vi.advanceTimersByTimeAsync(1_501);
        expect(received).toMatchObject([
          { externalId: "om_records", unsupported: true, unsupportedKind: "forward" },
          { externalId: "om_command", text: command },
          { externalId: "om_next", text: "普通消息" },
        ]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("未带引用的转发读取失败时仍单独交出留言", async () => {
    const { received, emit } = await started();
    vi.useFakeTimers();
    try {
      emit(privateForward());
      emit(privateText("om_note", "请归纳"));
      await vi.advanceTimersByTimeAsync(1_501);
      expect(received).toMatchObject([
        { externalId: "om_records", unsupported: true, unsupportedKind: "forward" },
        { externalId: "om_note", text: "请归纳" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("同一个会话按到达顺序交出：先到的转发还在拉，后到的文字排在它后面", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    messages.set("om_fw", [
      { message_id: "om_fw", msg_type: "merge_forward" },
      {
        message_id: "om_s1",
        upper_message_id: "om_fw",
        msg_type: "text",
        create_time: at(1),
        sender: user("ou_a", "张三"),
        body: text("记录"),
      },
    ]);
    const base = request.getMockImplementation()!;
    request.mockImplementation(async (options) => {
      if (options.url.endsWith("/om_fw")) await gate;
      return base(options);
    });
    const { received, emit } = await started();
    emit(event({ message_id: "om_fw", message_type: "merge_forward", content: "{}" }));
    emit(event({ message_id: "om_2", content: JSON.stringify({ text: "后到的" }) }));
    // 别的会话不受影响
    emit(
      event({
        message_id: "om_other",
        chat_id: "oc_2",
        content: JSON.stringify({ text: "别的群" }),
      }),
    );
    expect(received.map((message) => message.externalId)).toEqual(["om_other"]);
    release();
    await vi.waitFor(() => expect(received).toHaveLength(3));
    expect(received.map((message) => message.externalId)).toEqual(["om_other", "om_fw", "om_2"]);
  });

  it("私聊里转发记录后紧跟的一句留言：并成一条交出，留言在前、记录在后", async () => {
    messages.set("om_fw", [
      { message_id: "om_fw", msg_type: "merge_forward" },
      {
        message_id: "om_s1",
        upper_message_id: "om_fw",
        msg_type: "text",
        create_time: at(1),
        sender: user("ou_a", "张三"),
        body: text("记录"),
      },
    ]);
    const { received, emit } = await started();
    const p2p = { chat_id: "oc_p2p", chat_type: "p2p" };
    emit(event({ ...p2p, message_id: "om_fw", message_type: "merge_forward", content: "{}" }));
    emit(
      event({ ...p2p, message_id: "om_note", content: JSON.stringify({ text: "帮我总结一下" }) }),
    );
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 3000 });
    // 用留言那条的 id：回复落在留言下面
    expect(received[0]!.externalId).toBe("om_note");
    expect(received[0]!.text).toMatch(
      /^帮我总结一下\n\n\*\*转发的聊天记录（1 条，11-30）\*\*\n> \*\*张三\*\* 09:01：记录$/,
    );
  });
  it("私聊引用转发并附留言，合并后保留原引用和两条输入的 ID，紧随的引用等登记后再查", async () => {
    messages.set("om_records", [
      { message_id: "om_records", msg_type: "merge_forward" },
      {
        message_id: "om_piece",
        upper_message_id: "om_records",
        msg_type: "text",
        sender: user("ou_a", "甲"),
        body: text("记录"),
      },
    ]);
    const received: ImInbound[] = [];
    const { emit } = await started({
      onMessage: (message) => {
        received.push(message);
      },
      contextWanted: (message) =>
        message.replyToExternalId === "om_records" && !received.length
          ? { parent: true }
          : undefined,
    });
    const p2p = { chat_type: "p2p" };
    emit(
      event({
        ...p2p,
        message_id: "om_records",
        message_type: "merge_forward",
        parent_id: "om_original",
        content: "{}",
      }),
    );
    emit(
      event({ ...p2p, message_id: "om_comment", content: JSON.stringify({ text: "归纳一下" }) }),
    );
    emit(event({ ...p2p, message_id: "om_reply", parent_id: "om_records" }));
    await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 3000 });
    expect(received[0]).toMatchObject({
      externalId: "om_comment",
      mergedForwardId: "om_records",
      replyToExternalId: "om_original",
    });
    expect(received[1]?.context).toBeUndefined();
    expect(getCalls()).toHaveLength(1);
  });

  it("记录里机器人发的文字（卡片被拒后 Hive 改发的纯文字）去掉登录票；人发的带参数链接照原样", async () => {
    messages.set("om_fw", [
      { message_id: "om_fw", msg_type: "merge_forward" },
      {
        message_id: "om_s1",
        upper_message_id: "om_fw",
        msg_type: "text",
        create_time: at(1),
        sender: { id: "cli_app", id_type: "app_id", sender_type: "app" },
        body: text(
          "build｜rd-claude 回复了：改好了\n网页查看 http://10.0.0.8:5188/?login=hoi_secret#build",
        ),
      },
      {
        message_id: "om_s2",
        upper_message_id: "om_fw",
        msg_type: "text",
        create_time: at(2),
        sender: user("ou_a", "张三"),
        body: text("这个下载链接给你 https://dl.test/f?token=t_keep"),
      },
    ]);
    const { received, emit } = await started();
    emit(
      event({
        chat_id: "oc_p2p",
        chat_type: "p2p",
        message_id: "om_fw",
        message_type: "merge_forward",
        content: "{}",
      }),
    );
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 3000 });
    expect(received[0]!.text.split("\n")).toEqual([
      "**转发的聊天记录（2 条，11-30）**",
      "> **机器人** 09:01：build｜rd-claude 回复了：改好了",
      "> 网页查看 http://10.0.0.8:5188/#build",
      "> **张三** 09:02：这个下载链接给你 https://dl.test/f?token=t_keep",
    ]);
    expect(received[0]!.text).not.toMatch(/hoi_|login=/);
  });
});

describe("飞书新版卡片、群名片", () => {
  it("新建子会话表单只提交标题，按按钮名或字段与提问作答分开", async () => {
    const onAction = vi.fn<NonNullable<ImTransportEvents["onAction"]>>();
    await started({ onAction });
    const submit = (form: Record<string, unknown>, name?: string) =>
      handlers["card.action.trigger"]!({
        context: { open_message_id: "om_card", open_chat_id: "oc_1" },
        operator: { open_id: "ou_owner" },
        action: { tag: "button", name, form_value: form },
      });
    const form = { session_title: "  语音输入  " };
    submit(form, "session_submit");
    submit(form);
    submit({}, "session_submit");
    submit({ other: "回答" }, "answer_submit");
    expect(onAction.mock.calls.map(([action]) => action.value.do)).toEqual([
      "session_create",
      "session_create",
      "session_create",
      "answer_form",
    ]);
    expect(onAction.mock.calls[0]![0]).toEqual({
      externalId: "om_card",
      chatId: "oc_1",
      operatorId: "ou_owner",
      value: { do: "session_create" },
      form,
    });
  });

  it("新版卡片简化内容只有「请升级」：按原始 JSON 再拉一次读出字", async () => {
    messages.set("om_card", [
      {
        message_id: "om_card",
        msg_type: "interactive",
        body: {
          content: JSON.stringify({
            schema: "2.0",
            header: { title: { tag: "plain_text", content: "部署完成" } },
            body: { elements: [{ tag: "markdown", content: "**prod** 已上线" }] },
          }),
        },
      },
    ]);
    const { received, emit } = await started();
    emit(
      event({
        message_id: "om_card",
        message_type: "interactive",
        content: JSON.stringify({
          title: null,
          elements: [[{ tag: "text", text: "请升级至最新版本客户端，以查看内容" }]],
        }),
      }),
    );
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]!.text).toContain("部署完成");
    expect(received[0]!.text).toContain("**prod** 已上线");
    expect(received[0]!.unsupported).toBeFalsy();
  });

  it("群名片：写出群名", async () => {
    chatGet.mockResolvedValueOnce({ data: { name: "发布群" } });
    const { received, emit } = await started();
    emit(
      event({
        message_id: "om_sc",
        message_type: "share_chat",
        content: JSON.stringify({ chat_id: "oc_9" }),
      }),
    );
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]!.text).toContain("发布群");
    expect(received[0]!.text).not.toContain("oc_9");
  });
});

describe("飞书私聊入站和补读的材料归属", () => {
  const emptyCard = JSON.stringify({ schema: "2.0", body: { elements: [{ tag: "img" }] } });
  const image = { msg_type: "image", body: { content: '{"image_key":"img_ok"}' } };
  const forward = { message_id: "om_fw", msg_type: "merge_forward" };
  const child = { message_id: "om_child", upper_message_id: "om_fw", chat_id: "oc_group" };

  it.each([
    ["空图片卡", "interactive", emptyCard, []],
    ["空代码块", "post", '{"content":[[{"tag":"code_block","text":""}]]}', []],
    ["补读后仍为空的卡片", "interactive", "{}", ["om_empty"]],
  ] as const)(
    "收到%s时私聊标记为空，不借父消息的附件变成有效回答",
    async (_, message_type, content, reads) => {
      const { received, emit } = await started({
        contextWanted: () => ({ parent: true, files: true }),
      });
      messages.set("om_p", [{ message_id: "om_p", ...image }]);
      messages.set("om_empty", [
        { message_id: "om_empty", msg_type: "interactive", body: { content: emptyCard } },
      ]);
      emit(
        event({
          chat_type: "p2p",
          message_id: "om_empty",
          message_type,
          content,
          parent_id: "om_p",
        }),
      );
      await vi.waitFor(() => expect(received).toHaveLength(1));
      expect(received[0]).toMatchObject({ externalId: "om_empty", placeholderOnly: true });
      expect(received[0]?.files).toBeUndefined();
      expect(getCalls().map(({ url }) => url.split("/").pop())).toEqual(reads);
    },
  );

  it("等前一条消息前就标记需要补读的卡片，交出时沿用当时的成员检查", async () => {
    const arrivals: string[] = [];
    const delivered: boolean[] = [];
    let member = "original";
    const { emit } = await started({
      watchMentions: (input, pendingCard) => {
        if (!pendingCard) return undefined;
        arrivals.push(input.externalId);
        const original = member;
        return (target) => !target?.text.includes("@helper") || member === original;
      },
      onMessage: (input, _version, _quote, check) => {
        if (check) delivered.push(check({ roomId: "general", text: input.text }));
      },
    });
    for (const message_id of ["first", "queued"]) {
      messages.set(message_id, [
        {
          message_id,
          msg_type: "interactive",
          body: {
            content: JSON.stringify({ elements: [{ tag: "markdown", content: "@helper 整理" }] }),
          },
        },
      ]);
      emit(event({ chat_type: "p2p", message_id, message_type: "interactive", content: "{}" }));
    }
    expect(arrivals).toEqual(["first", "queued"]);
    member = "newcomer";
    await vi.waitFor(() => expect(delivered).toEqual([false, false]));
  });

  it.each(["post", "interactive", "补读原卡", "补读无序号原卡"])(
    "%s 的提及表把 user_id 和机器人 open_id 关联时，只有该提及不读取父文件",
    async (form) => {
      const { emit, received } = await started({
        contextWanted: () => ({ parent: true, files: true }),
      });
      messages.set("om_p", [{ message_id: "om_p", ...image }]);
      const key = "@_user_1";
      const user_id = "employee_42";
      const row = [{ tag: "at", user_id, user_name: "helper" }];
      const content = JSON.stringify(form === "post" ? { content: [row] } : { elements: [row] });
      for (const open_id of [BOT, "ou_a"]) {
        const message_id = `om_${open_id}`;
        const keyless = form === "补读无序号原卡";
        const needsCard = form === "补读原卡" || keyless;
        if (needsCard)
          messages.set(message_id, [
            {
              message_id,
              msg_type: "interactive",
              body: { content },
              mentions: keyless
                ? [{ id: { user_id, open_id } }, { id: { user_id: "other", open_id: "ou_b" } }]
                : [{ key, id: open_id }],
            },
          ]);
        emit(
          event({
            chat_type: "p2p",
            message_id,
            parent_id: "om_p",
            message_type: needsCard ? "interactive" : form,
            content: needsCard ? "{}" : content,
            mentions: keyless ? [] : [{ key, id: { user_id, open_id }, name: "helper" }],
          }),
        );
      }
      await vi.waitFor(() => expect(received).toHaveLength(2));
      expect(received[0]?.placeholderOnly).toBe(true);
      expect(received[0]?.files).toBeUndefined();
      expect(received[1]).toMatchObject({
        text: expect.stringContaining("@helper"),
        files: [{ key: "img_ok" }],
      });
      expect(getCalls().filter(({ url }) => url.endsWith("/om_p"))).toHaveLength(1);
    },
  );

  it.each(["无序号", "不同序号", "同一序号", "两个节点", "事件同序号"])(
    "原卡重复记录只有员工编号时保留事件里的身份与姓名（%s）",
    async (form) => {
      const { received, emit } = await started({
        contextWanted: () => ({ parent: true, files: true }),
      });
      messages.set("om_p", [{ message_id: "om_p", ...image }]);
      const user_id = "employee_42";
      const key = "@_user_1";
      const second = form === "同一序号" ? key : "@_user_2";
      for (const open_id of [BOT, "ou_person"]) {
        const message_id = "om_" + open_id;
        const full = { key, id: { user_id, open_id }, name: "helper" };
        const nodes = (form === "两个节点" ? [key, second] : [user_id]).map((id) => ({
          tag: "at",
          user_id: id,
          ...(open_id === BOT && { user_name: "helper" }),
        }));
        messages.set(message_id, [
          {
            message_id,
            msg_type: "interactive",
            body: { content: JSON.stringify({ schema: "2.0", body: { elements: nodes } }) },
            mentions: [
              {
                ...(form !== "无序号" && { key: second }),
                id_type: "user_id",
                id: user_id,
                ...(open_id === BOT && { name: "helper" }),
              },
            ],
          },
        ]);
        emit(
          event({
            chat_type: "p2p",
            message_id,
            message_type: "interactive",
            content: "{}",
            parent_id: "om_p",
            mentions: form === "事件同序号" ? [full, { key, id: { user_id } }] : [full],
          }),
        );
      }
      await vi.waitFor(() => expect(received).toHaveLength(2));
      expect(received[0]).toMatchObject({ externalId: "om_ou_bot", placeholderOnly: true });
      expect(received[0]?.files).toBeUndefined();
      expect(received[1]).toMatchObject({
        externalId: "om_ou_person",
        text: expect.stringContaining("@helper"),
        files: [{ key: "img_ok" }],
      });
      expect(getCalls().filter(({ url }) => url.endsWith("/om_p"))).toHaveLength(1);
    },
  );

  it.each(["同一序号", "union_id"])(
    "通过 %s 补读到冲突编号时，按明确身份决定是否读取父文件",
    async (form) => {
      const { received, emit } = await started({
        contextWanted: () => ({ parent: true, files: true }),
      });
      messages.set("om_p", [{ message_id: "om_p", ...image }]);
      const user_id = "shared";
      const key = "@_user_1";
      const viaUnion = form === "union_id";
      for (const [mode, open_id, other] of [
        ["writer", "ou_writer", "ou_helper"],
        ["ambiguous", BOT, "ou_helper"],
        ["person", "ou_writer", BOT],
      ] as const) {
        const message_id = "om_" + mode;
        const node = {
          tag: "at",
          user_id,
          ...(mode !== "ambiguous" && { open_id }),
          user_name: mode === "ambiguous" ? "helper" : "writer",
        };
        messages.set(message_id, [
          {
            message_id,
            msg_type: "interactive",
            body: { content: JSON.stringify({ schema: "2.0", body: { elements: [node] } }) },
            mentions: [
              viaUnion
                ? { id: { union_id: "link", user_id } }
                : { key, id_type: "user_id", id: user_id },
            ],
          },
        ]);
        emit(
          event({
            chat_type: "p2p",
            message_id,
            message_type: "interactive",
            content: "{}",
            parent_id: "om_p",
            mentions: [
              { key: "@_user_10", id: { open_id: other, user_id }, name: "helper" },
              { key, id: { open_id, ...(viaUnion && { union_id: "link" }) } },
            ],
          }),
        );
      }
      await vi.waitFor(() => expect(received).toHaveLength(3));
      for (const message of received) {
        if (message.externalId === "om_ambiguous") {
          expect(message.placeholderOnly).toBe(true);
          expect(message.files).toBeUndefined();
        } else {
          expect(message.text).toContain("@writer");
          expect(message.files).toMatchObject([{ key: "img_ok" }]);
        }
      }
      expect(getCalls().filter(({ url }) => url.endsWith("/om_p"))).toHaveLength(2);
    },
  );

  it("补读原卡后核对全部编号，只有矛盾提及时不查询父附件", async () => {
    const { received, emit } = await started({
      contextWanted: () => ({ parent: true, files: true }),
    });
    messages.set("om_p", [{ message_id: "om_p", ...image }]);
    const key = "@_user_1";
    const other = { key: "@_user_10", id: { user_id: "y", union_id: "common" } };
    for (const [message_id, node] of [
      ["om_split", { user_id: "y" }],
      ["om_mixed", { user_id: "x", union_id: "common" }],
      ["om_borrow", { open_id: "ou_writer", union_id: "common" }],
      ["om_named", { open_id: "ou_writer", union_id: "common", user_name: "writer" }],
    ] as const) {
      const split = message_id === "om_split";
      const elements = [{ tag: "at", ...node }];
      messages.set(message_id, [
        {
          message_id,
          msg_type: "interactive",
          body: { content: JSON.stringify({ schema: "2.0", body: { elements } }) },
          mentions: [{ key, id_type: "user_id", id: "x" }],
        },
      ]);
      emit(
        event({
          chat_type: "p2p",
          message_id,
          message_type: "interactive",
          content: "{}",
          parent_id: "om_p",
          mentions: split
            ? [{ key, id: { open_id: "ou_helper", union_id: "common" }, name: "helper" }, other]
            : [
                { key, id: { open_id: "ou_writer" } },
                { ...other, name: "helper" },
              ],
        }),
      );
    }
    await vi.waitFor(() => expect(received).toHaveLength(4));
    for (const message of received) {
      if (message.externalId === "om_named") {
        expect(message.text).toContain("@writer");
        expect(message.files).toMatchObject([{ key: "img_ok" }]);
      } else {
        expect(message.placeholderOnly).toBe(true);
        expect(message.files).toBeUndefined();
      }
    }
    expect(getCalls().filter(({ url }) => url.endsWith("/om_p"))).toHaveLength(1);
  });

  it("事件和原卡分别给出不同姓名时，单靠混用的编号不能带出父附件", async () => {
    const { received, emit } = await started({
      contextWanted: () => ({ parent: true, files: true }),
    });
    messages.set("om_p", [{ message_id: "om_p", ...image }]);
    const writer = { key: "@_user_10", id: "on_w", id_type: "union_id", name: "writer" };
    const mixed = { tag: "at", user_id: "employee_h", union_id: writer.id };
    for (const [message_id, node] of [
      ["om_mixed", mixed],
      ["om_fallback", { ...mixed, user_name: "writer" }],
      ["om_key", { ...mixed, id: writer.key }],
    ] as const) {
      messages.set(message_id, [
        {
          message_id,
          msg_type: "interactive",
          body: { content: JSON.stringify({ schema: "2.0", body: { elements: [node] } }) },
          mentions: [writer],
        },
      ]);
      emit(
        event({
          chat_type: "p2p",
          message_id,
          message_type: "interactive",
          content: "{}",
          parent_id: "om_p",
          mentions: [{ key: "@_user_1", id: { user_id: mixed.user_id }, name: "helper" }],
        }),
      );
    }
    await vi.waitFor(() => expect(received).toHaveLength(3));
    for (const message of received) {
      if (message.externalId === "om_key") {
        expect(message.text).toContain("@writer");
        expect(message.files).toMatchObject([{ key: "img_ok" }]);
      } else {
        expect(message.placeholderOnly).toBe(true);
        expect(message.files).toBeUndefined();
      }
    }
    expect(getCalls().filter(({ url }) => url.endsWith("/om_p"))).toHaveLength(1);
  });

  it("原卡补齐另一种同值编号或序号的 open_id 后，歧义提及不查询父附件", async () => {
    const { received, emit } = await started({
      contextWanted: () => ({ parent: true, files: true }),
    });
    messages.set("om_p", [{ message_id: "om_p", ...image }]);
    const key = "@_user_1";
    for (const [message_id, attrs] of [
      ["om_bare", { id: "shared", user_name: "writer" }],
      ["om_conflict", { id: key, user_id: "w" }],
      ["om_typed", { union_id: "shared" }],
    ] as const) {
      messages.set(message_id, [
        {
          message_id,
          msg_type: "interactive",
          body: {
            content: JSON.stringify({
              schema: "2.0",
              body: { elements: [{ tag: "at", ...attrs }] },
            }),
          },
          mentions: [
            { key, id: "ou_helper", id_type: "open_id" },
            { key: "@_user_10", id: "shared", id_type: "union_id" },
          ],
        },
      ]);
      emit(
        event({
          chat_type: "p2p",
          message_id,
          message_type: "interactive",
          content: "{}",
          parent_id: "om_p",
          mentions: [
            { key, id: { user_id: "shared" }, name: "helper" },
            { key: "@_user_10", id: { user_id: "w", open_id: "ou_writer" }, name: "writer" },
          ],
        }),
      );
    }
    await vi.waitFor(() => expect(received).toHaveLength(3));
    for (const message of received) {
      if (message.externalId === "om_typed") {
        expect(message.text).toContain("@writer");
        expect(message.files).toMatchObject([{ key: "img_ok" }]);
      } else {
        expect(message.placeholderOnly).toBe(true);
        expect(message.files).toBeUndefined();
      }
    }
    expect(getCalls().filter(({ url }) => url.endsWith("/om_p"))).toHaveLength(1);
  });

  it("原卡补出的重复提及保留独立序号，矛盾提及不查父文件", async () => {
    const { received, emit } = await started({
      contextWanted: () => ({ parent: true, files: true }),
    });
    messages.set("om_p", [{ message_id: "om_p", ...image }]);
    const key = "@_user_1";
    const helper = {
      key,
      id: { open_id: "ou_helper", user_id: "h", union_id: "on_h" },
      name: "helper",
    };
    const writer = {
      key: "@_user_10",
      id: { open_id: "ou_writer", user_id: "shared", union_id: "on_w" },
      name: "writer",
    };
    for (const [message_id, attrs, entry, detail] of [
      [
        "om_duplicate",
        { id: key },
        helper,
        [
          { key: "@_user_2", id: "ou_helper", id_type: "open_id", name: "helper" },
          { key: "@_user_2", id: "alt", id_type: "user_id" },
        ],
      ],
      [
        "om_mixed",
        { id: "shared", user_id: key },
        helper,
        [{ key: "@_user_2", id: "shared", id_type: "union_id", name: "other" }],
      ],
      [
        "om_unknown",
        { id: key, user_id: "ou_writer", open_id: "ou_unknown" },
        { key, id: { union_id: "on_h" }, name: "helper" },
        [],
      ],
    ] as const) {
      messages.set(message_id, [
        {
          message_id,
          msg_type: "interactive",
          body: {
            content: JSON.stringify({
              schema: "2.0",
              body: { elements: [{ tag: "at", ...attrs }] },
            }),
          },
          mentions: [...detail],
        },
      ]);
      emit(
        event({
          chat_type: "p2p",
          message_id,
          message_type: "interactive",
          content: "{}",
          parent_id: "om_p",
          mentions: [entry, writer],
        }),
      );
    }
    await vi.waitFor(() => expect(received).toHaveLength(3));
    for (const message of received) {
      if (message.externalId === "om_duplicate") {
        expect(message.text).toContain("@helper");
        expect(message.files).toMatchObject([{ key: "img_ok" }]);
      } else {
        expect(message.placeholderOnly).toBe(true);
        expect(message.files).toBeUndefined();
      }
    }
    expect(getCalls().filter(({ url }) => url.endsWith("/om_p"))).toHaveLength(1);
  });

  it("补读原卡时只重复已有编号对，稳定编号仍能点名并带入父文件", async () => {
    const { received, emit } = await started({
      contextWanted: () => ({ parent: true, files: true }),
    });
    messages.set("om_p", [{ message_id: "om_p", ...image }]);
    const key = "@_user_3";
    for (const [message_id, id] of [
      ["om_copy", "h"],
      ["om_conflict", "new"],
    ] as const) {
      messages.set(message_id, [
        {
          message_id,
          msg_type: "interactive",
          body: {
            content: JSON.stringify({
              schema: "2.0",
              body: { elements: [{ tag: "at", union_id: "stable" }] },
            }),
          },
          mentions: [{ key, id, id_type: "user_id" }],
        },
      ]);
      emit(
        event({
          chat_type: "p2p",
          message_id,
          message_type: "interactive",
          content: "{}",
          parent_id: "om_p",
          mentions: [
            ...["h", "alt"].map((user_id, i) => ({
              key: `@_user_${i + 1}`,
              id: { open_id: "ou_helper", user_id, union_id: "stable" },
              name: "helper",
            })),
            { key, id: { union_id: "stable" } },
          ],
        }),
      );
    }
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received.find((m) => m.externalId === "om_copy")).toMatchObject({
      text: expect.stringContaining("@helper"),
      files: [{ key: "img_ok" }],
    });
    const conflict = received.find((m) => m.externalId === "om_conflict");
    expect(conflict?.placeholderOnly).toBe(true);
    expect(conflict?.files).toBeUndefined();
    expect(getCalls().filter(({ url }) => url.endsWith("/om_p"))).toHaveLength(1);
  });

  it("补读原卡仍沿用入站时的提及表，只有机器人时不借用父附件", async () => {
    const { received, emit } = await started({
      contextWanted: () => ({ parent: true, files: true }),
    });
    messages.set("om_p", [{ message_id: "om_p", ...image }]);
    const key = "@_user_1";
    for (const [message_id, open_id] of [
      ["om_bot", BOT],
      ["om_user", "ou_a"],
    ] as const) {
      messages.set(message_id, [
        {
          message_id,
          msg_type: "interactive",
          body: { content: JSON.stringify({ elements: [[{ tag: "text", text: key }]] }) },
          mentions: [{ key }],
        },
      ]);
      emit(
        event({
          chat_type: "p2p",
          message_id,
          message_type: "interactive",
          content: "{}",
          parent_id: "om_p",
          mentions: [{ key, id: { open_id }, name: open_id === BOT ? "助手" : "小张" }],
        }),
      );
    }
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[0]).toMatchObject({ externalId: "om_bot", placeholderOnly: true });
    expect(received[0]?.files).toBeUndefined();
    expect(received[1]).toMatchObject({
      text: expect.stringContaining("@小张"),
      files: [{ key: "img_ok" }],
    });
  });

  it.each(["直接收到", "补读无提及表", "仅事件有提及表", "仅原卡有提及表"])(
    "%s时按原卡标签中的机器人 ID 排除空回答，同名的其他人仍能带入父附件",
    async (source) => {
      const { received, emit } = await started({
        contextWanted: () => ({ parent: true, files: true }),
      });
      messages.set("om_p", [{ message_id: "om_p", ...image }]);
      for (const id of [BOT, "ou_a"]) {
        const message_id = `om_${id}`;
        const key = "@_user_1";
        const content = JSON.stringify({
          body: { elements: [{ tag: "lark_md", content: `<at id="${id}">helper</at>` }] },
        });
        const direct = source === "直接收到";
        if (!direct)
          messages.set(message_id, [
            {
              message_id,
              msg_type: "interactive",
              body: { content },
              ...(source === "仅原卡有提及表" && { mentions: [{ key, id, name: "helper" }] }),
            },
          ]);
        emit(
          event({
            chat_type: "p2p",
            message_id,
            message_type: "interactive",
            content: direct ? content : "{}",
            parent_id: "om_p",
            ...(source === "仅事件有提及表" && {
              mentions: [{ key, id: { open_id: id }, name: "helper" }],
            }),
          }),
        );
      }
      await vi.waitFor(() => expect(received).toHaveLength(2));
      expect(received[0]).toMatchObject({ placeholderOnly: true });
      expect(received[0]?.files).toBeUndefined();
      expect(received[1]).toMatchObject({
        text: expect.stringContaining("@helper"),
        files: [{ key: "img_ok" }],
      });
      expect(getCalls().filter(({ url }) => url.endsWith("/om_p"))).toHaveLength(1);
    },
  );

  it.each(["p2p", "group"])("%s 缺姓名的提及紧接英文时不拼出点名指令", async (chat_type) => {
    const { received, emit } = await started();
    const robot = { key: "@_user_1", id: { open_id: BOT }, name: "助手" };
    const person = { key: "@_user_2", id: { open_id: "ou_a" } };
    for (const [i, mention] of [person, { ...person, name: "" }].entries()) {
      const row = [
        ...(chat_type === "group" ? [{ tag: "at", user_id: robot.key }] : []),
        { tag: "at", user_id: person.key },
        { tag: "text", text: "code review" },
        { tag: "img", image_key: "img_ok" },
      ];
      emit(
        event({
          chat_type,
          message_id: `om_post_${i}`,
          message_type: "post",
          content: JSON.stringify({ content: [row] }),
          mentions: chat_type === "group" ? [robot, mention] : [mention],
        }),
      );
    }
    await vi.waitFor(() => expect(received).toHaveLength(2));
    for (const inbound of received) {
      expect(inbound.text).toContain("code review");
      expect(inbound.text).not.toMatch(/[@＠]code/);
      expect(inbound.files).toMatchObject([{ key: "img_ok" }]);
      expect(inbound.mentionedIds).toEqual(["ou_a"]);
      if (chat_type === "group") expect(inbound.mentionsBot).toBe(true);
    }
  });

  it("异聊天转发的附言不能拆出来单独作答", async () => {
    const { received, emit } = await started();
    messages.set("om_fw", [
      { ...forward, chat_id: "oc_other" },
      { ...child, ...image },
    ]);
    vi.useFakeTimers();
    try {
      emit(
        event({
          chat_type: "p2p",
          message_id: "om_fw",
          message_type: "merge_forward",
          content: "{}",
        }),
      );
      emit(event({ chat_type: "p2p", message_id: "om_note", ...text("A") }));
      await vi.advanceTimersByTimeAsync(1_501);
      expect(received).toMatchObject([
        {
          mergedForwardId: "om_fw",
          externalId: "om_note",
          unsupportedKind: "forward",
          context: { foreignChat: true },
        },
      ]);
      expect(received[0]?.files).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("私聊入站按完整提及序号判断内容，机器人本身不算回答", async () => {
    const { received, emit } = await started();
    const send = (message_id: string, name?: string) =>
      emit(
        event({
          chat_type: "p2p",
          message_id,
          ...text("@_user_1 @_user_10"),
          mentions: [
            { key: "@_user_1", id: { open_id: BOT }, name: "助手" },
            { key: "@_user_10", id: { open_id: "ou_a" }, name },
          ],
        }),
      );
    send("om_empty");
    send("om_named", "小张");
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received).toMatchObject([
      { externalId: "om_empty", mentionsBot: true, placeholderOnly: true },
      { externalId: "om_named", mentionsBot: true, text: "@小张" },
    ]);
    expect(received[1]).not.toMatchObject({ placeholderOnly: true });
  });

  it("私聊中空卡不并入转发当附言，文字和带资源键的图片仍有效", async () => {
    const { received, emit } = await started();
    messages.set("om_fw", [forward, { ...child, ...image }]);
    vi.useFakeTimers();
    try {
      const send = (message_id: string, message_type: string, content: string) =>
        emit(event({ chat_type: "p2p", message_id, message_type, content }));
      send("om_fw", "merge_forward", "{}");
      send("om_blank", "interactive", emptyCard);
      send("om_t", "text", text("[卡片] [图片]").content);
      send("om_i", "image", image.body.content);
      await vi.advanceTimersByTimeAsync(1_501);
      expect(received).toMatchObject([
        { externalId: "om_fw", files: [{ key: "img_ok", messageId: "om_fw" }] },
        { externalId: "om_blank", placeholderOnly: true },
        { externalId: "om_t", text: "[卡片] [图片]" },
        { externalId: "om_i", files: [{ key: "img_ok" }] },
      ]);
      for (const i of [0, 2, 3]) expect(received[i]).not.toMatchObject({ placeholderOnly: true });
    } finally {
      vi.useRealTimers();
    }
  });

  const foreign = { ...forward, chat_id: "oc_other" };
  const blank = { ...child, msg_type: "interactive", body: { content: emptyCard } };
  const card = { ...foreign, msg_type: "interactive", body: { content: '{"title":"异聊天正文"}' } };
  it.each([
    ["空转发", "forward", [forward, blank]],
    ["异聊天转发", "forward", [foreign, { ...child, ...image }]],
    ["异聊天补卡", "card", [card]],
  ] as const)("%s不能用作私聊入站材料", async (_, unsupportedKind, items) => {
    const { received, emit } = await started();
    messages.set("om_fw", [...items]);
    vi.useFakeTimers();
    try {
      emit(
        event({
          chat_type: "p2p",
          message_id: "om_fw",
          message_type: items[0].msg_type,
          content: "{}",
        }),
      );
      await vi.advanceTimersByTimeAsync(1_501);
      expect(received).toMatchObject([{ unsupported: true, unsupportedKind }]);
      expect(received[0]?.files).toBeUndefined();
      expect(received[0]?.text).not.toContain("异聊天正文");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { parent_id: "om_other" },
    { root_id: "om_other" },
    { parent_id: "om_here", root_id: "om_other" },
  ])("补读 %j 时不带入另一私聊的附件或正文，已读到的父消息也不保留", async (ref) => {
    const { received, emit } = await started({
      contextWanted: () => ({ parent: true, root: true, files: true }),
    });
    messages.set("om_here", [{ message_id: "om_here", chat_id: "oc_1", ...image }]);
    messages.set("om_other", [{ message_id: "om_other", chat_id: "oc_other", ...image }]);
    emit(event({ chat_type: "p2p", message_id: "om_reply", ...ref }));
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]?.context).toEqual({ items: [], unavailable: "denied", foreignChat: true });
    expect(received[0]?.files).toBeUndefined();
  });

  it("私聊引用转发，第二次读取外层属于另一聊天也拒绝", async () => {
    const { received, emit } = await started({ contextWanted: () => ({ parent: true }) });
    request.mockResolvedValueOnce({ code: 0, data: { items: [forward] } });
    messages.set("om_fw", [foreign, { ...child, msg_type: "text", body: text("另一聊天的记录") }]);
    emit(event({ chat_type: "p2p", message_id: "om_in", parent_id: "om_fw" }));
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(getCalls()).toHaveLength(2);
    expect(received[0]?.context).toEqual({ items: [], unavailable: "denied", foreignChat: true });
  });

  it("私聊只核对转发最外层，跨群子记录可读，话题中过滤异聊天保留未标来源的旧消息", async () => {
    const { received, emit } = await started({
      contextWanted: () => ({ parent: true, thread: 2 }),
    });
    messages.set("om_fw", [
      { ...forward, chat_id: "oc_1" },
      { ...child, msg_type: "merge_forward" },
    ]);
    messages.set("om_child", [
      { ...child, msg_type: "merge_forward" },
      {
        message_id: "om_inner",
        upper_message_id: "om_child",
        chat_id: "oc_group",
        msg_type: "text",
        body: text("群里转发的原文"),
      },
    ]);
    threads.set("omt_1", [
      { message_id: "om_other", chat_id: "oc_other", msg_type: "text", body: text("另一聊天正文") },
      { message_id: "om_local", chat_id: "oc_1", msg_type: "text", body: text("同一聊天") },
      { message_id: "om_old", msg_type: "text", body: text("旧消息") },
    ]);
    emit(event({ chat_type: "p2p", message_id: "om_in", parent_id: "om_fw", thread_id: "omt_1" }));
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]?.context?.items).toMatchObject([
      { relation: "parent", long: true, text: expect.stringContaining("群里转发的原文") },
      { relation: "thread", text: "同一聊天" },
      { relation: "thread", text: "旧消息" },
    ]);
    expect(received[0]?.context?.unavailable).toBeUndefined();
    expect(received[0]?.context?.omitted).toBeUndefined();
  });
});

describe("飞书回复和话题的上下文", () => {
  it.each(["parent", "root"] as const)("私聊仅有 %s 时保留补全接口的空结果", async (key) => {
    const { received, emit } = await started({ contextWanted: () => ({ [key]: true }) });
    emit(event({ chat_type: "p2p", message_id: "om_reply", [`${key}_id`]: "om_missing" }));
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(getCalls()).toHaveLength(1);
    expect(received[0]!.context).toEqual({ items: [] });
  });

  it("私聊补全只有已删除标志时不把原消息当普通上下文", async () => {
    messages.set("om_gone", [{ message_id: "om_gone", deleted: true }]);
    const { received, emit } = await started({ contextWanted: () => ({ parent: true }) });
    emit(event({ chat_type: "p2p", message_id: "om_reply", parent_id: "om_gone" }));
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]?.context).toEqual({ items: [], unavailable: "deleted" });
  });

  it.each([
    ["没有子消息", { code: 0, data: { items: [] } }],
    ["拒绝读取", { code: 230002 }],
    [
      "转发已撤回但仍返回子消息",
      {
        code: 0,
        data: {
          items: [
            { message_id: "om_fw", deleted: true },
            {
              message_id: "om_child",
              upper_message_id: "om_fw",
              msg_type: "text",
              body: text("原话"),
            },
          ],
        },
      },
    ],
  ] as const)("私聊引用转发只读到外壳，展开时%s，根消息仍单独标记", async (_, result) => {
    const { received, emit } = await started({
      contextWanted: () => ({ parent: true, root: true }),
    });
    const shell = { message_id: "om_fw", msg_type: "merge_forward" };
    request
      .mockResolvedValueOnce({ code: 0, data: { items: [shell] } })
      .mockResolvedValueOnce(result);
    messages.set("om_root", [{ message_id: "om_root", msg_type: "text", body: text("问题") }]);
    emit(
      event({ chat_type: "p2p", message_id: "om_reply", parent_id: "om_fw", root_id: "om_root" }),
    );
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(getCalls().map(({ url }) => url.split("/").pop())).toEqual([
      "om_fw",
      "om_fw",
      "om_root",
    ]);
    const items = received[0]!.context!.items;
    expect(items[0]).toMatchObject({ relation: "parent", externalId: "om_fw", unavailable: true });
    expect(items[1]).toMatchObject({ relation: "root", text: "问题" });
    expect(items[1]!.unavailable).toBeUndefined();
  });

  it("私聊根引用按实际材料判断，空白、缺正文、损坏和只有显示占位的内容都不可用", async () => {
    const { received, emit } = await started({ contextWanted: () => ({ root: true }) });
    const missing: FeishuItem[] = [
      { msg_type: "text", body: text("  ") },
      { msg_type: "text" },
      { msg_type: "text", body: { content: "{" } },
      { msg_type: "image", body: { content: "{}" } },
      { msg_type: "file", body: { content: '{"file_name":"a.txt"}' } },
      { msg_type: "post", body: { content: '{"content":[[{"tag":"img"}]]}' } },
      { msg_type: "interactive", body: { content: "{}" } },
      { msg_type: "location", body: { content: "{}" } },
      { msg_type: "location", body: { content: '{"name":"","extra":123}' } },
      { msg_type: "calendar", body: { content: '{"summary":""}' } },
    ];
    const valid: FeishuItem[] = [
      { msg_type: "text", body: text("[转发的聊天记录，读不出来]") },
      { msg_type: "location", body: { content: '{"name":"展览中心"}' } },
      { msg_type: "calendar", body: { content: '{"summary":"评审会"}' } },
      { msg_type: "image", body: { content: '{"image_key":"img_ok"}' } },
      { msg_type: "file", body: { content: '{"file_key":"file_ok"}' } },
      { msg_type: "post", body: { content: '{"content":[[{"tag":"img","image_key":"img_ok"}]]}' } },
    ];
    for (const [i, source] of [...missing, ...valid].entries()) {
      const id = `om_${i}`;
      messages.set(id, [{ message_id: id, ...source }]);
      emit(event({ chat_type: "p2p", message_id: `om_reply_${i}`, root_id: id }));
    }
    await vi.waitFor(() => expect(received).toHaveLength(missing.length + valid.length));
    for (const [i, inbound] of received.entries()) {
      const item = inbound.context!.items[0]!;
      expect(item).toMatchObject({ externalId: `om_${i}`, relation: "root" });
      expect(item.unavailable ?? false).toBe(i < missing.length);
      if (i >= missing.length) expect(item.text.trim()).not.toBe("");
    }
  });

  it.each([
    ["空图片卡", "interactive", { schema: "2.0", body: { elements: [{ tag: "img" }] } }],
    ["空代码块", "post", { content: [[{ tag: "code_block", language: "TypeScript", text: "" }]] }],
    ["空提及", "post", { content: [[{ tag: "at" }]] }],
    ["空表格", "interactive", { elements: [{ tag: "table", columns: [{}, {}] }] }],
    [
      "跨样式的空提及",
      "post",
      {
        content: [
          [
            { tag: "text", text: "@_user_1 @_user_1" },
            { tag: "md", text: "0" },
          ],
        ],
      },
      ["@_user_1", "@_user_10"],
    ],
    [
      "跨字体的空提及",
      "interactive",
      { elements: [{ tag: "markdown", content: '@_user_1 @_user_1<font color="green">0</font>' }] },
      ["@_user_10", "@_user_1"],
    ],
    [
      "仅提及当前机器人的原卡",
      "interactive",
      { elements: [{ tag: "lark_md", content: `<at id=${BOT}>助手</at>` }] },
    ],
  ] as const)("私聊直接引用和逐层转发都不能只靠%s，群聊仍显示原排版", async (...row) => {
    const [, msg_type, body, keys] = row;
    const { received, emit } = await started({ contextWanted: () => ({ parent: true }) });
    const leaf = {
      message_id: "om_leaf",
      msg_type,
      body: { content: JSON.stringify(body) },
      ...(keys && { mentions: keys.map((key) => ({ key })) }),
    };
    const forward = { message_id: "om_fw", msg_type: "merge_forward" };
    messages.set("om_leaf", [leaf]);
    messages.set("om_fw", [forward, { ...leaf, upper_message_id: "om_fw" }]);
    messages.set("om_outer", [
      { message_id: "om_outer", msg_type: "merge_forward" },
      { ...forward, upper_message_id: "om_outer" },
    ]);
    const parents = ["om_leaf", "om_fw", "om_outer"];
    for (const parent_id of parents) {
      emit(event({ chat_type: "p2p", message_id: `reply_${parent_id}`, parent_id }));
    }
    emit(event({ message_id: "om_group", parent_id: "om_outer" }));
    await vi.waitFor(() => expect(received).toHaveLength(4));
    const quote = (id: string) =>
      received.find((inbound) => inbound.externalId === id)!.context!.items[0]!;
    for (const id of parents) {
      expect(quote(`reply_${id}`).unavailable).toBe(true);
    }
    expect(quote("om_group").unavailable).toBeUndefined();
    expect(quote("om_group").long).toBe(true);
    messages.get("om_fw")!.push({
      message_id: "om_real",
      upper_message_id: "om_fw",
      msg_type: "text",
      body: text("[图片]"),
    });
    emit(event({ chat_type: "p2p", message_id: "om_valid", parent_id: "om_outer" }));
    await vi.waitFor(() => expect(received).toHaveLength(5));
    const mixed = quote("om_valid");
    expect(mixed.unavailable).toBeUndefined();
    expect(mixed.text).toContain("[图片]");
    expect(mixed.long).toBe(true);
  });

  it("私聊展开转发只剩撤回、空白和不可读嵌套时失效，读到嵌套文件时有效，群聊不变", async () => {
    const { received, emit } = await started(
      { contextWanted: () => ({ parent: true }) },
      { locale: "en" },
    );
    messages.set("om_fw", [
      { message_id: "om_fw", msg_type: "merge_forward" },
      { message_id: "om_deleted", upper_message_id: "om_fw", deleted: true },
      { message_id: "om_blank", upper_message_id: "om_fw", msg_type: "text", body: text("") },
      { message_id: "om_nested", upper_message_id: "om_fw", msg_type: "merge_forward" },
    ]);
    emit(event({ chat_type: "p2p", message_id: "om_private", parent_id: "om_fw" }));
    emit(event({ message_id: "om_group", parent_id: "om_fw" }));
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[0]!.context!.items[0]!.unavailable).toBe(true);
    expect(received[1]!.context!.items[0]!.unavailable).toBeUndefined();
    messages.set("om_nested", [
      {
        message_id: "om_inner",
        upper_message_id: "om_nested",
        msg_type: "file",
        body: { content: '{"file_key":"file_ok"}' },
      },
    ]);
    emit(event({ chat_type: "p2p", message_id: "om_valid", parent_id: "om_fw" }));
    await vi.waitFor(() => expect(received).toHaveLength(3));
    expect(received[2]!.context!.items[0]!.unavailable).toBeUndefined();
    expect(received[2]!.context!.items[0]!.long).toBe(true);
  });

  it("中枢不要上下文时不调接口，直接交出", async () => {
    const contextWanted = vi.fn(() => undefined);
    const { received, emit } = await started({ contextWanted });
    emit(event({ message_id: "om_r", parent_id: "om_p", root_id: "om_p" }));
    expect(received).toHaveLength(1);
    expect(contextWanted).toHaveBeenCalledWith(
      expect.objectContaining({ replyToExternalId: "om_p" }),
    );
    expect(getCalls()).toHaveLength(0);
  });

  it("回复别人的消息：读出被回复那条和最开始那条；被回复那条的图片要时一起收下", async () => {
    messages.set("om_p", [
      {
        message_id: "om_p",
        msg_type: "post",
        create_time: at(2),
        sender: user("ou_b", "李四"),
        body: {
          content: JSON.stringify({
            title: "",
            content: [
              [
                { tag: "text", text: "截图如下" },
                { tag: "img", image_key: "img_p" },
              ],
            ],
          }),
        },
      },
    ]);
    messages.set("om_root", [
      {
        message_id: "om_root",
        msg_type: "text",
        create_time: at(1),
        sender: { id: "cli_app", id_type: "app_id", sender_type: "app" },
        body: text("构建失败"),
      },
    ]);
    const { received, emit } = await started({
      contextWanted: () => ({ parent: true, root: true, files: true }),
    });
    emit(
      event({
        message_id: "om_r",
        parent_id: "om_p",
        root_id: "om_root",
        content: JSON.stringify({ text: "@_user_1 看下" }),
        mentions: [{ key: "@_user_1", id: { open_id: BOT }, name: "bot" }],
      }),
    );
    await vi.waitFor(() => expect(received).toHaveLength(1));
    const message = received[0]!;
    expect(message.text).toBe("看下");
    expect(message.mentionsBot).toBe(true);
    expect(message.context?.items).toEqual([
      expect.objectContaining({
        externalId: "om_p",
        relation: "parent",
        sender: "李四",
        senderId: "ou_b",
        text: "截图如下[图片]",
      }),
      expect.objectContaining({
        externalId: "om_root",
        relation: "root",
        sender: "机器人",
        fromSelf: true,
        text: "构建失败",
      }),
    ]);
    expect(message.files).toEqual([{ kind: "image", key: "img_p", messageId: "om_p" }]);
  });

  it("话题：带上最近几条（不含这条之后发的、被回复的、最开始那条），更早的计数", async () => {
    messages.set("om_root", [
      {
        message_id: "om_root",
        msg_type: "text",
        create_time: at(0),
        sender: user("ou_a", "张三"),
        body: text("要不要周五发版？"),
      },
    ]);
    const reply = (id: string, minutes: number, value: string): FeishuItem => ({
      message_id: id,
      thread_id: "omt_1",
      root_id: "om_root",
      msg_type: "text",
      create_time: at(minutes),
      sender: user("ou_c", "王五"),
      body: text(value),
    });
    threads.set("omt_1", [
      reply("om_after", 9, "这条之后的"),
      reply("om_r", 8, "@_user_1 怎么看"),
      reply("om_t4", 4, "四"),
      reply("om_t3", 3, "三"),
      { ...reply("om_del", 2, ""), deleted: true },
      reply("om_t2", 2, "二"),
      reply("om_t1", 1, "一"),
      reply("om_root", 0, "要不要周五发版？"),
    ]);
    const { received, emit } = await started({
      contextWanted: () => ({ parent: true, thread: 2 }),
    });
    emit(
      event({ message_id: "om_r", parent_id: "om_root", root_id: "om_root", thread_id: "omt_1" }),
    );
    await vi.waitFor(() => expect(received).toHaveLength(1));
    const context = received[0]!.context!;
    expect(context.items.map((item) => `${item.relation}:${item.externalId}`)).toEqual([
      "parent:om_root",
      "thread:om_t4",
      "thread:om_t3",
    ]);
    expect(context.omitted).toBe(2);
    const list = request.mock.calls
      .map(([options]) => options)
      .find((options) => options.params?.container_id_type === "thread");
    expect(list).toMatchObject({
      url: "/open-apis/im/v1/messages",
      params: { container_id: "omt_1", sort_type: "ByCreateTimeDesc", with_sender_name: true },
    });
  });

  it("引用回复机器人发的文字、富文本：上下文里去掉登录票；话题里人发的带参数链接照原样", async () => {
    messages.set("om_p", [
      {
        message_id: "om_p",
        msg_type: "text",
        create_time: at(1),
        sender: { id: "cli_app", id_type: "app_id", sender_type: "app" },
        body: text("改好了，网页查看：http://10.0.0.8:5188/?login=hoi_secret#build"),
      },
    ]);
    messages.set("om_root", [
      {
        message_id: "om_root",
        msg_type: "post",
        create_time: at(0),
        sender: { id: "cli_app", id_type: "app_id", sender_type: "app" },
        body: {
          content: JSON.stringify({
            title: "",
            content: [
              [{ tag: "a", text: "网页查看", href: "http://10.0.0.8:5188/?login=hoi_root#build" }],
            ],
          }),
        },
      },
    ]);
    threads.set("omt_1", [
      {
        message_id: "om_t1",
        thread_id: "omt_1",
        msg_type: "text",
        create_time: at(2),
        sender: user("ou_c", "王五"),
        body: text("用这个 https://h.test/?token=t_keep 试试"),
      },
    ]);
    const { received, emit } = await started({
      contextWanted: () => ({ parent: true, root: true, thread: 5 }),
    });
    emit(
      event({
        message_id: "om_r",
        parent_id: "om_p",
        root_id: "om_root",
        thread_id: "omt_1",
        content: JSON.stringify({ text: "这个链接打不开" }),
      }),
    );
    await vi.waitFor(() => expect(received).toHaveLength(1));
    const items = received[0]!.context!.items;
    expect(items.map((item) => [item.relation, item.fromSelf ?? false, item.text])).toEqual([
      ["parent", true, "改好了，网页查看：http://10.0.0.8:5188/#build"],
      ["root", true, "[网页查看](http://10.0.0.8:5188/#build)"],
      ["thread", false, "用这个 https://h.test/?token=t_keep 试试"],
    ]);
    expect(JSON.stringify(items)).not.toMatch(/hoi_|login=/);
  });

  it("没权限读群消息、被回复的已撤回：消息照常交出，写明为什么没读到", async () => {
    failures.set("om_p", { response: { data: { code: 230027, msg: "no permission" } } });
    const { received, emit } = await started({ contextWanted: () => ({ parent: true }) });
    emit(event({ message_id: "om_r", parent_id: "om_p" }));
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]!.context).toEqual({ items: [], unavailable: "denied" });

    failures.set("om_p", { response: { data: { code: 230110, msg: "deleted" } } });
    emit(event({ message_id: "om_r2", parent_id: "om_p" }));
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[1]!.context).toEqual({ items: [], unavailable: "deleted" });
  });

  it("被回复的是一段转发的聊天记录：整段展开当材料", async () => {
    messages.set("om_fw", [
      {
        message_id: "om_fw",
        msg_type: "merge_forward",
        create_time: at(0),
        sender: user("ou_a", "张三"),
      },
      {
        message_id: "om_s1",
        upper_message_id: "om_fw",
        msg_type: "text",
        create_time: at(1),
        sender: user("ou_c", "王五"),
        body: text("原话"),
      },
    ]);
    const { received, emit } = await started({ contextWanted: () => ({ parent: true }) });
    emit(
      event({
        message_id: "om_r",
        parent_id: "om_fw",
        content: JSON.stringify({ text: "总结一下" }),
      }),
    );
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]!.context?.items[0]).toMatchObject({ relation: "parent", long: true });
    expect(received[0]!.context?.items[0]!.text).toContain("> **王五** 09:01：原话");
  });
});

describe("飞书下载、补历史", () => {
  it("图片、文件按记下的消息 id 下载（被回复的那条），没记的按收到的这条", async () => {
    const { transport } = await started();
    await transport.download!("om_r", { kind: "image", key: "img_p", messageId: "om_p" });
    expect(resourceGet).toHaveBeenCalledWith({
      params: { type: "image" },
      path: { message_id: "om_p", file_key: "img_p" },
    });
    await transport.download!("om_x", { kind: "file", key: "file_1" });
    expect(resourceGet).toHaveBeenLastCalledWith({
      params: { type: "file" },
      path: { message_id: "om_x", file_key: "file_1" },
    });
  });

  it("补历史：带发送人名字和原始卡片参数，转发的聊天记录照样展开", async () => {
    threads.set("oc_1", [
      {
        message_id: "om_fw",
        msg_type: "merge_forward",
        create_time: at(3),
        sender: user("ou_a", "张三"),
        body: { content: "Merged and Forwarded Message" },
      },
      {
        message_id: "om_1",
        msg_type: "text",
        create_time: at(1),
        sender: user("ou_a", "张三"),
        body: text("早"),
      },
    ]);
    messages.set("om_fw", [
      { message_id: "om_fw", msg_type: "merge_forward" },
      {
        message_id: "om_s1",
        upper_message_id: "om_fw",
        msg_type: "text",
        create_time: at(2),
        sender: user("ou_c", "王五"),
        body: text("原话"),
      },
    ]);
    const { transport } = await started();
    const history = await transport.groupHistory!("oc_1", 0, 10);
    expect(history.map((message) => message.externalId)).toEqual(["om_1", "om_fw"]);
    expect(history[1]!.text).toContain("> **王五** 09:02：原话");
    const list = request.mock.calls
      .map(([options]) => options)
      .find((options) => options.params?.container_id_type === "chat");
    expect(list?.params).toMatchObject({
      with_sender_name: true,
      card_msg_content_type: "user_card_content",
    });
  });
});

describe("飞书卡片里的图片", () => {
  const rich: ImRich = {
    title: "helper 的回复",
    tone: "reply",
    body: "截图在这",
    summary: "helper：截图在这",
    images: [{ key: "img_v3_1", name: "shot.png", size: "1 KB", attachmentId: "att-1" }],
  };
  const sentTypes = () =>
    messageCreate.mock.calls.map(([options]) => {
      const content = JSON.parse(options.data.content) as Record<string, any>;
      const tags = JSON.stringify(content).match(/"tag":"img"/g)?.length ?? 0;
      return `${options.data.msg_type}${tags ? "+img" : ""}`;
    });

  it("上传图片拿 image_key；没拿到时带上飞书的原因报错", async () => {
    const { transport } = await started();
    const file = { name: "a.png", mime: "image/png", data: Buffer.from("png") };
    await expect(transport.uploadImage!(file)).resolves.toBe("img_v3_up");
    expect(imageCreate).toHaveBeenCalledWith({
      data: { image_type: "message", image: file.data },
    });
    imageCreate.mockResolvedValueOnce({ code: 99991672, msg: "Access denied" });
    await expect(transport.uploadImage!(file)).rejects.toThrow("Access denied");
  });

  it("带图的卡片被拒：去掉图片重发一次并告诉中枢另外发图；还不行才改发文字", async () => {
    const { transport } = await started();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dropped = vi.fn();
    await expect(
      transport.sendRich!("oc_1", rich, "文字版", undefined, { onImagesDropped: dropped }),
    ).resolves.toBe("om_sent");
    expect(sentTypes()).toEqual(["interactive+img"]);
    expect(dropped).not.toHaveBeenCalled();

    messageCreate.mockClear();
    messageCreate.mockResolvedValueOnce({ code: 230099, msg: "image key invalid" });
    await transport.sendRich!("oc_1", rich, "文字版", undefined, { onImagesDropped: dropped });
    expect(sentTypes()).toEqual(["interactive+img", "interactive"]);
    expect(dropped).toHaveBeenCalledTimes(1);

    messageCreate.mockClear();
    dropped.mockClear();
    messageCreate.mockResolvedValueOnce({ code: 230099, msg: "bad card" });
    messageCreate.mockResolvedValueOnce({ code: 230099, msg: "bad card" });
    await transport.sendRich!("oc_1", rich, "文字版", undefined, { onImagesDropped: dropped });
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
    expect(sentTypes()).toEqual(["interactive+img", "interactive", "text"]);
    expect(dropped).toHaveBeenCalledTimes(1);
  });
});

describe("飞书群里别的机器人", () => {
  /** 别的机器人发的消息事件：open_id 是它的（ou_ 开头），sender_type 是 app */
  const fromBot = (message: Record<string, unknown> & { message_id: string }, id = "ou_daily") => ({
    ...(event(message) as Record<string, unknown>),
    sender: { sender_id: { open_id: id }, sender_type: "app" },
  });
  const botItem = (id: string, name?: string) => ({
    id: `cli_${id}`,
    id_type: "app_id",
    sender_type: "app",
    open_bot_id: `ou_${id}`,
    ...(name ? { sender_name: name } : {}),
  });

  it("第一次说话时拉一次这条消息拿名字，之后不再拉；拉不到名字的也只拉一次；某个房间里认得的也拉", async () => {
    messages.set("om_b1", [
      { message_id: "om_b1", msg_type: "text", sender: botItem("daily", "日报助手") },
    ]);
    messages.set("om_n1", [{ message_id: "om_n1", msg_type: "text", sender: botItem("nameless") }]);
    const nameOf = vi.fn((id: string) => (id === "ou_known" ? "老朋友" : undefined));
    const { received, emit } = await started({ nameOf });
    emit(fromBot({ message_id: "om_b1" }));
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toMatchObject({
      senderId: "ou_daily",
      fromBot: true,
      senderName: "日报助手",
    });
    expect(received[0]!.fromSelf).toBeUndefined();
    emit(fromBot({ message_id: "om_b2" }));
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[1]!.senderName).toBe("日报助手");
    // 没给名字的：只拉一次，之后不再拉
    emit(fromBot({ message_id: "om_n1" }, "ou_nameless"));
    await vi.waitFor(() => expect(received).toHaveLength(3));
    expect(received[2]!.senderName).toBeUndefined();
    emit(fromBot({ message_id: "om_n2" }, "ou_nameless"));
    await vi.waitFor(() => expect(received).toHaveLength(4));
    // 某个房间里已经记过它（访客名字）：照样拉，访客按房间记，它进别的房间时要用名字起名
    messages.set("om_k1", [
      { message_id: "om_k1", msg_type: "text", sender: botItem("known", "ZWork") },
    ]);
    emit(fromBot({ message_id: "om_k1" }, "ou_known"));
    await vi.waitFor(() => expect(received).toHaveLength(5));
    expect(received[4]!.senderName).toBe("ZWork");
    expect(getCalls().map((options) => options.url)).toEqual([
      "/open-apis/im/v1/messages/om_b1",
      "/open-apis/im/v1/messages/om_n1",
      "/open-apis/im/v1/messages/om_k1",
    ]);
    // 人发的照旧不拉
    emit(event({ message_id: "om_u1" }));
    expect(received).toHaveLength(6);
    expect(received[5]!.fromBot).toBeUndefined();
    expect(getCalls()).toHaveLength(3);
  });

  it("这个机器人自己发的：标 fromSelf，不拉名字", async () => {
    const { received, emit } = await started();
    emit(fromBot({ message_id: "om_self" }, BOT));
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ fromBot: true, fromSelf: true });
    expect(getCalls()).toHaveLength(0);
  });

  it("别的机器人发的新版卡片：按原始 JSON 读出字，名字在同一次拉取里拿到", async () => {
    messages.set("om_card", [
      {
        message_id: "om_card",
        msg_type: "interactive",
        sender: botItem("daily", "日报助手"),
        body: {
          content: JSON.stringify({
            schema: "2.0",
            header: { title: { tag: "plain_text", content: "今日日报" } },
            body: { elements: [{ tag: "markdown", content: "**3** 个需求上线" }] },
          }),
        },
      },
    ]);
    const { received, emit } = await started();
    emit(
      fromBot({
        message_id: "om_card",
        message_type: "interactive",
        content: JSON.stringify({
          title: null,
          elements: [[{ tag: "text", text: "请升级至最新版本客户端，以查看内容" }]],
        }),
      }),
    );
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]!.text).toContain("今日日报");
    expect(received[0]!.text).toContain("**3** 个需求上线");
    expect(received[0]!.senderName).toBe("日报助手");
    expect(getCalls()).toHaveLength(1);
  });

  it("补历史：别的机器人按 open_bot_id 认人、带名字（之后它实时说话不用再拉），自己的标 fromSelf", async () => {
    threads.set("oc_1", [
      {
        message_id: "om_h2",
        msg_type: "text",
        create_time: at(2),
        sender: botItem("app", "Hive"),
        body: text("Hive 的回复"),
      },
      {
        message_id: "om_h1",
        msg_type: "text",
        create_time: at(1),
        sender: botItem("daily", "日报助手"),
        body: text("昨天的日报"),
      },
    ]);
    const { transport, received, emit } = await started();
    const history = await transport.groupHistory!("oc_1", 0, 10);
    expect(history).toMatchObject([
      { externalId: "om_h1", senderId: "ou_daily", fromBot: true, senderName: "日报助手" },
      { externalId: "om_h2", senderId: "ou_app", fromBot: true, fromSelf: true },
    ]);
    expect(history[0]!.fromSelf).toBeUndefined();
    emit(fromBot({ message_id: "om_live" }));
    expect(received).toHaveLength(1);
    expect(received[0]!.senderName).toBe("日报助手");
    expect(getCalls()).toHaveLength(0);
  });

  it("查授权状态：记着开通了、没列出或没授予的算没批；查不了返回 undefined；没开通的不查", async () => {
    const scopes = (
      list: Array<{ scope_name: string; grant_status: number; scope_type?: string }>,
    ) =>
      request.mockImplementation(async (options) =>
        options.url === "/open-apis/application/v6/scopes"
          ? { code: 0, data: { scopes: list } }
          : { bot: { open_id: BOT } },
      );
    const { transport } = await started({}, { groupBotMessages: "1" });
    scopes([
      {
        scope_name: "im:message.group_msg.include_bot:read",
        grant_status: 0,
        scope_type: "tenant",
      },
    ]);
    expect(await transport.pendingCapabilities!()).toEqual(["groupBotMessages"]);
    scopes([{ scope_name: "im:message.group_msg", grant_status: 1, scope_type: "tenant" }]);
    expect(await transport.pendingCapabilities!()).toEqual(["groupBotMessages"]);
    scopes([
      {
        scope_name: "im:message.group_msg.include_bot:read",
        grant_status: 1,
        scope_type: "tenant",
      },
    ]);
    expect(await transport.pendingCapabilities!()).toEqual([]);
    request.mockImplementation(async (options) => {
      if (options.url === "/open-apis/application/v6/scopes") throw new Error("network");
      return {};
    });
    expect(await transport.pendingCapabilities!()).toBeUndefined();

    request.mockClear();
    const { transport: old } = await started();
    expect(await old.pendingCapabilities!()).toEqual([]);
    expect(
      request.mock.calls.filter(([options]) => options.url === "/open-apis/application/v6/scopes"),
    ).toHaveLength(0);
  });

  it("能力：飞书要收机器人消息这一项，Lark 不要；扫码时更新 Lark 的应用不申请这项权限", async () => {
    expect(feishuDriver.capabilities).toContain("groupBotMessages");
    expect(feishuDriver.capabilitiesFor!({ domain: "feishu" })).toContain("groupBotMessages");
    expect(feishuDriver.capabilitiesFor!({})).toContain("groupBotMessages");
    // 机器人菜单（单聊输入框左边那个菜单里的按钮）同理：飞书有这个接口，Lark 没有
    expect(feishuDriver.capabilitiesFor!({ domain: "feishu" })).toContain("botMenu");
    expect(feishuDriver.capabilities).toContain("botMenu");
    const lark = feishuDriver.capabilitiesFor!({ domain: "lark" });
    expect(lark).not.toContain("groupBotMessages");
    expect(lark).not.toContain("botMenu");
    expect(lark).toContain("groupAllMessages");

    const login = async (brand: "feishu" | "lark", upgrade?: Record<string, string>) => {
      registerApp.mockResolvedValueOnce({
        client_id: "cli_app",
        client_secret: "secret",
        user_info: { open_id: "ou_owner", tenant_brand: brand },
      });
      const result = await feishuDriver.login({
        signal: new AbortController().signal,
        onQr: () => undefined,
        onScanned: () => undefined,
        requestCode: async () => "",
        kv: { get: () => undefined, set: () => undefined, delete: () => undefined },
        ...(upgrade ? { upgrade: { config: upgrade } } : {}),
      });
      const scopes = registerApp.mock.calls.at(-1)![0].addons.scopes.tenant as string[];
      return { config: result.config, scopes };
    };
    // 新扫码：还不知道是不是 Lark，按飞书申请；飞书的记上这项能力
    const fresh = await login("feishu");
    expect(fresh.scopes).toEqual(
      expect.arrayContaining([
        "im:message.group_msg",
        "im:message.group_msg.include_bot:read",
        "application:bot.menu:write",
      ]),
    );
    expect(fresh.config).toMatchObject({
      groupAllMessages: "1",
      groupBotMessages: "1",
      botMenu: "1",
    });
    // 扫完发现是 Lark：不记这两项（也就不提示更新授权、不查批没批）
    const larkFresh = await login("lark");
    expect(larkFresh.config.domain).toBe("lark");
    expect(larkFresh.config.groupBotMessages).toBeUndefined();
    expect(larkFresh.config.botMenu).toBeUndefined();
    // 更新 Lark 的应用：不申请 Lark 没有的这两项
    const larkUpgrade = await login("lark", { appId: "cli_app", domain: "lark" });
    expect(larkUpgrade.scopes).toContain("im:message.group_msg");
    expect(larkUpgrade.scopes).not.toContain("im:message.group_msg.include_bot:read");
    expect(larkUpgrade.scopes).not.toContain("application:bot.menu:write");
  });

  it("机器人菜单：把菜单按钮下发给扫码的人（千人千面菜单接口），点了的和带子按钮的各是什么形状；飞书报错就抛出；Lark 没有这个接口，什么都不发", async () => {
    const items = [
      {
        name: "切换房间",
        i18nName: { zh_cn: "切换房间", en_us: "Switch room" },
        command: "room",
      },
      {
        name: "更多",
        i18nName: { zh_cn: "更多", en_us: "More" },
        children: [
          {
            name: "推送档位",
            i18nName: { zh_cn: "推送档位", en_us: "Notifications" },
            command: "level",
          },
        ],
      },
    ];
    const { transport } = await started();
    await transport.setBotMenu!("ou_owner", items);
    const call = request.mock.calls.at(-1)![0] as RequestOptions & { data: unknown };
    expect(call).toMatchObject({
      method: "POST",
      url: "/open-apis/bot/v3/bot_menu",
      params: { user_id_type: "open_id" },
    });
    // 点了的发事件，event_key 就是命令名；带子按钮的不带动作
    expect(call.data).toEqual({
      user_id: "ou_owner",
      bot_menu: {
        bot_menu_items: [
          {
            name: "切换房间",
            i18n_name: { zh_cn: "切换房间", en_us: "Switch room" },
            behaviors: [{ type: "event_key", event_key: "room" }],
          },
          {
            name: "更多",
            i18n_name: { zh_cn: "更多", en_us: "More" },
            children: [
              {
                name: "推送档位",
                i18n_name: { zh_cn: "推送档位", en_us: "Notifications" },
                behaviors: [{ type: "event_key", event_key: "level" }],
              },
            ],
          },
        ],
      },
    });

    // 飞书不给（没权限等）：抛出，带上错误码，由中枢记日志
    request.mockResolvedValueOnce({ code: 99991672, msg: "scope not granted" });
    await expect(transport.setBotMenu!("ou_owner", items)).rejects.toThrow(
      "scope not granted（99991672）",
    );
    request.mockResolvedValueOnce({ code: 40000019 });
    await expect(transport.setBotMenu!("ou_owner", items)).rejects.toThrow("40000019");
    // 飞书的错误多数是 HTTP 400 带回来的：SDK 直接抛错，不会返回 { code }。原因里照样带上飞书的错误码和说明
    request.mockRejectedValueOnce({
      response: { data: { code: 99991672, msg: "scope not granted" } },
    });
    await expect(transport.setBotMenu!("ou_owner", items)).rejects.toThrow(
      "scope not granted（99991672）",
    );
    // 一级最多 3 项（飞书默认的「可切换」样式只显示这么多）：第 4 项起发出去也看不见，不发
    const button = items[0]!;
    await expect(
      transport.setBotMenu!(
        "ou_owner",
        Array.from({ length: 4 }, (_, index) => ({ ...button, name: `按钮${index}` })),
      ),
    ).rejects.toThrow("1～3");
    // 每个一级下面最多 5 个子按钮；子按钮下面不能再分一层（飞书的菜单最多两层）
    const more = items[1]!;
    const child = more.children![0]!;
    await expect(
      transport.setBotMenu!("ou_owner", [
        button,
        {
          ...more,
          children: Array.from({ length: 6 }, (_, index) => ({ ...child, name: `子按钮${index}` })),
        },
      ]),
    ).rejects.toThrow("「更多」最多放 5 个子按钮，收到 6 个");
    await expect(
      transport.setBotMenu!("ou_owner", [
        button,
        { ...more, children: [{ ...child, children: [child] }] },
      ]),
    ).rejects.toThrow("「推送档位」是子按钮，下面不能再分一层");
    // 正好到上限（3 个一级、「更多」里 5 个子按钮）发得出去
    request.mockClear();
    await expect(
      transport.setBotMenu!("ou_owner", [
        button,
        { ...button, name: "选对话对象" },
        {
          ...more,
          children: Array.from({ length: 5 }, (_, index) => ({ ...child, name: `子按钮${index}` })),
        },
      ]),
    ).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
    // 既没有命令也没有子按钮的项不发出去
    await expect(
      transport.setBotMenu!("ou_owner", [{ name: "空按钮", i18nName: { zh_cn: "空按钮" } }]),
    ).rejects.toThrow("空按钮");

    // Lark 国际版没有这个接口
    request.mockClear();
    const { transport: lark } = await started({}, { domain: "lark" });
    request.mockClear();
    await lark.setBotMenu!("ou_owner", items);
    await lark.deleteBotMenu!("ou_owner");
    expect(request).not.toHaveBeenCalled();
  });

  it("删连接时收回这个人的机器人菜单：本来就没有菜单（40000027）也算收掉了，别的错误照旧抛出", async () => {
    const { transport } = await started();
    request.mockResolvedValueOnce({ code: 0, msg: "success", data: {} });
    await transport.deleteBotMenu!("ou_owner");
    expect(request.mock.calls.at(-1)![0]).toMatchObject({
      method: "DELETE",
      url: "/open-apis/bot/v3/bot_menu",
      params: { user_id_type: "open_id" },
      data: { user_id: "ou_owner" },
    });
    request.mockResolvedValueOnce({ code: 40000027, msg: "cannot delete user's menu" });
    await expect(transport.deleteBotMenu!("ou_owner")).resolves.toBeUndefined();
    // 文档里这个错误码是 HTTP 400 带回来的（SDK 直接抛错）：同样算收掉了
    request.mockRejectedValueOnce({
      response: { data: { code: 40000027, msg: "cannot delete user's menu" } },
    });
    await expect(transport.deleteBotMenu!("ou_owner")).resolves.toBeUndefined();
    request.mockResolvedValueOnce({ code: 99991672, msg: "scope not granted" });
    await expect(transport.deleteBotMenu!("ou_owner")).rejects.toThrow("99991672");
    request.mockRejectedValueOnce({
      response: { data: { code: 99991672, msg: "scope not granted" } },
    });
    await expect(transport.deleteBotMenu!("ou_owner")).rejects.toThrow(
      "scope not granted（99991672）",
    );
  });

  it("交给飞书 SDK 的日志只留一句说明、地址、状态码和飞书的错误码：接口 4xx 时 SDK 交来的错误里带着请求头的 token，不进日志", async () => {
    sdkParams.length = 0;
    await started();
    // Client 和 WSClient 都换成了我们自己的 logger
    expect(sdkParams).toHaveLength(2);
    for (const params of sdkParams) {
      expect(params.loggerLevel).toBe("error");
      expect(typeof params.logger.error).toBe("function");
    }
    const logger = sdkParams[0]!.logger as {
      error(...messages: unknown[]): void;
      info(...messages: unknown[]): void;
    };
    const axiosError = {
      message: "Request failed with status code 400",
      code: "ERR_BAD_REQUEST",
      config: {
        url: "https://open.feishu.cn/open-apis/bot/v3/bot_menu?user_id_type=open_id",
        headers: { Authorization: "Bearer t-secret-token" },
      },
      request: { protocol: "https:", host: "open.feishu.cn", path: "/open-apis/bot/v3/bot_menu" },
      response: {
        status: 400,
        data: { code: 99991672, msg: "scope not granted", error: { log_id: "log-1" } },
      },
    };
    const printed: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    };
    try {
      // SDK 整理过的形状（一项摘要 + 飞书返回的那段，error 里的字段被摊平到最外层），
      // 和它没整理、把整个 axios 错误对象交过来的形状
      logger.error([
        {
          message: axiosError.message,
          config: axiosError.config,
          request: axiosError.request,
          response: axiosError.response,
        },
        { ...axiosError.response.data, ...axiosError.response.data.error },
      ]);
      logger.error(axiosError);
      logger.info(" 不该打出来的 info");
    } finally {
      console.error = original;
    }
    // 带上飞书的 log_id（找飞书排查要），不带请求头和请求体
    const line =
      "[im] 飞书 SDK：Request failed with status code 400 · scope not granted · /open-apis/bot/v3/bot_menu?user_id_type=open_id · HTTP 400 · 99991672 · log-1";
    expect(printed).toEqual([line, line]);
    expect(printed.join("\n")).not.toContain("secret-token");
  });

  it("点了菜单按钮：飞书推菜单事件，变成这个人发来的一条 /命令（私聊）；认不出操作人或事件 key 的不理", async () => {
    const { received } = await started();
    const click = (data: Record<string, unknown>) => handlers["application.bot.menu_v6"]!(data);
    click({
      operator: { operator_id: { open_id: "ou_owner" } },
      event_key: "room",
      timestamp: 1700000000,
    });
    expect(received).toEqual([
      {
        externalId: "menu:room:1700000000",
        chatId: "user:ou_owner",
        chatType: "p2p",
        senderId: "ou_owner",
        text: "/room",
      },
    ]);
    // 自己配的菜单，事件 key 前多写了斜杠也一样
    click({ operator: { operator_id: { open_id: "ou_owner" } }, event_key: "/help" });
    expect(received.at(-1)!.text).toBe("/help");
    click({ operator: { operator_id: { open_id: "ou_owner" } }, event_key: "ro-om" });
    click({ event_key: "room", timestamp: 1700000000 });
    expect(received).toHaveLength(2);
  });

  it("菜单按钮：短标识原样交给中枢，畸形标识和带参数的事件都不执行", async () => {
    const { received, transport } = await started();
    const { items, choices } = buildBotMenu({
      connectionId: "connection",
      locale: "zh-CN",
      roomId: "general",
      rooms: [{ id: "general", name: "general", ownerId: "owner" }],
      recent: [],
      agents: [{ id: "agent", username: "rd-codex" }],
      target: "rd-codex",
    });
    request.mockResolvedValueOnce({ code: 0 });
    await transport.setBotMenu!("ou_owner", items);
    type Submenu = {
      behaviors?: unknown;
      children: Array<{ behaviors: Array<{ type: string; event_key: string }> }>;
    };
    const payload = request.mock.calls.at(-1)![0] as RequestOptions & {
      data: { bot_menu: { bot_menu_items: Submenu[] } };
    };
    const menus = payload.data.bot_menu.bot_menu_items;
    expect(menus).toHaveLength(3);
    for (const parent of menus) expect(parent.behaviors).toBeUndefined();
    const click = (event_key: string) =>
      handlers["application.bot.menu_v6"]!({
        operator: { operator_id: { open_id: "ou_owner" } },
        timestamp: "1700000001",
        event_key,
      });
    for (const child of menus.slice(0, 2).flatMap((parent) => parent.children)) {
      const key = child.behaviors[0]!.event_key;
      expect(child.behaviors).toEqual([{ type: "event_key", event_key: key }]);
      expect(choices.has(key)).toBe(true);
      click(key);
      expect(received.at(-1)).toMatchObject({
        externalId: `menu:${key}:1700000001`,
        chatType: "p2p",
        text: `/${key}`,
      });
    }
    for (const key of [
      "sh1a0",
      "sh1a0123456789abcdef0",
      "sh1x0123456789abcdef",
      "room general",
      "to off",
    ])
      click(key);
    expect(received).toHaveLength(3);
  });
});
