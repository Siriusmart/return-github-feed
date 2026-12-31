import { describe, expect, it } from "vitest";
import {
  FORWARD_LIMITS,
  SenderNames,
  itemContent,
  parseFeishuContent,
  rawCardText,
  renderForward,
  type FeishuItem,
  type FeishuMention,
  type ForwardEntry,
} from "./feishu-content.js";

const zh = { locale: "zh-CN" as const };
const at = (hour: number, minute: number, day = 30) =>
  new Date(2026, 10, day, hour, minute).getTime();
const NOW = at(18, 0);

describe("飞书消息内容归一", () => {
  it("文字、富文本：链接、代码块保留，@ 留成序号占位给调用方换；图片、视频进附件", () => {
    expect(
      parseFeishuContent("text", JSON.stringify({ text: "看 [文档](https://x.test)" }), zh),
    ).toEqual({ text: "看 [文档](https://x.test)", files: [] });
    const post = parseFeishuContent(
      "post",
      JSON.stringify({
        title: "周报",
        content: [
          [
            { tag: "text", text: "进度 " },
            { tag: "a", text: "看板", href: "https://board.test" },
            { tag: "at", user_id: "@_user_1", user_name: "李四" },
          ],
          [{ tag: "img", image_key: "img_1" }],
          [{ tag: "code_block", language: "GO", text: "return 0" }],
          [{ tag: "media", file_key: "file_v", image_key: "img_cover" }],
          [{ tag: "emotion", emoji_type: "SMILE" }],
        ],
      }),
      zh,
    );
    expect(post.text).toBe("周报\n进度 [看板](https://board.test)@_user_1\n\n```go\nreturn 0\n```");
    expect(post.files).toEqual([
      { key: "img_1", kind: "image" },
      { key: "file_v", kind: "file" },
    ]);
    // 子消息、上下文里：图片写占位，@ 换成名字，附件记下所在的消息
    const inner = parseFeishuContent(
      "post",
      JSON.stringify({
        content: [
          [
            { tag: "at", user_id: "@_user_1" },
            { tag: "text", text: " 看图" },
          ],
          [{ tag: "img", image_key: "img_2" }],
        ],
      }),
      {
        ...zh,
        placeholders: true,
        fileMessageId: "om_sub",
        mentions: [{ key: "@_user_1", name: "李四" }],
      },
    );
    expect(inner.text).toBe("@李四 看图\n[图片]");
    expect(inner.files).toEqual([{ key: "img_2", kind: "image", messageId: "om_sub" }]);
  });

  it("子消息的图片、文件默认记在它自己身上；转发记录里的按传进来的最外层那条记", () => {
    const item = {
      message_id: "om_sub",
      msg_type: "file",
      body: { content: JSON.stringify({ file_key: "f_1", file_name: "日志.txt" }) },
    };
    expect(itemContent(item, zh).files).toEqual([
      { key: "f_1", kind: "file", name: "日志.txt", messageId: "om_sub" },
    ]);
    expect(itemContent(item, { ...zh, fileMessageId: "om_fw" })).toEqual({
      text: "[文件 日志.txt]",
      files: [{ key: "f_1", kind: "file", name: "日志.txt", messageId: "om_fw" }],
    });
  });

  it("机器人发的文字、富文本去掉网址里的登录票（卡片被拒后 Hive 改发的纯文字）；人发的照原样", () => {
    const link = "http://10.0.0.8:5188/?login=hoi_secret#build";
    const bot = { id: "cli_app", id_type: "app_id", sender_type: "app" };
    const human = { id: "ou_a", id_type: "open_id", sender_type: "user" };
    const textItem = (sender: typeof bot) => ({
      message_id: "om_t",
      msg_type: "text",
      sender,
      body: { content: JSON.stringify({ text: `改好了，网页查看：${link}` }) },
    });
    expect(itemContent(textItem(bot), zh).text).toBe(
      "改好了，网页查看：http://10.0.0.8:5188/#build",
    );
    // 人自己贴的带参数链接可能是故意给 Agent 的：不动
    expect(itemContent(textItem(human), zh).text).toBe(`改好了，网页查看：${link}`);
    const post = {
      message_id: "om_p",
      msg_type: "post",
      // 查询接口有时只给 id_type
      sender: { id: "cli_app", id_type: "app_id" },
      body: {
        content: JSON.stringify({
          title: "build｜rd-claude 的回复",
          content: [
            [
              { tag: "text", text: "见 " },
              { tag: "a", text: "网页查看", href: "https://h.test/?setup=st_1&room=build" },
            ],
            [{ tag: "md", text: "[链接](https://h.test/?token=t_1)" }],
          ],
        }),
      },
    };
    const text = itemContent(post, zh).text;
    expect(text).toBe(
      "build｜rd-claude 的回复\n见 [网页查看](https://h.test/?room=build)\n[链接](https://h.test/)",
    );
    expect(text).not.toMatch(/st_1|t_1|setup=|token=/);
  });

  it("图片、文件、视频：附件照收；只有放在转发记录、上下文里时才写占位", () => {
    expect(parseFeishuContent("image", JSON.stringify({ image_key: "img_9" }), zh)).toEqual({
      text: "",
      files: [{ key: "img_9", kind: "image" }],
    });
    expect(
      parseFeishuContent("media", JSON.stringify({ file_key: "f_v", file_name: "演示.mp4" }), {
        ...zh,
        placeholders: true,
      }),
    ).toEqual({ text: "[视频 演示.mp4]", files: [{ key: "f_v", kind: "file", name: "演示.mp4" }] });
    expect(
      parseFeishuContent("file", JSON.stringify({ file_key: "f_1" }), { ...zh, placeholders: true })
        .text,
    ).toBe("[文件]");
  });

  it("收不了的标明是哪一类：语音带时长、表情包、文件夹、红包、没见过的类型；系统消息不记", () => {
    expect(
      parseFeishuContent("audio", JSON.stringify({ file_key: "a", duration: 4600 }), zh),
    ).toEqual({
      text: "[语音 5 秒]",
      files: [],
      unsupportedKind: "audio",
    });
    expect(parseFeishuContent("sticker", JSON.stringify({ file_key: "s" }), zh)).toEqual({
      text: "",
      files: [],
      unsupportedKind: "sticker",
    });
    expect(parseFeishuContent("folder", JSON.stringify({ file_name: "素材" }), zh)).toMatchObject({
      text: "[文件夹 素材]",
      unsupportedKind: "folder",
    });
    expect(parseFeishuContent("hongbao", JSON.stringify({ text: "[红包]" }), zh)).toMatchObject({
      unsupportedKind: "sticker",
    });
    expect(parseFeishuContent("brand_new", "{}", zh)).toMatchObject({
      text: "[brand_new 消息]",
      unsupportedKind: "other",
    });
    expect(
      parseFeishuContent("system", JSON.stringify({ template: "{from_user} invited" }), zh),
    ).toMatchObject({
      skip: true,
    });
    expect(parseFeishuContent("text", "{坏的 JSON", zh)).toMatchObject({
      unsupportedKind: "other",
    });
  });

  it("位置、投票、任务、日程、视频会议、名片写成一行；合并转发、群名片打上要再查的标记", () => {
    const options = { ...zh, now: NOW };
    expect(
      parseFeishuContent("location", JSON.stringify({ name: "望京 SOHO" }), options).text,
    ).toBe("[位置 望京 SOHO]");
    expect(
      parseFeishuContent(
        "vote",
        JSON.stringify({ topic: "聚餐", options: ["火锅", "烤肉"] }),
        options,
      ).text,
    ).toBe("[投票 聚餐：火锅 / 烤肉]");
    expect(
      parseFeishuContent(
        "todo",
        JSON.stringify({
          summary: { content: [[{ tag: "text", text: "交周报" }]] },
          due_time: String(at(17, 0)),
        }),
        options,
      ).text,
    ).toBe("[任务 交周报，17:00 截止]");
    expect(
      parseFeishuContent(
        "share_calendar_event",
        JSON.stringify({
          summary: "评审",
          start_time: String(at(10, 0, 2)),
          end_time: String(at(11, 0, 2)),
        }),
        options,
      ).text,
    ).toBe("[日程 评审，11-02 10:00–11:00]");
    expect(parseFeishuContent("video_chat", JSON.stringify({ topic: "站会" }), options).text).toBe(
      "[视频会议 站会]",
    );
    expect(parseFeishuContent("share_chat", JSON.stringify({ chat_id: "oc_x" }), options)).toEqual({
      text: "[群名片]",
      files: [],
      shareChatId: "oc_x",
    });
    expect(parseFeishuContent("share_user", JSON.stringify({ user_id: "ou_x" }), options)).toEqual({
      text: "[个人名片]",
      files: [],
      shareUserId: "ou_x",
    });
    expect(
      parseFeishuContent(
        "merge_forward",
        JSON.stringify({ content: "Merged and Forwarded Message" }),
        options,
      ),
    ).toMatchObject({ mergeForward: true });
  });

  it.each([
    ["原始图片", "interactive", { schema: "2.0", body: { elements: [{ tag: "img" }] } }],
    [
      "组合图片",
      "interactive",
      { elements: [{ tag: "img_combination", img_list: [{}, { img_key: "  " }] }] },
    ],
    ["空表格", "interactive", { elements: [{ tag: "table", columns: [{}, {}], rows: [{}] }] }],
    ["空代码卡", "interactive", { elements: [[{ tag: "code_block", text: " " }]] }],
    [
      "空备注",
      "interactive",
      { elements: [[{ tag: "note", elements: [{ tag: "img" }, { tag: "at" }] }]] },
    ],
    ["空提及标签", "interactive", { elements: [{ tag: "lark_md", content: "<at>   </at>" }] }],
    ["空代码块", "post", { content: [[{ tag: "code_block", language: "TypeScript", text: "" }]] }],
    [
      "空提及",
      "post",
      {
        content: [
          [
            { tag: "at", user_name: " " },
            { tag: "at", user_id: "@_user_1" },
          ],
        ],
      },
    ],
    [
      "空链接和视频",
      "post",
      { content: [[{ tag: "a", text: " ", href: "  " }, { tag: "media" }]] },
    ],
    ["空任务", "todo", { summary: { content: [[{ tag: "code_block" }]] } }],
    ["空投票", "vote", { options: ["  ", "  "] }],
    ["非字符串群名片", "share_chat", { chat_id: [] }],
    ["空个人名片", "share_user", { user_id: " \u200B" }],
    ["空文件", "file", { file_name: "报告.pdf", file_key: {} }],
    ["数字图片键", "image", { image_key: 12 }],
    [
      "空组合图片键",
      "interactive",
      { elements: [{ tag: "img_combination", img_list: [null, { img_key: [] }] }] },
    ],
    [
      "富文本资源键类型错误",
      "post",
      {
        content: [
          [
            { tag: "img", image_key: [] },
            { tag: "media", file_key: {} },
          ],
        ],
      },
    ],
    ["无效提及名", "post", { content: [[{ tag: "at", user_name: {}, user_id: [] }]] }],
    ["非法时间", "calendar", { start_time: [1] }],
  ] as const)("引用只有排版占位时标明无材料，保留显示文字：%s", (_, msg_type, body) => {
    const item = itemContent({ msg_type, body: { content: JSON.stringify(body) } }, zh);
    expect(item.text.trim()).not.toBe("");
    expect(item.placeholderOnly).toBe(true);
    expect(item.files).toEqual([]);
    expect(item.shareChatId).toBeUndefined();
    expect(item.shareUserId).toBeUndefined();
  });

  it.each([
    ["真实图片", "interactive", { elements: [[{ tag: "img", image_key: "img_ok" }]] }],
    [
      "组合中的一张图",
      "interactive",
      { elements: [{ tag: "img_combination", img_list: [{}, { img_key: "img_ok" }] }] },
    ],
    [
      "表格中的零",
      "interactive",
      {
        elements: [{ tag: "table", columns: [{ name: "n", display_name: " " }], rows: [{ n: 0 }] }],
      },
    ],
    ["卡片原文", "interactive", { elements: [{ tag: "lark_md", content: "[图片]" }] }],
    ["提及人名", "interactive", { elements: [[{ tag: "at", user_name: "李四" }]] }],
    ["代码块", "post", { content: [[{ tag: "code_block", text: "return 0" }]] }],
    ["用户键入的提及符", "post", { content: [[{ tag: "text", text: "@" }]] }],
    ["带名称的提及序号", "post", { content: [[{ tag: "at", user_id: "@_user_1" }]] }],
    ["群名片", "share_chat", { chat_id: "oc_group" }],
    ["个人名片", "share_user", { user_id: "ou_name" }],
    ["文件", "file", { file_key: "file_ok" }],
  ] as const)("引用按节点里的实际材料放行：%s", (_, msg_type, body) => {
    const item = itemContent(
      {
        msg_type,
        body: { content: JSON.stringify(body) },
        mentions: [{ key: "@_user_1", name: "李四" }],
      },
      zh,
    );
    expect(item.text.trim()).not.toBe("");
    expect(item.rawCard).toBeUndefined();
    expect(item.placeholderOnly).toBeUndefined();
  });

  it.each([
    ["text", { text: "@_user_1" }],
    ["post", { content: [[{ tag: "text", text: "@_user_1" }]] }],
    ["interactive", { elements: [[{ tag: "text", text: "@_user_1" }]] }],
  ] as const)("引用只有平台提及序号时必须有姓名，用户亲自输入仍有效：%s", (msg_type, content) => {
    const item = { msg_type, body: { content: JSON.stringify(content) } };
    const key = "@_user_1";
    expect(itemContent({ ...item, mentions: [{ key, name: " " }] }, zh).placeholderOnly).toBe(true);
    expect(itemContent({ ...item, mentions: [{ key, name: "李四" }] }, zh).text).toContain("@李四");
    expect(
      itemContent({ ...item, mentions: [{ key, name: "李四" }] }, zh).placeholderOnly,
    ).toBeUndefined();
    expect(itemContent(item, zh).placeholderOnly).toBeUndefined();
  });

  const keys = Array.from({ length: 10 }, (_, i) => `@_user_${i + 1}`);
  const keyPair = "@_user_1 @_user_10";
  const unnamedPair = keyPair.split(" ").map((key) => ({ key }));
  const adjacent = [
    { tag: "at", user_id: keys[0] },
    { tag: "text", text: "code review" },
  ];
  it.each([
    ["text", { text: "@_user_1code review" }],
    ["post", { content: [adjacent] }],
    ["post", { content: [[{ tag: "text", text: "@_user_1code review" }]] }],
    ["interactive", { elements: [adjacent] }],
  ] as const)("无姓名提及不能与紧随的英文合成点名：%s %j", (type, body) => {
    const user = { key: "@_user_1", id: "ou_a" };
    for (const entry of [user, { ...user, name: "" }, { ...user, name: " \u200B " }]) {
      const parsed = parseFeishuContent(type, JSON.stringify(body), { ...zh, mentions: [entry] });
      expect(parsed.text).toContain("code review");
      expect(parsed.text).not.toMatch(/[@＠]|undefined|ou_a|_user_1/);
      expect(parsed.placeholderOnly).toBeUndefined();
    }
  });

  it("手写的点名简写照常保留", () => {
    const text = "@code review";
    expect(parseFeishuContent("text", JSON.stringify({ text }), zh).text).toBe(text);
  });

  it.each([
    ["img", { image_key: "pic" }, { key: "pic", kind: "image" }],
    ["media", { file_key: "vid" }, { key: "vid", kind: "file" }],
  ] as const)("行内 %s 不把手写点名和后面的英文连成另一个名字", (tag, key, file) => {
    const media = { tag, ...key };
    const suffix = { tag: "text", text: "code review" };
    const post = (row: object[]) =>
      parseFeishuContent("post", JSON.stringify({ content: [row] }), zh);
    for (const left of ["text", "md", "a"]) {
      for (const name of ["@writer", "＠writer", "@"]) {
        expect(post([{ tag: left, text: name }, media, suffix])).toEqual({
          text: `${name} code review`,
          files: [file],
        });
      }
    }
    const first = { tag: "text", text: "@writer" };
    expect(post([first, media, media, { ...suffix, tag: "md" }]).text).toBe("@writer code review");
    expect(post([{ ...first, text: "@writer " }, media, suffix]).text).toBe("@writer code review");
    expect(post([first, { ...suffix, tag: "md" }]).text).toBe("@writercode review");
    expect(post([media])).toEqual({ text: "", files: [file] });
  });

  it.each([
    ["text", { text: "@_user_1code review" }],
    ["post", { content: [adjacent] }],
    [
      "post",
      {
        content: [
          [
            { tag: "text", text: "@_user_1" },
            { tag: "img", image_key: "img_x", text: "[图片]" },
            adjacent[1],
          ],
        ],
      },
    ],
    [
      "post",
      { content: [[adjacent[0], { tag: "media", file_key: "v", text: "[视频]" }, adjacent[1]]] },
    ],
    ["interactive", { elements: [adjacent] }],
    ["interactive", { elements: [[{ tag: "note", elements: [adjacent[0]] }, adjacent[1]]] }],
    [
      "interactive",
      { elements: [{ tag: "markdown", content: "<at id=ou_a>writer</at>code review" }] },
    ],
  ] as const)("有姓名的提及也不能和正文拼出另一个收件人：%s %j", (type, body) => {
    const parsed = parseFeishuContent(type, JSON.stringify(body), {
      ...zh,
      mentions: [{ key: "@_user_1", id: "ou_a", name: "writer" }],
    });
    expect(parsed.text).toContain("@writer code review");
  });

  it.each([
    ["post", { content: [[{ tag: "at", user_id: "ou_bot", user_name: "助手" }]] }],
    ["post", { content: [[{ tag: "md", text: "<at user_id='ou_bot'>助手</at>" }]] }],
    ["interactive", { elements: [[{ tag: "md", text: "<at id=ou_bot>助手</at>" }]] }],
    ["interactive", { elements: [[{ tag: "at", id: "ou_bot", user_name: "助手" }]] }],
    ["interactive", { elements: [{ tag: "at", open_id: "ou_bot", user_name: "助手" }] }],
    ["interactive", { elements: [[{ tag: "at", user_id: "ou_bot", user_name: "助手" }]] }],
    ["interactive", { elements: [{ tag: "lark_md", content: '<at id="ou_bot">助手</at>' }] }],
    ["interactive", { elements: [{ tag: "markdown", content: "<at id=ou_bot>助手</at>" }] }],
    ["interactive", { elements: [{ tag: "markdown", content: "<at id=@_user_1>助手</at>" }] }],
  ] as const)("仅提及当前机器人没有正文，同名其他用户照常保留：%s %j", (type, body) => {
    const raw = JSON.stringify(body);
    const mentions = raw.includes("@_user_1") ? [{ key: "@_user_1", id: "ou_bot" }] : [];
    const self = parseFeishuContent(type, raw, { ...zh, mentions, botOpenId: "ou_bot" });
    expect(self.placeholderOnly).toBe(true);
    expect(self.text).not.toContain("助手");
    const other = parseFeishuContent(type, raw, { ...zh, mentions, botOpenId: "ou_other" });
    expect(other.placeholderOnly).toBeUndefined();
    expect(other.text).toContain("@助手");
  });

  it.each([
    { tag: "at", user_id: "employee_42", open_id: "ou_bot", user_name: "helper" },
    { tag: "at", open_id: "ou_bot", user_id: "employee_42", user_name: "helper" },
    { tag: "at", id: { user_id: "employee_42", open_id: "ou_bot" }, user_name: "helper" },
    { tag: "md", text: '<at user_id="employee_42" open_id="ou_bot">helper</at>' },
    { tag: "md", text: "<at open_id=ou_bot user_id=employee_42>helper</at>" },
  ])("同一提及的两个 ID 与属性顺序不影响机器人识别：%j", (node) => {
    const parse = (botOpenId: string, ...extra: object[]) =>
      parseFeishuContent("post", JSON.stringify({ content: [[node, ...extra]] }), {
        ...zh,
        botOpenId,
      });
    expect(parse("ou_bot")).toMatchObject({ text: "", placeholderOnly: true });
    expect(parse("ou_other").text).toBe("@helper");
    expect(parse("ou_bot", { tag: "text", text: "helper" })).toEqual({ text: "helper", files: [] });
  });

  it.each([
    { tag: "at", user_id: "employee_42" },
    { tag: "at", id: { user_id: "employee_42" } },
    { tag: "md", text: '<at user_id="employee_42"></at>' },
    { tag: "at", user_id: "@_user_2" },
    { tag: "text", text: "@_user_2" },
  ])("部分记录不能覆盖同一人的机器人身份或姓名 %j", (node) => {
    const content = JSON.stringify({ content: [[node]] });
    const partial = { key: "@_user_2", userId: "employee_42", name: " " };
    for (const id of ["ou_bot", "ou_person"]) {
      const full = { key: "@_user_1", userId: partial.userId, id, name: "helper" };
      for (const mentions of [
        [full, partial],
        [partial, full],
      ]) {
        const result = parseFeishuContent("post", content, {
          ...zh,
          mentions,
          botOpenId: "ou_bot",
        });
        if (id === "ou_bot") expect(result).toMatchObject({ text: "", placeholderOnly: true });
        else expect(result).toEqual({ text: "@helper", files: [] });
      }
    }
  });

  it("重复提及的不同序号经同类型 ID 和无序号记录关联，正文和图片仍保留", () => {
    const complete = { key: keys[0]!, userId: "employee", omit: true, name: "helper" };
    const bridge = { key: "", userId: "employee", unionId: "on_bot" };
    const partial = { key: keys[9]!, unionId: "on_bot", name: "helper" };
    const nodes = [complete.key, partial.key].map((user_id) => ({
      tag: "at",
      user_id,
      user_name: "helper",
    }));
    for (const mentions of [
      [complete, partial, bridge],
      [bridge, partial, complete],
    ]) {
      const parse = (...extra: object[]) =>
        parseFeishuContent("post", JSON.stringify({ content: [[...nodes, ...extra]] }), {
          ...zh,
          mentions,
        });
      expect(parse()).toMatchObject({ text: "", placeholderOnly: true });
      expect(parse({ tag: "text", text: "整理" }, { tag: "img", image_key: "diagram" })).toEqual({
        text: "整理",
        files: [{ key: "diagram", kind: "image" }],
      });
    }
  });

  it("外部原件的提及只在本条消息内补全，不把同名或空序号当作相同身份", () => {
    const parse = (mentions: NonNullable<FeishuItem["mentions"]>) =>
      itemContent(
        {
          msg_type: "text",
          body: { content: JSON.stringify({ text: "@_user_2" }) },
          mentions,
        },
        { ...zh, botOpenId: "ou_bot" },
      );
    const bot = { id: { open_id: "ou_bot", user_id: "employee_42" }, name: "helper" };
    const human = { id: { open_id: "ou_person", user_id: "employee_7" }, name: "helper" };
    const second = { key: "@_user_2", id_type: "user_id", id: "employee_42" };
    expect(parse([bot, human, { ...second, name: "helper" }]).placeholderOnly).toBe(true);
    expect(parse([bot, human, { ...second, id: "employee_7" }]).text).toBe("@helper");
    expect(parse([second, { ...human, id: { ...human.id, user_id: second.id } }]).text).toBe(
      "@helper",
    );
  });

  it("员工编号与机器人的 open_id 同值时，按字段类型区分两人", () => {
    const bot = { key: "@_user_1", id: "ou_bot", userId: "employee_42", name: "助手" };
    const user = { key: "@_user_2", id: "ou_a", userId: "ou_bot", name: "writer" };
    const content = JSON.stringify({
      content: [
        [
          { tag: "at", user_id: "employee_42" },
          { tag: "at", user_id: "ou_bot" },
          { tag: "at", open_id: "ou_bot" },
        ],
      ],
    });
    for (const mentions of [
      [bot, user],
      [user, bot],
    ]) {
      const result = parseFeishuContent("post", content, { ...zh, mentions, botOpenId: "ou_bot" });
      expect(result).toEqual({ text: "@writer", files: [] });
    }
  });

  it("员工编号矛盾时不猜收件人，仍区分有明确 open_id 或独立序号的两人", () => {
    const bot = { key: "@_user_1", id: "ou_bot", userId: "shared", name: "helper" };
    const person = { key: "@_user_2", id: "ou_a", userId: "shared", name: "writer" };
    const shared = { tag: "at", user_id: "shared", user_name: "helper" };
    for (const mentions of [
      [bot, person],
      [person, bot],
    ]) {
      const parse = (...nodes: object[]) =>
        parseFeishuContent("post", JSON.stringify({ content: [nodes] }), {
          ...zh,
          mentions,
          botOpenId: "ou_bot",
        });
      expect(parse(shared).placeholderOnly).toBe(true);
      expect(parse({ ...shared, open_id: bot.id }).placeholderOnly).toBe(true);
      expect(parse({ ...shared, open_id: person.id }).text).toBe("@writer");
      expect(parse({ tag: "text", text: bot.key + " " + person.key }).text).toBe("@writer");
    }
  });

  it.each([
    ["userId", "user_id", "unionId"],
    ["unionId", "union_id", "userId"],
  ] as const)("冲突的 %s 经同一序号或中间记录补全，不能决定收件人", (field, attr, other) => {
    const key = "@_user_1";
    const shared = { [field]: "shared" };
    const helper = { key: "@_user_10", id: "ou_helper", name: "helper", ...shared };
    const at = { tag: "at", [attr]: "shared" };
    for (const id of ["ou_writer", "ou_bot"]) {
      for (const rows of [
        [
          { key, id },
          { key, ...shared },
        ],
        [
          { key, id, [other]: "link" },
          { key: "", [other]: "link", ...shared },
        ],
      ]) {
        const all = [helper, ...rows];
        for (const mentions of [all, [...all].reverse()]) {
          const parse = (...nodes: object[]) =>
            parseFeishuContent("post", JSON.stringify({ content: [nodes] }), {
              ...zh,
              mentions,
              botOpenId: "ou_bot",
            });
          expect(parse(at).placeholderOnly).toBe(true);
          expect(parse({ ...at, user_name: "helper" }).placeholderOnly).toBe(true);
          expect(parse({ ...at, open_id: helper.id }).text).toBe("@helper");
          const expected = id === "ou_bot" ? "" : "@writer";
          expect(parse({ ...at, open_id: id, user_name: "writer" }).text).toBe(expected);
          expect(parse({ ...at, id: key, user_name: "writer" }).text).toBe(expected);
          expect(
            parse({ tag: "md", text: `<at ${attr}=shared open_id=${id}>writer</at>` }).text,
          ).toBe(expected);
          expect(parse(at, { tag: "img", image_key: "diagram" })).toEqual({
            text: "[某人]",
            files: [{ key: "diagram", kind: "image" }],
          });
        }
      }
    }
  });

  it("明确的 open_id 不继承其他人的姓名或机器人标记，未冲突的别名仍可用", () => {
    const bot = { key: "@_user_1", id: "ou_bot", userId: "shared", name: "助手" };
    const person = { key: "@_user_2", id: "ou_a", unionId: "on_a" };
    const extra = { key: person.key, userId: "shared", name: "writer" };
    const parse = (node: object, ...mentions: FeishuMention[]) =>
      parseFeishuContent("post", JSON.stringify({ content: [[{ tag: "at", ...node }]] }), {
        ...zh,
        mentions,
        botOpenId: bot.id,
      });
    const explicit = { open_id: person.id, user_id: "shared", user_name: "writer" };
    expect(parse(explicit, bot).text).toBe("@writer");
    expect(parse(explicit, { ...bot, id: "ou_other", name: "helper" }).text).toBe("@writer");
    expect(parse({ open_id: person.id, user_id: "shared" }, extra).text).toBe("@writer");
    expect(parse({ union_id: person.unionId }, bot, person, extra).text).toBe("@writer");
    expect(parse({ open_id: person.id }, bot, person, extra).text).toBe("@writer");
    expect(parse({ user_id: "shared" }, bot, person, extra).placeholderOnly).toBe(true);
  });

  it("重复行不能让已知冲突的编号影响另一人独有的标识", () => {
    const writer = {
      key: "@_user_1",
      id: "ou_writer",
      userId: "shared",
      unionId: "on_writer",
      name: "writer",
    };
    const helper = { key: "@_user_2", id: "ou_helper", userId: "shared", name: "helper" };
    const extra = { key: "@_user_3", userId: "shared", name: "helper" };
    const rows = [writer, helper, extra, { key: "", userId: "shared", unionId: writer.unionId }];
    for (const mentions of [rows, [...rows].reverse()]) {
      const parse = (node: object) =>
        parseFeishuContent("post", JSON.stringify({ content: [[{ tag: "at", ...node }]] }), {
          ...zh,
          mentions,
        });
      expect(parse({ union_id: writer.unionId }).text).toBe("@writer");
      expect(parse({ user_id: "shared", union_id: writer.unionId }).text).toBe("@writer");
      expect(parse({ user_id: "shared" }).placeholderOnly).toBe(true);
      expect(parse({ id: extra.key, user_name: "helper" }).placeholderOnly).toBe(true);
    }
  });

  it("节点的员工编号和 union_id 各自指向不同的人时不猜姓名", () => {
    const node = { tag: "at", user_id: "employee", union_id: "on_writer", user_name: "helper" };
    const result = parseFeishuContent("post", JSON.stringify({ content: [[node]] }), {
      ...zh,
      mentions: [
        { key: "@_user_1", id: "ou_helper", userId: node.user_id, name: "helper" },
        { key: "@_user_2", id: "ou_writer", unionId: node.union_id, name: "writer" },
      ],
    });
    expect(result.placeholderOnly).toBe(true);
    expect(result.text).not.toContain("@");
  });

  it.each([
    { first: "ou_helper", second: "" },
    { first: "", second: "ou_writer" },
    { first: "", second: "" },
  ])("两个编号各有不同姓名时不按字段顺序猜人，open_id 为 %j", ({ first, second }) => {
    const helper = { key: "@_user_1", id: first, userId: "employee", name: "helper" };
    const writer = { key: "@_user_10", id: second, unionId: "on_writer", name: "writer" };
    const ids = { user_id: helper.userId, union_id: writer.unionId };
    const mixed = { tag: "at", ...ids };
    for (const mentions of [
      [helper, writer],
      [writer, helper],
    ]) {
      const parse = (...nodes: object[]) =>
        parseFeishuContent("post", JSON.stringify({ content: [nodes] }), { ...zh, mentions });
      for (const node of [
        mixed,
        { tag: "at", id: ids },
        { ...mixed, user_name: "writer" },
        { tag: "md", text: "<at union_id=on_writer user_id=employee>helper</at>" },
      ]) {
        expect(parse(node)).toEqual({ text: "[某人]", files: [], placeholderOnly: true });
      }
      expect(
        parse(mixed, { tag: "text", text: " 请核对" }, { tag: "img", image_key: "diagram" }),
      ).toEqual({
        text: "[某人] 请核对",
        files: [{ key: "diagram", kind: "image" }],
      });
      expect(parse({ tag: "at", user_id: ids.user_id }).text).toBe("@helper");
      expect(parse({ tag: "at", union_id: ids.union_id }).text).toBe("@writer");
      expect(parse({ ...mixed, id: writer.key }).text).toBe("@writer");
      expect(parse({ ...mixed, open_id: "ou_writer", user_name: "writer" }).text).toBe("@writer");
    }
  });

  it.each([
    { id: "ou_helper", name: "helper" },
    { id: "ou_bot", name: "helper" },
    { id: "", name: "writer" },
    { id: "", name: "" },
  ])("无类型 id 同时命中不同人的同值编号时不按字段顺序点名，首条为 %j", ({ id, name }) => {
    const first = { key: "@_user_1", id, userId: "shared", name };
    const writer = { key: "@_user_10", id: "ou_writer", unionId: "shared", name: "writer" };
    for (const mentions of [
      [first, writer],
      [writer, first],
    ]) {
      const parse = (...nodes: object[]) =>
        parseFeishuContent("post", JSON.stringify({ content: [nodes] }), {
          ...zh,
          mentions,
          botOpenId: "ou_bot",
        });
      const bare = { tag: "at", id: "shared" };
      for (const node of [
        bare,
        { ...bare, user_name: "writer" },
        { tag: "md", text: '<at id="shared">helper</at>' },
      ]) {
        expect(parse(node)).toEqual({ text: "[某人]", files: [], placeholderOnly: true });
      }
      expect(
        parse(bare, { tag: "text", text: " 请核对" }, { tag: "img", image_key: "diagram" }),
      ).toEqual({ text: "[某人] 请核对", files: [{ key: "diagram", kind: "image" }] });
      expect(parse({ ...bare, union_id: "shared" }).text).toBe("@writer");
      expect(parse({ ...bare, open_id: writer.id }).text).toBe("@writer");
      expect(parse({ tag: "at", user_id: first.userId }).text).toBe(
        id === "ou_bot" ? "" : name ? `@${name}` : "[某人]",
      );
    }
  });

  it("无类型 id 与 open_id 同值时核对其他编号，仍保留同一人分行补全的姓名", () => {
    const first = { key: "@_user_1", id: "ou_writer", name: "writer" };
    const second = { key: "@_user_10", userId: first.id };
    const parse = (node: object, ...mentions: FeishuMention[]) =>
      parseFeishuContent(
        "post",
        JSON.stringify({ content: [[{ tag: "at", id: first.id, ...node }]] }),
        { ...zh, mentions },
      );
    const other = { ...second, name: "helper" };
    expect(parse({}, first, other).placeholderOnly).toBe(true);
    expect(parse({ open_id: first.id }, first, other).text).toBe("@writer");
    expect(parse({ user_id: first.id }, first, other).text).toBe("@helper");
    expect(parse({}, first, { ...second, key: first.key }).text).toBe("@writer");
    expect(parse({}, first, { ...second, id: first.id }).text).toBe("@writer");
    expect(parse({}, second, { key: second.key, unionId: first.id, name: "writer" }).text).toBe(
      "@writer",
    );
  });

  it("独立序号明确指向真人时，不继承另一个编号的机器人标记", () => {
    const bot = { key: "@_user_1", id: "ou_bot", userId: "employee", name: "helper" };
    const writer = { key: "@_user_10", unionId: "on_writer", name: "writer" };
    const parse = (id: string) =>
      parseFeishuContent(
        "post",
        JSON.stringify({
          content: [[{ tag: "at", id, user_id: bot.userId, union_id: writer.unionId }]],
        }),
        { ...zh, mentions: [bot, writer], botOpenId: bot.id },
      );
    expect(parse(writer.key).text).toBe("@writer");
    expect(parse(bot.key).placeholderOnly).toBe(true);
    expect(parse("").placeholderOnly).toBe(true);
  });

  it("机器人自身 ID 未知时，节点补上的姓名不能覆盖提及表的机器人标记", () => {
    const bot = { key: "@_user_1", userId: "employee", name: "helper", omit: true };
    const node = { tag: "at", open_id: "ou_bot", user_id: bot.userId, user_name: bot.name };
    const content = JSON.stringify({ content: [[node]] });
    expect(parseFeishuContent("post", content, { ...zh, mentions: [bot] })).toMatchObject({
      text: "",
      placeholderOnly: true,
    });
  });

  it("没有序号时也核对候选姓名，节点给出表外 open_id 不能据此选第一个人", () => {
    const mentions = [
      { key: "", userId: "employee", name: "helper" },
      { key: "", unionId: "on_writer", name: "writer" },
    ];
    for (const open_id of ["", "ou_unknown"]) {
      const node = { tag: "at", open_id, user_id: "employee", union_id: "on_writer" };
      const result = parseFeishuContent("post", JSON.stringify({ content: [[node]] }), {
        ...zh,
        mentions,
      });
      expect(result.placeholderOnly).toBe(true);
    }
  });

  it("同一人的两个编号分行给出，保留可确认的姓名和机器人身份", () => {
    const key = "@_user_1";
    const node = { tag: "at", user_id: "employee", union_id: "on_writer" };
    const content = JSON.stringify({ content: [[node]] });
    const first = { key, userId: node.user_id };
    const second = { key: "@_user_10", unionId: node.union_id, name: "writer" };
    for (const mentions of [
      [first, { ...second, key }],
      [
        { ...first, id: "ou_writer" },
        { ...second, id: "ou_writer" },
      ],
      [first, { key: "", userId: first.userId, unionId: second.unionId }, second],
    ]) {
      expect(parseFeishuContent("post", content, { ...zh, mentions }).text).toBe("@writer");
    }
    const mentions = [
      { ...first, id: "ou_bot" },
      { ...second, key },
    ];
    expect(
      parseFeishuContent("post", content, { ...zh, mentions, botOpenId: "ou_bot" }),
    ).toMatchObject({ text: "", placeholderOnly: true });
  });

  it("只有一人提供 open_id 时，不能跨不同员工编号共用这个人的姓名", () => {
    const first = {
      key: "@_user_1",
      id: "ou_helper",
      userId: "emp1",
      unionId: "shared",
      name: "helper",
    };
    const second = { key: "@_user_2", userId: "emp2", unionId: "shared" };
    for (const user_id of [second.key, second.userId]) {
      const result = parseFeishuContent(
        "post",
        JSON.stringify({ content: [[{ tag: "at", user_id }]] }),
        {
          ...zh,
          mentions: [first, second],
        },
      );
      expect(result.placeholderOnly).toBe(true);
      expect(result.text).not.toContain("helper");
    }
  });

  it.each([
    ["userId", "user_id", "unionId", "union_id"],
    ["unionId", "union_id", "userId", "user_id"],
  ] as const)(
    "同序号或同一 open_id 分行提供 %s，不能把姓名借给另一个人",
    (own, attr, other, alias) => {
      const key = "@_user_1";
      const first = { key, id: "ou_helper", [other]: "common", name: "helper" };
      const second = { key: "@_user_10", [own]: "y", [other]: "common" };
      const node = { tag: "at", [attr]: "y" };
      for (const extra of [{ key }, { key: "@_user_3", id: first.id }]) {
        const rows = [first, second, { ...extra, [own]: "x" }];
        for (const mentions of [rows, [...rows].reverse()]) {
          const parse = (...nodes: object[]) =>
            parseFeishuContent("post", JSON.stringify({ content: [nodes] }), { ...zh, mentions });
          expect(parse(node).placeholderOnly).toBe(true);
          expect(parse({ tag: "at", id: second.key }).placeholderOnly).toBe(true);
          expect(parse({ tag: "md", text: `<at ${attr}=y>helper</at>` }).placeholderOnly).toBe(
            true,
          );
          expect(parse(node, { tag: "img", image_key: "diagram" })).toEqual({
            text: "[某人]",
            files: [{ key: "diagram", kind: "image" }],
          });
          expect(parse({ ...node, open_id: "ou_writer", user_name: "writer" }).text).toBe(
            "@writer",
          );
          expect(parse({ tag: "at", open_id: first.id, [alias]: "common" }).text).toBe("@helper");
        }
      }
    },
  );

  it("共用编号时保留独立编号对应的姓名，不按共用编号猜人", () => {
    const key = "@_user_1";
    const first = { key, id: "ou_bot", unionId: "common", name: "helper" };
    const second = { key: "@_user_2", userId: "y", unionId: "common", name: "writer" };
    for (const rows of [[{ ...first, userId: "x" }], [first, { key, userId: "x" }]]) {
      const parse = (node: object) =>
        parseFeishuContent("post", JSON.stringify({ content: [[{ tag: "at", ...node }]] }), {
          ...zh,
          botOpenId: first.id,
          mentions: [...rows, second],
        });
      expect(parse({ user_id: second.userId }).text).toBe("@writer");
      expect(parse({ id: second.key }).text).toBe("@writer");
      expect(parse({ union_id: "common", user_name: "helper" }).placeholderOnly).toBe(true);
      expect(parse({ user_id: "x" }).text).toBe("");
    }
  });

  it.each([undefined, "ou_helper"])("缺少 open_id 时仍核对两类编号是否指向同一人（%s）", (id) => {
    const mentions = [
      { key: "@_user_1", ...(id && { id }), userId: "h", unionId: "on_h", name: "helper" },
      { key: "@_user_2", userId: "w", unionId: "on_w", name: "writer" },
    ];
    const parse = (node: object) =>
      parseFeishuContent("post", JSON.stringify({ content: [[{ tag: "at", ...node }]] }), {
        ...zh,
        mentions,
      });
    expect(parse({ user_id: "h", union_id: "on_w", user_name: "helper" }).placeholderOnly).toBe(
      true,
    );
    expect(parse({ id: { user_id: "w", union_id: "on_h" } }).placeholderOnly).toBe(true);
    expect(parse({ id: "@_user_2", user_id: "h", union_id: "on_w" }).placeholderOnly).toBe(true);
    expect(parse({ user_id: "w", union_id: "on_w" }).text).toBe("@writer");
    expect(parse({ user_id: "h", union_id: "on_h" }).text).toBe("@helper");
  });

  it.each([
    ["userId", "user_id", "union_id"],
    ["unionId", "union_id", "user_id"],
  ] as const)("序号补出的 open_id 不能覆盖节点和序号之间的 %s 冲突", (field, attr, other) => {
    const helper = { key: "@_user_1", id: "ou_helper", [field]: "h", name: "helper" };
    const writer = { key: "@_user_10", [field]: "w", name: "writer" };
    const parse = (node: object) =>
      parseFeishuContent("post", JSON.stringify({ content: [[{ tag: "at", ...node }]] }), {
        ...zh,
        mentions: [helper, writer],
      });
    for (const node of [
      { id: helper.key, [attr]: "w" },
      { id: helper.key, [attr]: "unknown", user_name: "helper" },
      { open_id: helper.key, [attr]: "w", user_name: "writer" },
      { id: { [other]: helper.key, [attr]: "w" } },
      { id: helper.key, [other]: writer.key },
      { id: helper.key, [attr]: "w", open_id: "ou_unknown" },
      { tag: "md", text: `<at id="${helper.key}" ${attr}="w">helper</at>` },
    ]) {
      expect(parse(node)).toEqual({ text: "[某人]", files: [], placeholderOnly: true });
    }
    expect(parse({ id: helper.key, [attr]: "h" }).text).toBe("@helper");
    expect(parse({ open_id: helper.id, [attr]: "w" }).text).toBe("@helper");
    expect(
      parse({ id: helper.key, [attr]: "w", open_id: "ou_writer", user_name: "writer" }).text,
    ).toBe("@writer");
  });

  it("序号与另一字段里的 open_id 或无类型编号矛盾时不借名", () => {
    const helper = { key: "@_user_1", id: "ou_helper", userId: "h", name: "helper" };
    const writer = { key: "@_user_10", id: "ou_writer", userId: "w", name: "writer" };
    const parse = (id: string, user_id: string) =>
      parseFeishuContent("post", JSON.stringify({ content: [[{ tag: "at", id, user_id }]] }), {
        ...zh,
        mentions: [helper, writer],
      });
    expect(parse(helper.key, writer.id).placeholderOnly).toBe(true);
    expect(parse(writer.id, helper.key).placeholderOnly).toBe(true);
    expect(parse(writer.userId, helper.key).placeholderOnly).toBe(true);
    expect(parse(helper.key, helper.id).text).toBe("@helper");
    expect(parse(helper.id, helper.key).text).toBe("@helper");
    expect(parse(helper.userId, helper.key).text).toBe("@helper");
  });

  it.each([
    ["userId", "user_id", "unionId", "union_id"],
    ["unionId", "union_id", "userId", "user_id"],
  ] as const)("同一人有不同的 %s 仍保留独立序号和稳定编号", (field, attr, other, stable) => {
    const first = {
      key: "@_user_1",
      id: "ou_helper",
      name: "helper",
      [field]: "h",
      [other]: "stable",
    };
    const second = { ...first, key: "@_user_2", [field]: "alt" };
    for (const mentions of [
      [first, second],
      [second, first],
    ]) {
      const parse = (node: object, ...more: object[]) =>
        parseFeishuContent(
          "post",
          JSON.stringify({ content: [[{ tag: "at", ...node }, ...more]] }),
          {
            ...zh,
            mentions,
          },
        );
      expect(
        parseFeishuContent("text", JSON.stringify({ text: "@_user_1 请核对" }), { ...zh, mentions })
          .text,
      ).toBe("@helper 请核对");
      expect(parse({ id: first.key }, { tag: "img", image_key: "diagram" })).toEqual({
        text: "@helper",
        files: [{ kind: "image", key: "diagram" }],
      });
      for (const node of [
        { id: second.key },
        { id: first.key, [attr]: "h" },
        { id: "h", [attr]: first.key },
        { id: first.key, user_id: first.id },
        { id: first.id, user_id: first.key },
        { id: "stable", [attr]: first.key },
        { [stable]: "stable" },
        { [stable]: "stable", [attr]: "alt" },
        { tag: "md", text: "<at id=@_user_1></at>" },
      ])
        expect(parse(node).text).toBe("@helper");
      for (const node of [
        { [attr]: "alt" },
        { [attr]: "h", user_name: "helper" },
        { id: first.key, [attr]: "alt" },
        { id: "alt", [attr]: first.key },
        { [stable]: "stable", [attr]: "unrelated" },
      ])
        expect(parse(node).placeholderOnly).toBe(true);
    }
  });

  it.each([
    ["userId", "user_id", "unionId", "union_id"],
    ["unionId", "union_id", "userId", "user_id"],
  ] as const)("重复已有的编号对不能改变按 %s 点名的收件人", (stable, attr, other, disputed) => {
    const first = { key: "@_user_1", id: "ou_helper", [stable]: "stable", [other]: "h" };
    const second = { ...first, key: "@_user_2", [other]: "alt" };
    const copy = { key: "", [stable]: "stable", [other]: "h" };
    const key = "@_user_3";
    const known = [
      { ...first, name: "helper" },
      { ...second, name: "helper" },
    ];
    const parse = (mentions: FeishuMention[], node: object, ...more: object[]) =>
      parseFeishuContent("post", JSON.stringify({ content: [[{ tag: "at", ...node }, ...more]] }), {
        ...zh,
        mentions,
        botOpenId: "ou_bot",
      });
    const target = { [attr]: "stable" };
    const image = { tag: "img", image_key: "diagram" };
    for (const rows of [
      [...known, copy],
      [...known, { ...copy, name: "helper" }, { ...copy, [other]: "alt" }],
      [...known, { key, [other]: "h" }, { key, [stable]: "stable" }],
      [first, second, { ...copy, key, name: "helper" }],
    ]) {
      for (const mentions of [rows, [...rows].reverse()]) {
        expect(parse(mentions, target, image)).toEqual({
          text: "@helper",
          files: [{ kind: "image", key: "diagram" }],
        });
        expect(parse(mentions, { ...target, [disputed]: "h" }).text).toBe("@helper");
        expect(parse(mentions, { id: first.key }).text).toBe("@helper");
        expect(parse(mentions, { [disputed]: "h" }).placeholderOnly).toBe(true);
        expect(parse(mentions, { id: first.key, [disputed]: "alt" }).placeholderOnly).toBe(true);
      }
    }
    expect(parse([...known, { ...copy, key }], { id: key }).text).toBe("@helper");
    for (const extra of [
      { ...copy, [other]: "new" },
      { ...copy, id: "ou_writer", name: "writer" },
      { ...copy, id: "ou_bot", name: "helper" },
    ])
      expect(parse([...known, copy, extra], target).placeholderOnly).toBe(true);
    // 两个值分别出现过，但从未成对出现。
    const partial = { key: first.key, id: first.id, [other]: "h", name: "helper" };
    expect(parse([partial, second, copy], target).placeholderOnly).toBe(true);
  });

  it("无类型编号命中多人时，只有本人也在候选中才能用序号消歧", () => {
    const first = {
      key: "@_user_1",
      id: "ou_helper",
      name: "helper",
      userId: "h",
      unionId: "on_h",
    };
    const writer = { key: "@_user_10", id: "ou_writer", name: "writer", userId: "shared" };
    const other = { key: "@_user_2", id: "ou_other", name: "other", unionId: "shared" };
    for (const mentions of [
      [first, writer, other],
      [other, writer, first],
    ]) {
      const parse = (node: object, ...more: object[]) =>
        parseFeishuContent(
          "post",
          JSON.stringify({ content: [[{ tag: "at", id: "shared", ...node }, ...more]] }),
          { ...zh, mentions },
        );
      for (const node of [
        { user_id: first.key },
        { union_id: first.key, user_name: "helper" },
        { open_id: first.key },
        { tag: "md", text: '<at user_id="@_user_1" id="shared">helper</at>' },
      ])
        expect(parse(node).placeholderOnly).toBe(true);
      expect(parse({ user_id: first.key }, { tag: "img", image_key: "diagram" })).toEqual({
        text: "[某人]",
        files: [{ kind: "image", key: "diagram" }],
      });
      expect(parse({ user_id: writer.key }).text).toBe("@writer");
      expect(parse({ union_id: other.key }).text).toBe("@other");
      expect(parse({ open_id: first.id }).text).toBe("@helper");
    }
  });

  it("表外 open_id 不能让携带他人 open_id 的节点借用序号姓名", () => {
    const helper = { key: "@_user_1", unionId: "on_h", name: "helper" };
    const writer = { key: "@_user_10", id: "ou_writer", unionId: "on_w", name: "writer" };
    const parse = (attrs: object) =>
      parseFeishuContent(
        "post",
        JSON.stringify({
          content: [[{ tag: "at", id: helper.key, open_id: "ou_unknown", ...attrs }]],
        }),
        { ...zh, mentions: [helper, writer] },
      );
    expect(parse({ user_id: writer.id }).placeholderOnly).toBe(true);
    expect(parse({ id: { user_id: writer.id, union_id: helper.key } }).placeholderOnly).toBe(true);
    expect(parse({ id: writer.id, union_id: helper.key }).placeholderOnly).toBe(true);
    expect(parse({ user_id: writer.id, open_id: writer.id }).text).toBe("@writer");
    expect(parse({ user_id: writer.id, user_name: "owner" }).text).toBe("@owner");
    expect(parse({ union_id: helper.unionId }).text).toBe("@helper");
    expect(parse({ id: helper.unionId }).text).toBe("@helper");
    expect(parse({ id: helper.unionId, union_id: helper.key }).text).toBe("@helper");
  });

  it("按明确身份补名时同时核对节点和提及表里的编号", () => {
    const writer = { key: "@_user_1", id: "ou_writer", userId: "writerId" };
    const helper = { key: "@_user_2", userId: "otherId", unionId: "alias", name: "helper" };
    const parse = (node: object, ...mentions: FeishuMention[]) =>
      parseFeishuContent(
        "post",
        JSON.stringify({ content: [[{ tag: "at", union_id: "alias", ...node }]] }),
        {
          ...zh,
          mentions,
        },
      );
    const explicit = { open_id: writer.id, user_id: writer.userId };
    expect(parse(explicit, helper).placeholderOnly).toBe(true);
    expect(parse({ open_id: writer.id }, writer, helper).placeholderOnly).toBe(true);
    expect(parse({ id: writer.key }, writer, helper).placeholderOnly).toBe(true);
    expect(parse({ ...explicit, user_name: "writer" }, writer, helper).text).toBe("@writer");
    expect(parse(explicit, { ...helper, userId: writer.userId, name: "writer" }).text).toBe(
      "@writer",
    );
  });

  it("同一序号分两次提供标识后，仍可经员工编号认出另一个序号", () => {
    const rows = [
      { key: "@_user_1", id: " ou_bot ", name: "helper" },
      { key: "@_user_1", userId: "employee" },
      { key: "@_user_2", userId: "employee", name: "helper" },
    ];
    for (const mentions of [rows, [...rows].reverse()]) {
      const parsed = parseFeishuContent("text", JSON.stringify({ text: "@_user_1 @_user_2" }), {
        ...zh,
        mentions,
        botOpenId: "ou_bot",
      });
      expect(parsed.placeholderOnly).toBe(true);
      expect(parsed.text.trim()).toBe("");
    }
  });

  it("被引用或转发的原件按提及表确认节点的 user_id，不按名字排除其他人", () => {
    const key = "@_user_1";
    const user_id = "employee_42";
    const content = JSON.stringify({
      elements: [{ tag: "markdown", content: `<at id="${user_id}">helper</at>` }],
    });
    const read = (open_id: string) =>
      itemContent(
        {
          msg_type: "interactive",
          body: { content },
          mentions: [{ key, id: { user_id, open_id }, name: "helper" }],
        },
        { ...zh, botOpenId: "ou_bot" },
      );
    expect(read("ou_bot").placeholderOnly).toBe(true);
    expect(read("ou_a").text).toContain("@helper");
  });

  const splitKey = (left: string, right: string) => [
    { tag: left, text: "@_user_1 @_user_1" },
    { tag: right, text: "0" },
  ];
  it.each([
    ["text", { text: keyPair }],
    ["post", { content: [[{ tag: "text", text: keyPair }]] }],
    [
      "post",
      {
        content: [
          [
            { tag: "at", user_id: keys[0] },
            { tag: "at", user_id: keys[9] },
          ],
        ],
      },
    ],
    ["interactive", { elements: [[{ tag: "text", text: keyPair }]] }],
    ["interactive", { elements: [{ tag: "markdown", content: keyPair }] }],
    ["post", { content: [splitKey("text", "md")] }],
    ["post", { content: [splitKey("md", "text")] }],
    [
      "interactive",
      { elements: [{ tag: "markdown", content: '@_user_1 @_user_1<font color="green">0</font>' }] },
    ],
  ] as const)("提及序号按完整编号匹配，姓名和材料不受表顺序影响：%s %j", (msg_type, body) => {
    const item = { msg_type, body: { content: JSON.stringify(body) } };
    const first = { key: "@_user_1" };
    const tenth = { key: "@_user_10" };
    for (const mentions of [[first, tenth], [tenth, first], keys.map((key) => ({ key }))]) {
      const empty = itemContent({ ...item, mentions }, zh);
      expect(empty.placeholderOnly).toBe(true);
      expect(empty.text).not.toMatch(/0|undefined/);
    }
    const named = itemContent({ ...item, mentions: [first, { ...tenth, name: "小张" }] }, zh);
    expect(named.text).toContain("@小张");
    expect(named.text).not.toContain("@0");
    expect(named.placeholderOnly).toBeUndefined();
  });

  it.each(["post", "interactive"])("相邻文字节点拆开提及序号仍按整段判断：%s", (type) => {
    const parse = (parts: string[]) => {
      const row = parts.map((text) => ({ tag: "text", text }));
      const body = type === "post" ? { content: [row] } : { elements: [row] };
      return itemContent(
        {
          msg_type: type,
          body: { content: JSON.stringify(body) },
          mentions: unnamedPair,
        },
        zh,
      );
    };
    const empty = parse(["@_user_1", "0", " ", "@_us", "er_1"]);
    expect(empty.placeholderOnly).toBe(true);
    expect(empty.text).not.toMatch(/0|_user/);
    const literal = parse(["@_user_1", " ", "0"]);
    expect(literal.placeholderOnly).toBeUndefined();
    expect(literal.text).toContain(" 0");
  });

  it("空链接保留非空文字，独立提及节点后输入的零仍是正文", () => {
    const parse = (row: unknown[]) =>
      parseFeishuContent("post", JSON.stringify({ content: [row] }), {
        ...zh,
        mentions: unnamedPair,
      });
    const link = parse([{ tag: "a", href: "", text: "小张" }]);
    expect(link.text).toBe("小张");
    expect(link.placeholderOnly).toBeUndefined();
    const literal = parse([
      { tag: "at", user_id: keys[0] },
      { tag: "text", text: "0" },
    ]);
    expect(literal.text).toMatch(/0$/);
    expect(literal.text).not.toMatch(/[@＠]0/);
    expect(literal.placeholderOnly).toBeUndefined();
  });

  it.each([
    ["post", { content: [[{ tag: "text", text: keys[0] }], [{ tag: "md", text: "0" }]] }],
    ["interactive", { elements: [{ tag: "markdown", content: "@_user_1<br>0" }] }],
  ] as const)("换行后的独立数字不并入上一行的提及序号：%s", (type, body) => {
    const parsed = parseFeishuContent(type, JSON.stringify(body), { ...zh, mentions: unnamedPair });
    expect(parsed.text).toMatch(/0$/);
    expect(parsed.placeholderOnly).toBeUndefined();
  });

  it("提及序号只替换一次，保留未登记的完整序号、名字里的序号和用户键入的零", () => {
    const parse = (text: string, mentions: FeishuMention[]) =>
      parseFeishuContent("text", JSON.stringify({ text }), { ...zh, mentions });
    const first = { key: "@_user_1", name: "@_user_10" };
    expect(parse(keyPair, [first]).text).toBe("@@_user_10 @_user_10");
    expect(parse(keyPair, [first, { key: "@_user_10", name: "李四" }]).text).toBe(
      "@@_user_10 @李四",
    );
    const mentions = [{ ...first, omit: true }, { key: "@_user_10" }];
    expect(parse(keyPair, mentions).placeholderOnly).toBe(true);
    expect(parse(`${keyPair} 0`, mentions).placeholderOnly).toBeUndefined();
    const unnamed = keys.map((key) => ({ key }));
    expect(parse(keys.join(" "), unnamed).placeholderOnly).toBe(true);
    const nodes = keys.map((text) => ({ tag: "text", text }));
    const content = JSON.stringify({ content: [nodes] });
    const split = parseFeishuContent("post", content, { ...zh, mentions: unnamed });
    expect(split.placeholderOnly).toBe(true);
    expect(split.text).not.toMatch(/[@＠\d]|_user|undefined/);
  });

  it.each([
    ["post", { content: [[{ tag: "at", user_id: "@_user_1", user_name: "小张" }]] }],
    ["interactive", { elements: [[{ tag: "at", user_id: "@_user_1", user_name: "小张" }]] }],
  ] as const)("提及表缺姓名回退到节点人名，移除机器人时不回填：%s", (type, body) => {
    const key = "@_user_1";
    const content = JSON.stringify(body);
    for (const mentions of [[], [{ key }], [{ key, name: " \u200B " }]]) {
      const inline = itemContent({ msg_type: type, body: { content }, mentions }, zh);
      expect(inline.placeholderOnly).toBeUndefined();
      expect(inline.text).toContain("@小张");
    }
    const named = parseFeishuContent(type, content, { ...zh, mentions: [{ key, name: "李四" }] });
    expect(named.text).toContain("@李四");
    const bot = parseFeishuContent(type, content, {
      ...zh,
      mentions: [{ key, name: "bot", omit: true }],
    });
    expect(bot.text).not.toMatch(/小张|bot/);
  });

  it("卡片：简化结构抽出标题和每行的字，按钮、选择器不要；新版卡片只剩「请升级客户端」时标记要拉原始 JSON", () => {
    const simple = parseFeishuContent(
      "interactive",
      JSON.stringify({
        title: "告警",
        elements: [
          [
            { tag: "text", text: "CPU 95%" },
            { tag: "a", text: "看板", href: "https://x" },
          ],
          [{ tag: "button", text: "已处理" }],
          [{ tag: "note", elements: [{ tag: "text", text: "来自监控" }] }],
        ],
      }),
      zh,
    );
    expect(simple).toEqual({ text: "[卡片] 告警\nCPU 95%看板\n来自监控", files: [] });
    const upgraded = parseFeishuContent(
      "interactive",
      JSON.stringify({
        title: "build｜rd-claude4 的进度",
        elements: [
          [
            { tag: "img", image_key: "img" },
            { tag: "text", text: "请升级至最新版本客户端，以查看内容" },
          ],
        ],
      }),
      zh,
    );
    expect(upgraded).toMatchObject({ rawCard: true, text: "[卡片] build｜rd-claude4 的进度" });
  });

  it("原始卡片 JSON（2.0）：标题、副标题、Markdown 正文；按钮文字和地址（带登录票）一律不抄", () => {
    const card = {
      schema: "2.0",
      config: { summary: { content: "摘要不要重复" } },
      header: {
        title: { tag: "plain_text", content: "build｜rd-claude4 的进度" },
        subtitle: { tag: "plain_text", content: "#8747 · 12:08" },
        text_tag_list: [{ tag: "text_tag", text: { tag: "plain_text", content: "#build" } }],
      },
      body: {
        elements: [
          { tag: "markdown", content: "收到，开始做 <at id=ou_1>张三</at> 说的升级" },
          { tag: "markdown", content: "<font color='grey'>当前：zwork → 未指定</font>" },
          {
            tag: "column_set",
            columns: [{ tag: "column", elements: [{ tag: "markdown", content: "左边一栏" }] }],
          },
          { tag: "button", text: { tag: "plain_text", content: "继续问它" } },
          {
            tag: "button",
            text: { tag: "plain_text", content: "网页查看" },
            url: "http://10.0.0.8:5188/?login=hoi_secret#build",
          },
        ],
      },
    };
    const text = rawCardText(card, "zh-CN");
    expect(text).toBe(
      "build｜rd-claude4 的进度\n#8747 · 12:08\n收到，开始做 @张三 说的升级\n当前：zwork → 未指定\n左边一栏",
    );
    expect(text).not.toContain("继续问它");
    expect(text).not.toContain("login=");
    expect(parseFeishuContent("interactive", JSON.stringify(card), zh).text).toBe(`[卡片] ${text}`);
  });

  it("卡片文字里的网址去掉登录票、令牌参数：Hive 卡片页脚的「网页查看」、裸网址、简化结构都一样", () => {
    // 和 Hive 推的卡片同样的写法：页脚是一段淡字 Markdown，链接带房主登录票
    const card = {
      schema: "2.0",
      header: { title: { tag: "plain_text", content: "build｜rd-claude2 的回复" } },
      body: {
        elements: [
          {
            tag: "markdown",
            content: "改好了，见 http://10.0.0.8:5188/?setup=st_secret&room=build",
          },
          {
            tag: "div",
            text: {
              tag: "lark_md",
              content:
                "<font color='grey'>当前：build</font> · [网页查看](http://10.0.0.8:5188/?login=hoi_secret#message/m1)",
            },
          },
        ],
      },
    };
    const text = rawCardText(card, "zh-CN");
    expect(text).toBe(
      "build｜rd-claude2 的回复\n改好了，见 http://10.0.0.8:5188/?room=build\n当前：build · [网页查看](http://10.0.0.8:5188/#message/m1)",
    );
    expect(text).not.toMatch(/hoi_|st_secret|login=|setup=/);
    const simple = parseFeishuContent(
      "interactive",
      JSON.stringify({
        title: "进度",
        elements: [[{ tag: "text", text: "打开 https://h.test/?token=t1&x=1 看" }]],
      }),
      zh,
    );
    expect(simple.text).toBe("[卡片] 进度\n打开 https://h.test/?x=1 看");
    // 模板卡片的变量同样处理
    expect(
      rawCardText(
        { type: "template", data: { template_variable: { link: "https://h.test/?ticket=k" } } },
        "zh-CN",
      ),
    ).toBe("https://h.test/");
  });

  it("卡片里的图片写占位：单张一个 [图片]，多图组合写张数；几处图各占一行，不被去重", () => {
    const card = {
      schema: "2.0",
      header: { title: { tag: "plain_text", content: "【预览 4/6】四宫格" } },
      body: {
        elements: [
          { tag: "markdown", content: "四张截图" },
          {
            tag: "img_combination",
            combination_mode: "bisect",
            img_list: [
              { img_key: "img_a" },
              { img_key: "img_b" },
              { img_key: "img_c" },
              { img_key: "img_d" },
            ],
          },
          { tag: "img", img_key: "img_e" },
          { tag: "img", img_key: "img_f" },
          { tag: "markdown", content: "四张截图" },
        ],
      },
    };
    expect(rawCardText(card, "zh-CN")).toBe(
      "【预览 4/6】四宫格\n四张截图\n[图片 4 张]\n[图片]\n[图片]",
    );
    expect(rawCardText(card, "en")).toBe(
      "【预览 4/6】四宫格\n四张截图\n[4 images]\n[image]\n[image]",
    );
    expect(
      rawCardText({ schema: "2.0", body: { elements: [{ tag: "img_combination" }] } }, "zh-CN"),
    ).toBe("[图片]");
    // 图片地址（img_key）不抄
    expect(rawCardText(card, "zh-CN")).not.toContain("img_");
  });

  it("原始卡片 JSON（1.0）：div、字段、备注、表格、多语言；模板卡片取变量里的字", () => {
    const card = {
      header: { title: { tag: "plain_text", content: "发布单" } },
      i18n_elements: {
        zh_cn: [
          {
            tag: "div",
            text: { tag: "lark_md", content: "**版本** 1.2" },
            fields: [{ text: { tag: "lark_md", content: "负责人：李四" } }],
          },
          {
            tag: "action",
            actions: [{ tag: "button", text: { tag: "plain_text", content: "批准" } }],
          },
          { tag: "note", elements: [{ tag: "plain_text", content: "截止今晚" }] },
          {
            tag: "table",
            columns: [
              { name: "env", display_name: "环境" },
              { name: "ok", display_name: "状态" },
            ],
            rows: [{ env: "prod", ok: [{ text: "通过" }] }],
          },
        ],
        en_us: [{ tag: "div", text: { tag: "plain_text", content: "English" } }],
      },
    };
    expect(rawCardText(card, "zh-CN")).toBe(
      "发布单\n**版本** 1.2\n负责人：李四\n截止今晚\n环境 | 状态\nprod | 通过",
    );
    expect(rawCardText(card, "en")).toBe("发布单\nEnglish");
    expect(
      rawCardText(
        {
          type: "template",
          data: { template_id: "t", template_variable: { title: "周会纪要", body: "三件事" } },
        },
        "zh-CN",
      ),
    ).toBe("周会纪要\n三件事");
  });

  it("表格单元格、列名里的网址同样去掉登录票、令牌参数；只差票据的两行去掉后按重复只留一次", () => {
    const card = {
      schema: "2.0",
      header: { title: { tag: "plain_text", content: "房间列表" } },
      body: {
        elements: [
          {
            tag: "table",
            columns: [
              { name: "room", display_name: "房间" },
              { name: "link", display_name: "入口 https://h.test/?ticket=k_col" },
            ],
            rows: [
              { room: "build", link: "http://10.0.0.8:5188/?login=hoi_a#build" },
              { room: "z-code", link: [{ text: "[打开](https://h.test/?token=t_1&x=1)" }] },
            ],
          },
          { tag: "markdown", content: "全部 https://h.test/?login=hoi_b" },
          { tag: "markdown", content: "全部 https://h.test/?login=hoi_c" },
        ],
      },
    };
    const text = rawCardText(card, "zh-CN");
    expect(text).toBe(
      [
        "房间列表",
        "房间 | 入口 https://h.test/",
        "build | http://10.0.0.8:5188/#build",
        "z-code | [打开](https://h.test/?x=1)",
        "全部 https://h.test/",
      ].join("\n"),
    );
    expect(text).not.toMatch(/hoi_|k_col|t_1|login=|ticket=|token=/);
  });
});

describe("转发的聊天记录", () => {
  const entry = (id: string, sender: string, sentAt: number, text: string): ForwardEntry => ({
    id,
    sender,
    sentAt,
    text,
  });

  it("同一天的写在标题里、每条只写时分；内容多行接着写；@ 换成全角，名字里的 * 转义", () => {
    const text = renderForward(
      [
        entry("1", "张三", at(10, 20), "周五发版？ @rd-claude 看下"),
        entry("2", "李*四", at(10, 21), "[图片]"),
        entry("3", "王五", at(10, 25), "第一行\n第二行"),
      ],
      "zh-CN",
      { now: NOW },
    );
    expect(text).toBe(
      [
        "**转发的聊天记录（3 条，11-30）**",
        "> **张三** 10:20：周五发版？ ＠rd-claude 看下",
        "> **李\\*四** 10:21：[图片]",
        "> **王五** 10:25：第一行",
        "> 第二行",
      ].join("\n"),
    );
  });

  it("嵌套的记录再套一层引用，套太深、读不出来的写明；跨天的每条带日期", () => {
    const text = renderForward(
      [
        entry("1", "张三", at(9, 0, 29), "先说一句"),
        {
          id: "2",
          sender: "李四",
          sentAt: at(9, 5, 30),
          text: "",
          nested: [
            entry("2a", "赵六", at(8, 0, 28), "里面那段"),
            { id: "2b", sender: "钱七", text: "", nested: "deep" },
          ],
        },
        { id: "3", sender: "王五", sentAt: at(9, 10, 30), text: "", nested: "unreadable" },
      ],
      "zh-CN",
      { now: NOW },
    );
    expect(text).toBe(
      [
        "**转发的聊天记录（3 条）**",
        "> **张三** 11-29 09:00：先说一句",
        "> **李四** 09:05：转发的聊天记录（2 条，11-28）",
        "> > **赵六** 08:00：里面那段",
        "> > **钱七**：[里面又转发的聊天记录，套得太深，没有展开]",
        ">",
        "> **王五** 09:10：[转发的聊天记录，读不出来]",
      ].join("\n"),
    );
  });

  it("超过条数上限：列满上限，写明还有几条没列；超过字数上限同理；注明图片没下载", () => {
    const many = Array.from({ length: FORWARD_LIMITS.items + 7 }, (_, index) =>
      entry(String(index), "张三", at(10, 0), `第 ${index} 条`),
    );
    const text = renderForward(many, "zh-CN", { now: NOW, filesSkipped: true });
    expect(text.split("\n").filter((line) => line.startsWith("> **")).length).toBe(
      FORWARD_LIMITS.items,
    );
    expect(text).toContain("（还有 7 条没列出：一次最多列 100 条）");
    expect(text).toContain("（聊天记录里的图片、文件飞书不让机器人下载，上面只写了占位）");
    const long = Array.from({ length: 20 }, (_, index) =>
      entry(String(index), "张三", at(10, 0), "字".repeat(3000)),
    );
    const clipped = renderForward(long, "zh-CN", { now: NOW });
    expect(clipped).toMatch(/（还有 \d+ 条没列出：聊天记录太长）/);
    expect(clipped.length).toBeLessThan(FORWARD_LIMITS.totalChars + 3000);
  });

  it("英文连接按英文写", () => {
    expect(renderForward([entry("1", "Ann", at(10, 0), "hi")], "en", { now: NOW })).toBe(
      "**Forwarded chat history (1 message, 11-30)**\n> **Ann** 10:00：hi",
    );
  });

  it("发送人：房间里认得的用房间名，其次飞书名字，机器人写「机器人」，认不出的按顺序写「某人」，不露出 open_id", () => {
    const names = new SenderNames("zh-CN", (id) => (id === "ou_owner" ? "rd" : undefined));
    expect(names.of({ sender: { id: "ou_owner", id_type: "open_id", sender_name: "汪某" } })).toBe(
      "rd",
    );
    expect(names.of({ sender: { id: "ou_a", id_type: "open_id", sender_name: "张三" } })).toBe(
      "张三",
    );
    expect(names.of({ sender: { id: "cli_x", id_type: "app_id", sender_type: "app" } })).toBe(
      "机器人",
    );
    expect(names.of({ sender: { id: "ou_b", id_type: "open_id" } })).toBe("某人");
    expect(names.of({ sender: { id: "ou_c", id_type: "open_id" } })).toBe("某人 2");
    expect(names.of({ sender: { id: "ou_b", id_type: "open_id" } })).toBe("某人");
  });
});
