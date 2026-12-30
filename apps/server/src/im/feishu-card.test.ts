import { describe, expect, it } from "vitest";
import {
  cardTitle,
  countCardElements,
  escapeCardMarkdown,
  FEISHU_CARD_MAX_BYTES,
  FEISHU_CARD_MAX_ELEMENTS,
  FEISHU_IMAGES_VISIBLE,
  FEISHU_OVERFLOW_MAX_OPTIONS,
  FEISHU_SELECT_MAX_OPTIONS,
  renderFeishuCard,
  renderFeishuCardInfo,
  splitLongBody,
  textWidth,
} from "./feishu-card.js";
import { normalizeCardAction } from "./feishu.js";
import { redactRichForGroup } from "./im-groups.js";
import { imLocaleOf, imText } from "./im-texts.js";
import type { ImRich, ImRichImage } from "./types.js";

const question: ImRich = {
  title: "helper 想问你",
  tone: "question",
  body: "通知谁？",
  options: [
    { key: "A", label: "测试" },
    { key: "B", label: "产品" },
  ],
  summary: "helper：通知谁？",
};
const flatten = (elements: any[]): any[] =>
  elements.flatMap((item) => [
    item,
    ...flatten(item.elements ?? []),
    ...flatten((item.columns ?? []).flatMap((column: any) => column.elements ?? [])),
  ]);
/** 卡片里所有可点的回调按钮：[文字, 类型, 回传的 do] */
const buttonsOf = (card: any) =>
  flatten(card.body.elements)
    .filter((item) => item.tag === "button" && item.behaviors?.[0]?.type === "callback")
    .map((item) => [item.text.content, item.type, item.behaviors[0].value.do]);
const overflowOf = (card: any) =>
  flatten(card.body.elements).filter((item) => item.tag === "overflow");
const fits = (card: unknown) => {
  expect(countCardElements(card)).toBeLessThanOrEqual(FEISHU_CARD_MAX_ELEMENTS);
  expect(Buffer.byteLength(JSON.stringify(card))).toBeLessThanOrEqual(FEISHU_CARD_MAX_BYTES);
};

describe("飞书卡片", () => {
  it("问题卡片：紫色标题与状态标签、选项是只读的描边框，最底下一行是作答提示和「网页」", () => {
    const card = renderFeishuCard({
      title: "helper 想问你",
      room: "general",
      subtitle: "#12",
      tone: "question",
      tag: "单选",
      body: "发到哪个环境？",
      options: [
        { key: "A", label: "测试环境" },
        { key: "B", label: "正式环境" },
      ],
      note: "回复这张卡片作答",
      link: { label: "在网页查看 #12", url: "http://hive.test/?room=general" },
      summary: "helper：发到哪个环境？",
    }) as any;
    expect(card.schema).toBe("2.0");
    expect(card.config.summary.content).toBe("helper：发到哪个环境？");
    // 标题不带房间，房间挪到副标题最前；全局字号、间距
    expect(card.header).toMatchObject({
      title: { content: "helper 想问你" },
      subtitle: { content: "general · #12" },
      template: "violet",
      text_tag_list: [{ text: { content: "单选" }, color: "violet" }],
      padding: "12px 16px 12px 16px",
    });
    expect(card.config.style.text_size.normal_v2).toEqual({
      default: "normal",
      pc: "normal",
      mobile: "heading",
    });
    expect(card.body).toMatchObject({ padding: "14px 16px 12px 16px", vertical_spacing: "12px" });
    const elements = card.body.elements as any[];
    expect(elements[0]).toEqual({
      tag: "markdown",
      content: "发到哪个环境？",
      text_size: "normal_v2",
    });
    // 没开回调（没有 choice）：同样的框，但不带回调、点不了
    expect(
      elements.slice(1, 3).map((item: any) => [item.tag, item.behaviors, item.elements[0].content]),
    ).toEqual([
      ["interactive_container", undefined, "<font color='violet'>**A**</font>　测试环境"],
      ["interactive_container", undefined, "<font color='violet'>**B**</font>　正式环境"],
    ]);
    expect(elements[1]).toMatchObject({
      has_border: true,
      border_color: "grey",
      corner_radius: "8px",
    });
    const footer = elements.at(-1);
    expect(footer.columns[0].elements[0].content).toBe(
      "<font color='grey'>回复这张卡片作答</font>",
    );
    expect(footer.columns[1].elements[0]).toMatchObject({
      tag: "button",
      text: { content: "网页" },
      type: "text",
      icon: { token: "link-copy_outlined" },
      behaviors: [{ type: "open_url", default_url: "http://hive.test/?room=general" }],
    });
    expect(buttonsOf(card)).toEqual([]);
    // 卡片 JSON 要能序列化发送
    expect(() => JSON.stringify(card)).not.toThrow();
  });

  it("正文里的尖括号转义，代码块和引用语法保持原样", () => {
    expect(escapeCardMarkdown("用 <at id=all> 和 Map<K, V>")).toBe(
      "用 &#60;at id=all&#62; 和 Map&#60;K, V&#62;",
    );
    expect(escapeCardMarkdown("> 引用\n`a<b>`\n```ts\nconst x: Array<T> = [];\n```")).toBe(
      "> 引用\n`a<b>`\n```ts\nconst x: Array<T> = [];\n```",
    );
  });

  it("长房名后仍能看见子会话名，未带子会话的标题仍按原长度显示", () => {
    const name = "开发".repeat(32);
    const room = `${name} › 语音输入`;
    const card = renderFeishuCard({ ...question, room, subtitle: "#23" }) as any;
    expect(card.header.subtitle.content).toContain("… › 语音输入 · #23");
    expect(cardTitle({ ...question, room })).toContain("… › 语音输入｜helper 想问你");
    expect(cardTitle({ ...question, room: name })).toBe(`${name.slice(0, 23)}…｜helper 想问你`);
    const reply = renderFeishuCard({
      title: "收到",
      tone: "reply",
      summary: "收到",
      room,
      source: { roomId: "test", sessionId: "test-session" },
      sender: { name: "helper", meta: `${"开发".repeat(50)} › 语音输入 · #23` },
    });
    expect(JSON.stringify(reply)).toContain("… › 语音输入");
    const emoji = cardTitle({ ...question, room: `${"🌏".repeat(32)} › 语音输入` });
    expect(emoji).toBe(`${"🌏".repeat(19)}… › 语音输入｜helper 想问你`);
  });

  it("合并推送每条一节，没有正文时也不会发出空卡片", () => {
    const digest = renderFeishuCard({
      title: "2 条新消息",
      tone: "digest",
      sections: [
        { title: "a 的回复", subtitle: "general · #1", body: "一" },
        { title: "b 的回复", body: "二" },
      ],
      summary: "a：一；b：二",
    }) as any;
    expect(digest.header.template).toBe("grey");
    expect(digest.body.elements.map((item: any) => item.tag)).toEqual([
      "markdown",
      "markdown",
      "hr",
      "markdown",
      "markdown",
    ]);
    const empty = renderFeishuCard({ title: "x", tone: "reply", summary: "x" }) as any;
    expect(empty.body.elements).toHaveLength(1);
    expect(empty.body.elements[0].content).toBe("x");
  });

  it("只有一句话的卡片：不画标题栏，整句放进正文，没有「（无内容）」", () => {
    const samples: Record<"zh-CN" | "en", string[]> = {
      "zh-CN": [
        imText(imLocaleOf("zh-CN"), "im.group.unbound", { room: "DDD" }),
        "这是一句超过八十个字的单行提示卡片测试文案，用来确认只有标题没有正文时不会画标题栏也不会把整句话截断到八十个字，更不会在卡片正文里补出无内容占位。",
      ],
      en: [
        imText(imLocaleOf("en"), "im.group.unbound", { room: "DDD" }),
        "This is a single-line notice card longer than eighty characters to verify that it renders in the body without a header, without truncation, and without an empty placeholder.",
      ],
    };
    for (const locale of ["zh-CN", "en"] as const) {
      for (const text of samples[locale]) {
        // 标题、预览都是这句，别的什么都没有
        const card = renderFeishuCard({
          title: text,
          tone: "digest",
          summary: text,
          locale,
        }) as any;
        expect(card.header).toBeUndefined();
        // 整句都在，不像标题栏那样截到 80 个字
        expect(card.body.elements).toEqual([
          expect.objectContaining({ tag: "markdown", content: escapeCardMarkdown(text) }),
        ]);
        expect(JSON.stringify(card)).not.toContain("（无内容）");
        expect(JSON.stringify(card)).not.toContain("(empty)");
      }
    }
    // 带状态标签、副标题的一句话：标签跟在句子后面，副标题是下面一行灰字
    const tagged = renderFeishuCard({
      title: "已解绑",
      subtitle: "general",
      tag: "已处理",
      tone: "digest",
      summary: "已解绑",
    }) as any;
    expect(tagged.header).toBeUndefined();
    expect(tagged.body.elements.map((item: any) => item.content)).toEqual([
      "已解绑 <text_tag color='neutral'>已处理</text_tag>",
      "<font color='grey'>general</font>",
    ]);
  });

  it("已移到下方：标题栏变灰、标签写明，选项和按钮都收掉；之后处理完照常显示结论", () => {
    const moved = renderFeishuCard({
      ...question,
      choice: { multiple: false },
      actions: [{ label: "重试", value: { do: "retry" } }],
      footer: "当前发给 helper",
      moved: { text: "已移到下方 ↓" },
    }) as any;
    const all = flatten(moved.body.elements);
    expect(all.some((item) => ["form", "button", "checker", "input"].includes(item.tag))).toBe(
      false,
    );
    expect(JSON.stringify(moved)).not.toContain("当前发给 helper");
    // 还没处理完：灰色，图标不换成打勾
    expect(moved.header).toMatchObject({
      template: "grey",
      icon: { token: "todo_colorful" },
      text_tag_list: [{ text: { content: "已移到下方 ↓" } }],
    });
    const answered = renderFeishuCard({
      ...question,
      moved: { text: "已移到下方 ↓" },
      resolved: { text: "已回答", ok: true },
    }) as any;
    expect(answered.header).toMatchObject({
      template: "green",
      text_tag_list: [{ text: { content: "已回答" } }],
    });
  });

  it("底部「还有 N 件等你处理」：分隔线下一行小字配「放到下面」；没开回调时只有字；处理完的卡片和群里不显示", () => {
    const rich: ImRich = {
      title: "rd-claude 的回复",
      tone: "reply",
      body: "好了",
      footer: "当前发给 rd-claude",
      pending: {
        text: "还有 2 件等你处理",
        action: { label: "放到下面", value: { do: "resurface" } },
        link: { label: "去网页看", url: "https://hive.test/#build?login=t1" },
      },
      summary: "rd-claude：好了",
    };
    const card = renderFeishuCard(rich) as any;
    const elements = card.body.elements;
    // 放在最底下（脚注那行之后），前面一条分隔线
    expect(elements.at(-2).tag).toBe("hr");
    const row = elements.at(-1);
    expect(row.tag).toBe("column_set");
    expect(JSON.stringify(row.columns[0])).toContain("还有 2 件等你处理");
    expect(JSON.stringify(row.columns[0])).toContain(
      "[去网页看](https://hive.test/#build?login=t1)",
    );
    expect(buttonsOf(card)).toEqual([["放到下面", "default", "resurface"]]);
    expect(row.columns[1].elements[0].behaviors[0].value).toEqual({ hive: "1", do: "resurface" });
    fits(card);

    const textOnly = renderFeishuCard({
      ...rich,
      pending: { text: "还有 2 件等你处理，发「待处理」放到下面" },
    }) as any;
    expect(buttonsOf(textOnly)).toEqual([]);
    expect(textOnly.body.elements.at(-1).content).toContain("发「待处理」放到下面");

    const done = renderFeishuCard({ ...rich, resolved: { text: "已处理", ok: true } }) as any;
    expect(JSON.stringify(done)).not.toContain("等你处理");
    expect(redactRichForGroup(rich).pending).toBeUndefined();
  });

  it("私聊选择卡末尾并排放会话名和新建按钮，群聊和处理完的卡片没有表单", () => {
    const rich: ImRich = {
      title: "切换会话",
      tone: "reply",
      picker: true,
      actions: [{ label: "主对话", value: { do: "session", session: "main" } }],
      more: {
        placeholder: "更多会话",
        actions: [{ label: "语音输入", value: { do: "session", session: "voice" } }],
      },
      sessionForm: { roomId: "build" },
      summary: "切换会话",
    };
    for (const locale of ["zh-CN", "en"] as const) {
      const card = renderFeishuCard({ ...rich, locale }) as any;
      expect(card.body.elements.at(-2).tag).toBe("select_static");
      const form = card.body.elements.at(-1);
      expect(form).toMatchObject({ tag: "form", name: "session_form" });
      expect(form.elements[0].columns.map((column: any) => column.elements[0])).toMatchObject([
        {
          tag: "input",
          name: "session_title",
          max_length: 80,
          placeholder: { content: locale === "zh-CN" ? "输入子会话名称" : "Enter a session name" },
        },
        {
          tag: "button",
          name: "session_submit",
          form_action_type: "submit",
          text: { content: locale === "zh-CN" ? "新建子会话" : "New session" },
        },
      ]);
      expect(JSON.stringify(form)).not.toContain("build");
      fits(card);
    }
    for (const inactive of [
      redactRichForGroup(rich),
      { ...rich, resolved: { text: "已切换", ok: true } },
      { ...rich, moved: { text: "已移动" } },
    ]) {
      expect(JSON.stringify(renderFeishuCard(inactive))).not.toContain("session_form");
    }
  });

  it("单选：每个选项一行可点的描边框，另有「其它」输入框和提交并排", () => {
    const card = renderFeishuCard({ ...question, choice: { multiple: false } }) as any;
    const boxes = card.body.elements.filter((item: any) => item.tag === "interactive_container");
    expect(boxes.map((item: any) => [item.elements[0].content, item.behaviors[0].value])).toEqual([
      ["<font color='violet'>**A**</font>　测试", { hive: "1", do: "answer", key: "A" }],
      ["<font color='violet'>**B**</font>　产品", { hive: "1", do: "answer", key: "B" }],
    ]);
    expect(boxes[0]).toMatchObject({ padding: "9px 12px 9px 12px", border_color: "grey" });
    const form = card.body.elements.find((item: any) => item.tag === "form");
    // 表单自己的横排在飞书里不生效：输入框和提交放在一个分栏里
    const row = form.elements[0];
    expect(row.tag).toBe("column_set");
    expect(row.columns.map((column: any) => [column.width, column.elements[0].tag])).toEqual([
      ["weighted", "input"],
      ["auto", "button"],
    ]);
    expect(row.columns[1].elements[0]).toMatchObject({
      form_action_type: "submit",
      type: "primary_filled",
    });
  });

  it("多选：表单里的勾选框加「其它」，提交一次带回全部；已回答后去掉所有控件并标出选中项", () => {
    const card = renderFeishuCard({ ...question, choice: { multiple: true } }) as any;
    const form = card.body.elements.find((item: any) => item.tag === "form");
    expect(flatten(form.elements).map((item: any) => item.name ?? item.tag)).toEqual([
      "opt_A",
      "opt_B",
      "column_set",
      "other",
      "answer_submit",
    ]);
    const answered = renderFeishuCard({
      ...question,
      choice: { multiple: true },
      selected: ["B"],
      resolved: { text: "已回答", ok: true },
    }) as any;
    const all = flatten(answered.body.elements);
    expect(all.some((item) => ["form", "button", "checker", "input"].includes(item.tag))).toBe(
      false,
    );
    expect(answered.header).toMatchObject({
      template: "green",
      icon: { token: "succeed_filled" },
      text_tag_list: [{ text: { content: "已回答" } }],
    });
    // 答完：同样的框只读，选中的绿边、「✓ B」
    const boxes = answered.body.elements.filter(
      (item: any) => item.tag === "interactive_container",
    );
    expect(boxes.map((item: any) => [item.border_color, item.behaviors])).toEqual([
      ["grey", undefined],
      ["green", undefined],
    ]);
    expect(boxes[1].elements[0].content).toBe("<font color='green'>**✓ B**</font>　产品");
  });

  it("卡片里固定的字按连接的语言画：提交按钮、其它答案、附件标题、空卡片", () => {
    const card = renderFeishuCard({
      ...question,
      choice: { multiple: true },
      attachments: [{ name: "a.png", size: "1 KB" }],
      locale: "en",
    }) as any;
    const text = JSON.stringify(card);
    expect(text).toContain("Other answer");
    expect(text).toContain('"Submit"');
    expect(text).toContain("**Attachments: 1**");
    expect(text).not.toContain("提交");
    // 连标题都没有的卡片才写「（无内容）」
    const empty = renderFeishuCard({ title: "", tone: "reply", summary: "x", locale: "en" });
    expect(JSON.stringify(empty)).toContain("(empty)");
  });

  it("操作按钮、进度步骤；回调只认我们自己的按钮和表单", () => {
    const card = renderFeishuCard({
      title: "helper 处理失败",
      tone: "danger",
      steps: [
        { label: "helper", state: "running", detail: "执行命令" },
        { label: "codex", state: "done" },
      ],
      actions: [
        { label: "重试", value: { do: "retry" }, style: "primary" },
        { label: "忽略", value: { do: "dismiss" } },
      ],
      summary: "x",
    }) as any;
    expect(card.body.elements[0].content).toBe(
      "🔄 **helper**\u3000<font color='grey'>执行命令</font>\n✅ **codex**",
    );
    // 紧凑的小按钮横排一行
    const buttons = card.body.elements[1].columns.map((column: any) => column.elements[0]);
    expect(buttons.map((item: any) => [item.type, item.size, item.behaviors[0].value.do])).toEqual([
      ["primary_filled", "small", "retry"],
      ["default", "small", "dismiss"],
    ]);
    expect(card.body.elements[1]).toMatchObject({ tag: "column_set", flex_mode: "flow" });
    expect(
      normalizeCardAction({
        context: { open_message_id: "om_1", open_chat_id: "oc_1" },
        operator: { open_id: "ou_1" },
        action: { value: { hive: "1", do: "retry" }, tag: "button" },
      }),
    ).toEqual({
      externalId: "om_1",
      chatId: "oc_1",
      operatorId: "ou_1",
      value: { hive: "1", do: "retry" },
    });
    expect(
      normalizeCardAction({
        context: { open_message_id: "om_1", open_chat_id: "oc_1" },
        operator: { open_id: "ou_1" },
        action: { value: { other: "x" }, tag: "button" },
      }),
    ).toBeUndefined();
    expect(
      normalizeCardAction({
        context: { open_message_id: "om_1", open_chat_id: "oc_1" },
        operator: { open_id: "ou_1" },
        action: { tag: "button", name: "answer_submit", form_value: { opt_A: true } },
      }),
    ).toMatchObject({ value: { do: "answer_form" }, form: { opt_A: true } });
  });

  it("主操作最多 3 个紧凑按钮横排，其余和次要操作收进行末的「…」", () => {
    const card = renderFeishuCard({
      title: "rd-claude 的回复",
      room: "z-code",
      subtitle: "#12 · 10:30",
      tone: "reply",
      body: "好了",
      actions: [
        { label: "继续问它", value: { do: "follow", agent: "rd-claude" }, style: "primary" },
        { label: "切到 #Dev 继续", value: { do: "goto", room: "dev" } },
      ],
      menu: [
        { label: "切换对象", value: { do: "to" } },
        { label: "切换房间", value: { do: "room" } },
        { label: "菜单", value: { do: "menu" } },
      ],
      footer: "直接打字会发给 rd-claude",
      link: { label: "网页查看", url: "http://hive.test/?login=x#z-code" },
      summary: "x",
    }) as any;
    // 标题不再带「房间｜」，房间挪到副标题最前
    expect(card.header.title.content).toBe("rd-claude 的回复");
    expect(card.header.subtitle.content).toBe("z-code · #12 · 10:30");
    const elements = card.body.elements as any[];
    // 一行：两个按钮加「…」
    const rows = elements.filter((item) => item.tag === "column_set");
    expect(rows).toHaveLength(1);
    expect(rows[0].columns.map((column: any) => column.elements[0].tag)).toEqual([
      "button",
      "button",
      "overflow",
    ]);
    expect(buttonsOf(card)).toEqual([
      ["继续问它", "primary_filled", "follow"],
      ["切到 #Dev 继续", "default", "goto"],
    ]);
    const [menu] = overflowOf(card);
    expect(menu.behaviors).toEqual([{ type: "callback", value: { hive: "1", do: "more" } }]);
    expect(
      menu.options.map((option: any) => [option.text.content, JSON.parse(option.value)]),
    ).toEqual([
      ["切换对象", { do: "to" }],
      ["切换房间", { do: "room" }],
      ["菜单", { do: "menu" }],
    ]);
    // 最底下一行淡字：当前发给谁 · 网页链接（不再是一个占满一行的按钮）
    expect(elements.at(-1)).toEqual({
      tag: "markdown",
      content:
        "<font color='grey'>直接打字会发给 rd-claude</font><font color='grey'> · </font>[网页查看](http://hive.test/?login=x#z-code)",
      text_size: "notation",
    });

    // 没分组的老卡片（库里存着的旧版本）：前 3 个是按钮，其余自动收进「…」
    const legacy = renderFeishuCard({
      title: "控制面板",
      tone: "reply",
      actions: ["选对话对象", "切换房间", "谁在忙", "推送档位", "使用说明"].map((label) => ({
        label,
        value: { do: label },
      })),
      summary: "x",
    }) as any;
    expect(buttonsOf(legacy).map(([label]) => label)).toEqual(["选对话对象", "切换房间", "谁在忙"]);
    expect(overflowOf(legacy)[0].options.map((option: any) => option.text.content)).toEqual([
      "推送档位",
      "使用说明",
    ]);
    // 「…」里的项也有上限
    const crowded = renderFeishuCard({
      title: "x",
      tone: "reply",
      menu: Array.from({ length: 30 }, (_, index) => ({
        label: `项 ${index}`,
        value: { do: "x" },
      })),
      summary: "x",
    }) as any;
    expect(overflowOf(crowded)[0].options).toHaveLength(FEISHU_OVERFLOW_MAX_OPTIONS);
  });

  it("房间消息：不画标题栏，第一行是圆形头像、名字和标签、灰字「房间 · 序号 · 时间」；底部一行是当前对象、继续问它、网页和「…」", () => {
    const rich: ImRich = {
      title: "rd-claude 的进度",
      room: "build",
      subtitle: "#12 · 10:30",
      tone: "reply",
      tag: "进度",
      sender: {
        name: "rd-claude",
        avatar: "claude",
        avatarKey: "img_avatar",
        meta: "build · #12 · 10:30",
        tags: [{ text: "进度", color: "blue" }],
      },
      body: "好了",
      actions: [
        { label: "继续问它", value: { do: "follow", agent: "rd-claude" }, style: "primary" },
        { label: "切到 #Dev 继续", value: { do: "goto", room: "dev" } },
      ],
      menu: [{ label: "切换对象", value: { do: "to" } }],
      footer: "直接打字会发给 rd-claude",
      link: { label: "网页查看", url: "http://hive.test/#build" },
      otherRoom: { id: "dev", name: "Dev" },
      summary: "x",
    };
    const card = renderFeishuCard(rich) as any;
    expect(card.header).toBeUndefined();
    const [head, body, hr, footer] = card.body.elements;
    expect(head.columns[0].elements[0]).toEqual({
      tag: "img",
      img_key: "img_avatar",
      size: "32px 32px",
      corner_radius: "50%",
      scale_type: "crop_center",
      preview: false,
    });
    // 其它房间：名字后面再挂一个橙色「#房间」
    expect(head.columns[1].elements.map((item: any) => item.content)).toEqual([
      "**rd-claude** <text_tag color='blue'>进度</text_tag> <text_tag color='orange'>#Dev</text_tag>",
      "<font color='grey'>build · #12 · 10:30</font>",
    ]);
    expect(body).toEqual({ tag: "markdown", content: "好了", text_size: "normal_v2" });
    expect(hr).toEqual({ tag: "hr" });
    expect(footer.columns.map((column: any) => column.width)).toEqual([
      "weighted",
      "auto",
      "auto",
      "auto",
    ]);
    expect(footer.columns[0].elements[0].content).toBe(
      "<font color='grey'>直接打字会发给 rd-claude</font>",
    );
    expect(footer.columns[1].elements[0]).toMatchObject({
      text: { content: "继续问它" },
      type: "primary_text",
      icon: { token: "reply-cn_outlined" },
    });
    expect(footer.columns[2].elements[0]).toMatchObject({
      text: { content: "网页" },
      behaviors: [{ type: "open_url", default_url: "http://hive.test/#build" }],
    });
    // 别的操作（切到别的房间）收进「…」，排在次要操作前面
    expect(footer.columns[3].elements[0].options.map((option: any) => option.text.content)).toEqual(
      ["切到 #Dev 继续", "切换对象"],
    );

    // 头像没传上去：不放头像列
    const noAvatar = structuredClone(rich);
    delete noAvatar.sender!.avatarKey;
    const plainCard = renderFeishuCard(noAvatar) as any;
    expect(plainCard.body.elements[0].columns).toHaveLength(1);
    // 没开卡片回调（没有当前对象和按钮）：底部退回一行网页链接
    const noCallbackRich = structuredClone(rich);
    delete noCallbackRich.actions;
    delete noCallbackRich.menu;
    delete noCallbackRich.footer;
    const noCallbacks = renderFeishuCard(noCallbackRich) as any;
    expect(noCallbacks.body.elements.at(-1)).toEqual({
      tag: "markdown",
      content: "[网页查看](http://hive.test/#build)",
      text_size: "notation",
    });
  });

  it("提醒卡片：保留彩色标题栏；任务原文在灰底块、原因是两列字段；操作行是带图标的小按钮，右边「到网页处理」，灰字说明在最下", () => {
    const rich: ImRich = {
      title: "helper 处理失败",
      room: "build",
      subtitle: "#12 · 10:30",
      tone: "danger",
      tag: "失败",
      quote: { label: "任务", text: "@helper 再跑一次" },
      fields: [
        { label: "原因", value: "退出码 1" },
        { label: "交给", value: "helper" },
        { label: "发起人", value: "rd" },
      ],
      actions: [
        { label: "重试", value: { do: "retry" }, style: "primary", icon: "replace_outlined" },
      ],
      link: { label: "到网页处理", url: "http://hive.test/#build" },
      note: "重试会把原任务再派一次",
      summary: "x",
    };
    const card = renderFeishuCard(rich) as any;
    expect(card.header).toMatchObject({
      title: { content: "helper 处理失败" },
      subtitle: { content: "build · #12 · 10:30" },
      template: "red",
      icon: { token: "warning-hollow_filled" },
      padding: "12px 16px 12px 16px",
    });
    expect(card.config.style.text_size.normal_v2).toEqual({
      default: "normal",
      pc: "normal",
      mobile: "heading",
    });
    expect(card.body).toMatchObject({ padding: "14px 16px 12px 16px", vertical_spacing: "12px" });
    const [quote, fieldsA, fieldsB, row, note] = card.body.elements;
    // 灰底圆角块不带 behaviors：只是底色，点不了
    expect(quote).toMatchObject({
      tag: "interactive_container",
      background_style: "grey-50",
      corner_radius: "8px",
    });
    expect(quote.behaviors).toBeUndefined();
    expect(quote.elements.map((item: any) => item.content)).toEqual([
      "<font color='grey'>任务</font>",
      "@helper 再跑一次",
    ]);
    // 两个字段一行，第三个另起一行
    expect(fieldsA.columns.map((column: any) => column.elements[1].content)).toEqual([
      "退出码 1",
      "helper",
    ]);
    expect(fieldsA.columns[0].elements[0]).toMatchObject({ text_size: "notation" });
    expect(fieldsB.columns).toHaveLength(1);
    expect(row.columns[0].elements[0]).toMatchObject({
      text: { content: "重试" },
      type: "primary_filled",
      size: "small",
      icon: { token: "replace_outlined" },
    });
    expect(row.columns[1]).toMatchObject({ width: "weighted", weight: 1 });
    expect(row.columns[2].elements[0]).toMatchObject({
      text: { content: "到网页处理" },
      type: "text",
      behaviors: [{ type: "open_url", default_url: "http://hive.test/#build" }],
    });
    expect(note).toMatchObject({ text_size: "notation" });
    expect(note.content).toContain("重试会把原任务再派一次");
    expect(card.body.elements).toHaveLength(5);

    // 访客待批准：要做的事（afterFields）排在「谁发的 / 交给」后面
    const guest = renderFeishuCard({
      ...rich,
      quote: { label: "要做的事", text: "帮我看下", afterFields: true },
    }) as any;
    expect(guest.body.elements.map((item: any) => item.tag)).toEqual([
      "column_set",
      "column_set",
      "interactive_container",
      "column_set",
      "markdown",
    ]);

    // 按钮多到一行放不下：退回普通的按钮排法，网页链接回到最底下一行
    const crowded = renderFeishuCard({
      ...rich,
      actions: [
        { label: "批准并且派给它", value: { do: "approve" }, icon: "succeed_filled" },
        { label: "拒绝这条消息", value: { do: "reject" }, style: "danger", icon: "close_outlined" },
        { label: "以后都允许他", value: { do: "trust" } },
      ],
    }) as any;
    const tail = crowded.body.elements.at(-1);
    expect(tail).toMatchObject({ tag: "markdown", text_size: "notation" });
    expect(tail.content).toContain("[到网页处理](http://hive.test/#build)");
    expect(buttonsOf(crowded).map(([label]) => label)).toEqual([
      "批准并且派给它",
      "拒绝这条消息",
      "以后都允许他",
    ]);
  });

  it("合并推送（每条都有发送者）：不画标题栏，第一行「N 条新消息」和右边的时间范围；每条小头像、名字和「继续问它」，正文缩进", () => {
    const section = (index: number, avatarKey?: string) => ({
      title: `agent-${index} 的回复`,
      sender: {
        name: `agent-${index}`,
        ...(avatarKey ? { avatarKey } : {}),
        meta: `#${index} · 10:3${index}`,
      },
      body: `第 ${index} 条`,
      menu: [{ label: "继续问它", value: { do: "follow", agent: `agent-${index}` } }],
    });
    const rich: ImRich = {
      title: "2 条新消息",
      room: "build",
      subtitle: "10:31 – 10:32",
      tone: "digest",
      sections: [section(1, "img_a"), section(2)],
      footer: "直接打字会发给 agent-2",
      menu: [{ label: "菜单", value: { do: "menu" } }],
      link: { label: "网页查看", url: "http://hive.test/#build" },
      summary: "x",
    };
    const card = renderFeishuCard(rich) as any;
    expect(card.header).toBeUndefined();
    const [heading, hr, first, firstBody, second, secondBody, footHr, foot] = card.body.elements;
    expect(heading.columns[0].elements[0]).toMatchObject({
      content: "**2 条新消息**",
      text_size: "heading",
    });
    expect(heading.columns[1].elements[0].content).toBe(
      "<font color='grey'>build · 10:31 – 10:32</font>",
    );
    expect(hr.tag).toBe("hr");
    // 有头像：20px 头像列，正文缩进 28px 和名字对齐；没头像就不缩进
    expect(first.columns[0].elements[0]).toMatchObject({ tag: "img", img_key: "img_a" });
    expect(first.columns[1].elements[0].content).toContain("**agent-1**");
    expect(first.columns[2].elements[0]).toMatchObject({
      text: { content: "继续问它" },
      type: "primary_text",
      icon: { token: "reply-cn_outlined" },
    });
    expect(firstBody).toMatchObject({ content: "第 1 条", margin: "0px 0px 0px 28px" });
    expect(second.columns).toHaveLength(2);
    expect(secondBody.margin).toBeUndefined();
    expect(footHr.tag).toBe("hr");
    expect(foot.columns[0].elements[0].content).toContain("直接打字会发给 agent-2");
    expect(foot.columns[1].elements[0]).toMatchObject({
      text: { content: "网页查看" },
      behaviors: [{ type: "open_url", default_url: "http://hive.test/#build" }],
    });
    expect(foot.columns[2].elements[0].tag).toBe("overflow");

    // 条数再多也不超飞书上限
    for (const total of [30, 120]) {
      const many = renderFeishuCard({
        ...rich,
        title: `${total} 条新消息`,
        sections: Array.from({ length: total }, (_, index) => section(index, "img_a")),
      });
      fits(many);
      expect((many as any).header).toBeUndefined();
      expect(JSON.stringify(many)).toContain(`agent-${total - 1}`);
    }
  });

  it("英文连接：标签、按钮和固定的字都是英文", () => {
    const card = renderFeishuCard({
      title: "helper replied",
      room: "build",
      subtitle: "#3 · 10:30",
      tone: "mention",
      sender: {
        name: "helper",
        meta: "build · #3 · 10:30",
        tags: [{ text: "@you", color: "wathet" }],
      },
      body: "done",
      actions: [{ label: "Ask again", value: { do: "follow", agent: "helper" } }],
      link: { label: "View on web", url: "http://hive.test/#build" },
      locale: "en",
      summary: "x",
    }) as any;
    const json = JSON.stringify(card);
    expect(json).toContain("<text_tag color='wathet'>@you</text_tag>");
    expect(card.body.elements.at(-1).columns.at(-1).elements[0].text.content).toBe("Web");
    const asked = renderFeishuCard({ ...question, choice: { multiple: false }, locale: "en" });
    expect(JSON.stringify(asked)).toContain("Other answer");
  });

  it("一组选项（房间、对象、档位）全部铺成小按钮，按宽度分行，窄屏再自动换行", () => {
    const card = renderFeishuCard({
      title: "选择对话对象",
      tone: "reply",
      picker: true,
      actions: [
        { label: "rd-claude", value: { do: "target", agent: "rd-claude" }, style: "primary" },
        ...["rd-claude2 · 忙碌", "rd-claude3", "rd-codex · 离线", "rd-kimi", "glm-5"].map(
          (label) => ({ label, value: { do: "target", agent: label } }),
        ),
        { label: "不指定", value: { do: "target", agent: "" } },
      ],
      summary: "x",
    }) as any;
    const rows = (card.body.elements as any[]).filter((item) => item.tag === "column_set");
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.every((row) => row.flex_mode === "flow")).toBe(true);
    // 选项不收进「…」，都看得见；只有当前项是实心
    expect(overflowOf(card)).toHaveLength(0);
    expect(buttonsOf(card).map(([, type]) => type)).toEqual([
      "primary_filled",
      "default",
      "default",
      "default",
      "default",
      "default",
      "default",
    ]);
    expect(rows.map((row) => row.columns.length).reduce((a, b) => a + b)).toBe(7);
    // 每行按手机卡片宽度装（真机上分栏放不下时会截字，不会自己换行）
    const rowWidth = (row: any) =>
      row.columns
        .map((column: any) => textWidth(column.elements[0].text.content) + 26)
        .reduce((a: number, b: number) => a + b + 8);
    expect(Math.max(...rows.map(rowWidth))).toBeLessThanOrEqual(320);
  });

  it("这张卡片就是为了打开网页时，链接是主按钮", () => {
    const card = renderFeishuCard({
      title: "在网页上打开 Hive",
      tone: "reply",
      body: "点下面的按钮",
      link: { label: "在网页打开", url: "http://hive.test/", button: true },
      summary: "x",
    }) as any;
    const all = flatten(card.body.elements);
    expect(all.find((item) => item.tag === "button")).toMatchObject({
      type: "primary_filled",
      size: "small",
      behaviors: [{ type: "open_url", default_url: "http://hive.test/" }],
    });
    expect(JSON.stringify(card)).not.toContain("](http");
  });

  it("处理完的卡片：按钮、「…」、下拉框和「当前发给谁」都去掉，换成一行结论和「网页查看」", () => {
    const card = renderFeishuCard({
      title: "helper 处理失败",
      tone: "danger",
      actions: [{ label: "重试", value: { do: "retry" } }],
      menu: [{ label: "菜单", value: { do: "menu" } }],
      more: { placeholder: "更多", actions: [{ label: "x", value: { do: "x" } }] },
      footer: "直接打字会发给 helper",
      note: "rd 在飞书上点了重试",
      link: { label: "到网页处理 #3", url: "http://hive.test/" },
      resolved: { text: "已重试", ok: true },
      summary: "x",
    }) as any;
    expect(card.header.template).toBe("green");
    const all = flatten(card.body.elements);
    expect(buttonsOf(card)).toEqual([]);
    expect(all.some((item) => ["overflow", "select_static"].includes(item.tag))).toBe(false);
    expect(JSON.stringify(card)).not.toContain("直接打字");
    // 按钮那行换成：分隔线 + 一行 [绿色打勾的结论和说明][网页查看]
    const [hr, row] = card.body.elements;
    expect(hr).toEqual({ tag: "hr" });
    expect(row.columns[0].elements[0]).toEqual({
      tag: "markdown",
      content: "<font color='green'>已重试</font>　<font color='grey'>rd 在飞书上点了重试</font>",
      text_size: "normal_v2",
      icon: { tag: "standard_icon", token: "succeed_filled", color: "green" },
    });
    expect(row.columns[1].elements[0]).toMatchObject({
      tag: "button",
      text: { content: "网页查看" },
      behaviors: [{ type: "open_url", default_url: "http://hive.test/" }],
    });
    // 不是成功的结论：灰色、灰色的勾
    const dismissed = renderFeishuCard({
      title: "helper 处理失败",
      tone: "danger",
      resolved: { text: "已忽略", ok: false },
      summary: "x",
    }) as any;
    expect(dismissed.header.template).toBe("grey");
    expect(dismissed.body.elements.at(-1)).toMatchObject({
      content: "<font color='grey'>已忽略</font>",
      icon: { token: "done_outlined", color: "grey" },
    });
  });

  it("长正文先放前面一段，其余收进折叠面板；不在代码块和表格中间切", () => {
    const paragraph = (index: number) => `第 ${index} 段：${"内容".repeat(60)}`;
    const body = Array.from({ length: 12 }, (_, index) => paragraph(index)).join("\n\n");
    const { head, rest } = splitLongBody(body);
    expect(head.length).toBeLessThanOrEqual(800);
    expect(head.endsWith("内容")).toBe(true);
    expect(`${head}\n\n${rest}`).toBe(body);
    // 代码块很长：不在代码块里切
    const code = `开头一句\n\n\`\`\`ts\n${"const a = 1;\n".repeat(200)}\`\`\`\n\n结尾`;
    const split = splitLongBody(code);
    expect(split.head).toBe("开头一句");
    expect(split.rest!.startsWith("```ts")).toBe(true);
    // 表格不拆开
    const table = `${"| a | b |\n".repeat(200)}`;
    expect(splitLongBody(table).rest).toBeUndefined();
    // 短正文不折叠
    expect(splitLongBody("短")).toEqual({ head: "短" });

    const card = renderFeishuCard({ title: "x", tone: "reply", body, summary: "x" }) as any;
    const [first, panel] = card.body.elements;
    expect(first).toEqual({ tag: "markdown", content: head, text_size: "normal_v2" });
    expect(panel).toMatchObject({
      tag: "collapsible_panel",
      expanded: false,
      header: { title: { content: `<font color='grey'>其余 ${rest!.length} 字</font>` } },
      elements: [{ tag: "markdown", content: rest }],
    });
  });

  it("长详情、多个附件、使用说明的其余话题收进折叠面板", () => {
    const card = renderFeishuCard({
      title: "helper 处理失败",
      tone: "danger",
      body: "**原因**：exit 1",
      details: [{ title: "完整原因", body: "Error: boom\n    at x (a.ts:1)" }],
      sections: [
        { title: "💬 发消息", body: "直接发" },
        { title: "⌨️ 命令", body: "发 /help", fold: true },
      ],
      attachments: Array.from({ length: 5 }, (_, index) => ({
        name: `f${index}.png`,
        size: "1 KB",
      })),
      summary: "x",
    }) as any;
    const panels = flatten(card.body.elements).filter((item) => item.tag === "collapsible_panel");
    expect(panels.map((panel) => panel.header.title.content)).toEqual([
      "**⌨️ 命令**",
      "<font color='grey'>完整原因</font>",
      "**附件 5 个**",
    ]);
    expect(panels[1].elements[0].content).toBe("Error: boom\n    at x (a.ts:1)");
    // 两三个附件不折叠
    const few = renderFeishuCard({
      title: "x",
      tone: "reply",
      attachments: [{ name: "a.png", size: "1 KB" }],
      summary: "x",
    }) as any;
    expect(few.body.elements[0].tag).toBe("markdown");
  });

  it("合并推送：每条右侧自己的「继续问它」；群里的卡片去掉；条数再多也不超飞书上限", () => {
    const section = (index: number) => ({
      title: `agent-${index} 的回复`,
      subtitle: `#${index} · 10:30`,
      body: `第 ${index} 条`,
      menu: [{ label: "继续问它", value: { do: "follow", agent: `agent-${index}` } }],
    });
    const rich: ImRich = {
      title: "2 条新消息",
      tone: "digest",
      sections: [
        section(1),
        { ...section(2), menu: [...section(2).menu, { label: "菜单", value: { do: "menu" } }] },
      ],
      summary: "x",
    };
    const card = renderFeishuCard(rich) as any;
    // 只有一项：直接是个文字按钮；几项：收进「…」
    expect(buttonsOf(card)).toEqual([["继续问它", "primary_text", "follow"]]);
    expect(overflowOf(card)).toHaveLength(1);
    const group = renderFeishuCard(redactRichForGroup(rich)) as any;
    expect(buttonsOf(group)).toEqual([]);
    expect(overflowOf(group)).toHaveLength(0);

    for (const total of [30, 120]) {
      const many = renderFeishuCard({
        title: `${total} 条新消息`,
        tone: "digest",
        sections: Array.from({ length: total }, (_, index) => section(index)),
        summary: "x",
      });
      fits(many);
      expect(JSON.stringify(many)).toContain(`agent-${total - 1} 的回复`);
    }
  });

  it("正文再长（中文一个字 3 字节）也不超过 30KB：截短并注明到网页看全文", () => {
    const card = renderFeishuCard({
      title: "x",
      tone: "reply",
      body: "很长的中文回复。".repeat(1500),
      note: "正文太长已截断，全文见网页 #1",
      link: { label: "网页查看", url: "http://hive.test/" },
      summary: "x",
    });
    fits(card);
    const text = JSON.stringify(card);
    expect(text).toContain("内容太长，卡片里只放得下前面一部分，全文到网页看");
    expect(text).toContain("[网页查看](http://hive.test/)");
  });

  it("提问选项不管长短都是每项一行可点的框，整句看得全", () => {
    const short = renderFeishuCard({ ...question, choice: { multiple: false } }) as any;
    // 选项不再是一排小按钮：只有「其它答案」的提交按钮
    expect(buttonsOf(short)).toEqual([]);
    expect(
      short.body.elements.filter((item: any) => item.tag === "interactive_container"),
    ).toHaveLength(2);
    const long = renderFeishuCard({
      ...question,
      options: [
        { key: "A", label: "先在测试环境跑一遍完整的回归，再发正式环境" },
        { key: "B", label: "直接发" },
      ],
      choice: { multiple: false },
    }) as any;
    const boxes = long.body.elements.filter((item: any) => item.tag === "interactive_container");
    expect(boxes.map((box: any) => [box.elements[0].content, box.behaviors[0].value])).toEqual([
      [
        "<font color='violet'>**A**</font>　先在测试环境跑一遍完整的回归，再发正式环境",
        { hive: "1", do: "answer", key: "A" },
      ],
      ["<font color='violet'>**B**</font>　直接发", { hive: "1", do: "answer", key: "B" }],
    ]);
    // 点框和点按钮回调一样
    expect(
      normalizeCardAction({
        context: { open_message_id: "om_1", open_chat_id: "oc_1" },
        operator: { open_id: "ou_1" },
        action: { value: { hive: "1", do: "answer", key: "A" }, tag: "interactive_container" },
      })!.value,
    ).toEqual({ hive: "1", do: "answer", key: "A" });
  });

  it("按钮太多时其余收进下拉框；房间再多也不超出飞书的 200 个元素和 30KB", () => {
    /** 卡片里所有带 tag 的组件和元素（plain_text 也算），和飞书的计数口径一致 */
    const countElements = (node: unknown): number => {
      if (Array.isArray(node))
        return node.reduce((sum: number, item) => sum + countElements(item), 0);
      if (!node || typeof node !== "object") return 0;
      return (
        ("tag" in node ? 1 : 0) +
        Object.values(node).reduce((sum: number, item) => sum + countElements(item), 0)
      );
    };
    const room = (index: number) => ({
      label: `很长的房间名字很长的房间名字 ${index} · 12 人在线 · 3 个进行中 · 2 个等你回答`,
      value: { do: "room", room: `room-with-a-fairly-long-id-${index}` },
    });
    for (const total of [23, 200, 1000]) {
      const all = Array.from({ length: total }, (_, index) => room(index));
      const card = renderFeishuCard({
        title: "切换房间",
        subtitle: "当前：zwork",
        tone: "reply",
        tag: `${total} 个房间`,
        picker: true,
        actions: all.slice(0, 6),
        more: { placeholder: `其余 ${total - 6} 个房间，点开选`, actions: all.slice(6) },
        note: "点一下就切换",
        summary: "x",
      }) as any;
      const elements = card.body.elements as any[];
      expect(buttonsOf(card)).toHaveLength(6);
      const select = elements.at(-1);
      expect(select).toMatchObject({
        tag: "select_static",
        width: "fill",
        placeholder: { content: `其余 ${total - 6} 个房间，点开选` },
        behaviors: [{ type: "callback", value: { hive: "1", do: "more" } }],
      });
      expect(select.options).toHaveLength(Math.min(total - 6, FEISHU_SELECT_MAX_OPTIONS));
      expect(JSON.parse(select.options[0].value)).toEqual(all[6]!.value);
      expect(countElements(card)).toBeLessThanOrEqual(FEISHU_CARD_MAX_ELEMENTS);
      expect(countCardElements(card)).toBe(countElements(card));
      fits(card);
    }
    // 处理完的卡片连下拉框一起去掉
    const resolved = renderFeishuCard({
      title: "切换房间",
      tone: "reply",
      more: { placeholder: "更多", actions: [room(1)] },
      resolved: { text: "已切换", ok: true },
      summary: "x",
    }) as any;
    expect(flatten(resolved.body.elements).some((item) => item.tag === "select_static")).toBe(
      false,
    );
  });

  it("下拉框、「…」里选中一项等于点了那个按钮；选项值改不了我们的标记，乱填的不认", () => {
    const pick = (option: unknown, tag = "select_static") =>
      normalizeCardAction({
        context: { open_message_id: "om_1", open_chat_id: "oc_1" },
        operator: { open_id: "ou_1" },
        action: { value: { hive: "1", do: "more" }, tag, option },
      });
    // 「…」（overflow）的回调：action.value 是 behaviors 里的值，action.option 是选中那项的 value
    expect(pick(JSON.stringify({ do: "to" }), "overflow")!.value).toEqual({ hive: "1", do: "to" });
    expect(pick(JSON.stringify({ do: "room", room: "build" }))).toEqual({
      externalId: "om_1",
      chatId: "oc_1",
      operatorId: "ou_1",
      value: { hive: "1", do: "room", room: "build" },
    });
    expect(pick(JSON.stringify({ do: "target", agent: "", hive: "0" }))!.value).toEqual({
      hive: "1",
      do: "target",
      agent: "",
    });
    expect(pick("build")).toBeUndefined();
    expect(pick(JSON.stringify({ room: "build" }))).toBeUndefined();
    expect(pick(undefined)).toBeUndefined();
  });
});

describe("飞书卡片里的图片", () => {
  const image = (index: number): ImRichImage => ({
    key: `img_v3_${index}`,
    name: `shot-${index}.png`,
    size: "12.0 KB",
    attachmentId: `att-${index}`,
  });
  const images = (count: number) => Array.from({ length: count }, (_, index) => image(index + 1));
  const reply = (extra: Partial<ImRich>): ImRich => ({
    title: "helper 的回复",
    tone: "reply",
    body: "截图在这",
    summary: "helper：截图在这",
    ...extra,
  });
  const imageBlocks = (card: any) =>
    flatten(card.body.elements).filter((item) => ["img", "img_combination"].includes(item.tag));
  const keysOf = (block: any): string[] =>
    block.tag === "img" ? [block.img_key] : block.img_list.map((item: any) => item.img_key);
  /** 卡片顶层的元素里收着图片的折叠面板 */
  const panelsOf = (card: any) =>
    card.body.elements.filter(
      (item: any) =>
        item.tag === "collapsible_panel" &&
        item.elements.some((child: any) => child.tag === "img_combination"),
    );

  it("和朋友圈一样排：1 张是紧跟正文的大图，点了能放大；2 张一行两张，4 张两行两张，3 张一行三张", () => {
    const one = renderFeishuCard(reply({ images: images(1) })) as any;
    expect(one.body.elements[0]).toMatchObject({ tag: "markdown", content: "截图在这" });
    expect(one.body.elements[1]).toEqual({
      tag: "img",
      img_key: "img_v3_1",
      alt: { tag: "plain_text", content: "shot-1.png" },
      scale_type: "crop_top",
      size: "stretch",
      corner_radius: "8px",
      preview: true,
    });
    const modes = [2, 3, 4].map((count) => {
      const card = renderFeishuCard(reply({ images: images(count) })) as any;
      const blocks = imageBlocks(card);
      expect(blocks).toHaveLength(1);
      expect(keysOf(blocks[0])).toEqual(images(count).map((item) => item.key));
      expect(panelsOf(card)).toEqual([]);
      return blocks[0].combination_mode;
    });
    expect(modes).toEqual(["bisect", "trisect", "bisect"]);
  });

  it("1 张竖图（手机截图）不撑满宽度：固定 240px 宽、按比例的高，最高 16:9，再长从顶上裁", () => {
    const sized = (width: number, height: number) => {
      const card = renderFeishuCard(reply({ images: [{ ...image(1), width, height }] })) as any;
      const [block] = imageBlocks(card);
      expect(block).toMatchObject({ tag: "img", scale_type: "crop_top", preview: true });
      return block.size;
    };
    expect(sized(780, 1688)).toBe("240px 427px");
    expect(sized(640, 1000)).toBe("240px 375px");
    // 横图、方图、不太竖的图照旧撑满宽度
    expect([sized(2880, 1800), sized(1720, 1774), sized(1000, 1250)]).toEqual([
      "stretch",
      "stretch",
      "stretch",
    ]);
    // 多张时不看宽高，照旧方格
    const two = renderFeishuCard(
      reply({ images: [1, 2].map((index) => ({ ...image(index), width: 780, height: 1688 })) }),
    ) as any;
    expect(imageBlocks(two).map((block) => block.tag)).toEqual(["img_combination"]);
  });

  it("5～9 张全部直接显示：一行三张往下排，不收起来；卡片上没有任何回调按钮", () => {
    expect(FEISHU_IMAGES_VISIBLE).toBe(9);
    for (const count of [5, 6, 7, 8, 9]) {
      const card = renderFeishuCard(reply({ images: images(count) })) as any;
      const blocks = imageBlocks(card);
      expect(blocks).toHaveLength(1);
      expect(blocks[0].combination_mode).toBe("trisect");
      expect(keysOf(blocks[0])).toEqual(images(count).map((item) => item.key));
      expect(panelsOf(card)).toEqual([]);
      // 看图全靠飞书客户端：没有翻页之类的回调按钮，服务挂了也能点开大图
      expect(buttonsOf(card)).toEqual([]);
      fits(card);
    }
    // 合并推送里一节的图同样排
    const digest = renderFeishuCard({
      title: "1 条新消息",
      tone: "digest",
      sections: [{ title: "helper 的回复", body: "六张", images: images(6) }],
      summary: "六张",
    }) as any;
    expect(imageBlocks(digest).map((block) => block.combination_mode)).toEqual(["trisect"]);
    expect(panelsOf(digest)).toEqual([]);
  });

  it("10 张（一条消息最多 10 个附件）：前 9 张九宫格，第 10 张收进默认收起的「还有 1 张图」，展开后是同样大的小方格", () => {
    const card = renderFeishuCard(reply({ images: images(10) })) as any;
    const elements = card.body.elements;
    // 正文、九宫格、折叠面板，依次排开
    expect(elements.map((item: any) => item.tag)).toEqual([
      "markdown",
      "img_combination",
      "collapsible_panel",
    ]);
    expect([elements[1].combination_mode, keysOf(elements[1])]).toEqual([
      "trisect",
      images(9).map((item) => item.key),
    ]);
    const [panel] = panelsOf(card);
    // 和正文「其余 N 字」同一种面板：默认收起，标题前「›」，灰字写还剩几张
    expect(panel).toMatchObject({
      tag: "collapsible_panel",
      expanded: false,
      header: {
        title: { tag: "markdown", content: "<font color='grey'>还有 1 张图</font>" },
        icon: { tag: "standard_icon", token: "right-small-ccm_outlined" },
        icon_expanded_angle: 90,
      },
      // 图片不缩进：展开后的方格和上面的一样宽
      padding: "4px 0px 4px 0px",
    });
    expect(panel.elements.map((block: any) => [block.combination_mode, keysOf(block)])).toEqual([
      ["trisect", ["img_v3_10"]],
    ]);
    expect(buttonsOf(card)).toEqual([]);
    expect(JSON.stringify(card)).not.toContain("img_page");
    // 处理完的卡片照样能展开
    expect(
      panelsOf(
        renderFeishuCard(reply({ images: images(10), resolved: { text: "已回答", ok: true } })),
      ),
    ).toHaveLength(1);
    fits(card);
    // 合并推送里一节的图也一样收起来
    const digest = renderFeishuCard({
      title: "1 条新消息",
      tone: "digest",
      sections: [{ title: "helper 的回复", body: "十张", images: images(10) }],
      summary: "十张",
    }) as any;
    expect(panelsOf(digest)).toHaveLength(1);
    expect(imageBlocks(digest).map(keysOf).flat()).toEqual(images(10).map((item) => item.key));
    // 英文卡片
    const en = renderFeishuCard(reply({ images: images(10), locale: "en" })) as any;
    expect(panelsOf(en)[0].header.title.content).toBe("<font color='grey'>1 more image</font>");
  });

  it("旧卡片点过翻页（imagesExpanded）：「还有 N 张图」一开始就展开；推送里留着的旧翻页字段不影响排法", () => {
    const legacy = { ...reply({ images: images(10) }), imagePager: true, imagePage: 1 } as ImRich;
    const card = renderFeishuCard(legacy) as any;
    // 旧字段不再生成翻页按钮，照新排法九宫格 + 收起的面板
    expect(buttonsOf(card)).toEqual([]);
    expect(panelsOf(card)[0].expanded).toBe(false);
    expect(imageBlocks(card).map(keysOf)[0]).toEqual(images(9).map((item) => item.key));
    const expanded = renderFeishuCard(reply({ images: images(10), imagesExpanded: true })) as any;
    expect(panelsOf(expanded)[0].expanded).toBe(true);
  });

  it("图片放进去了，剩下的文件写「文件 N 个」；去掉图片重发时图片回到附件清单，只列名字", () => {
    const rich = reply({ images: images(2), attachments: [{ name: "notes.txt", size: "5 B" }] });
    const info = renderFeishuCardInfo(rich);
    expect(info.imagesDropped).toBe(false);
    expect(JSON.stringify(info.card)).toContain("**文件 1 个**");
    const plain = renderFeishuCardInfo(rich, true);
    expect(plain.imagesDropped).toBe(true);
    expect(imageBlocks(plain.card)).toEqual([]);
    const text = JSON.stringify(plain.card);
    expect(text).toContain("**附件 3 个**");
    expect(text).toContain("shot-1.png");
    expect(text).toContain("notes.txt");
  });

  it("合并推送：每条的图片跟在它自己的正文后面；放不下时各节改成只列名字，并告诉调用方", () => {
    const digest: ImRich = {
      title: "2 条新消息",
      tone: "digest",
      sections: [
        { title: "helper 的回复", body: "第一条", images: images(1) },
        { title: "codex 的回复", body: "第二条", images: [image(2), image(3)] },
      ],
      summary: "两条",
    };
    const info = renderFeishuCardInfo(digest);
    expect(info.imagesDropped).toBe(false);
    const elements = (info.card as any).body.elements;
    const order = elements.map((item: any) =>
      item.tag === "markdown" ? item.content : item.tag === "hr" ? "—" : item.tag,
    );
    expect(order).toEqual([
      "**helper 的回复**",
      "第一条",
      "img",
      "—",
      "**codex 的回复**",
      "第二条",
      "img_combination",
    ]);
    // 正文太长：先不放图（只列名字），再合成一段、截短
    const huge: ImRich = {
      ...digest,
      sections: Array.from({ length: 12 }, (_, index) => ({
        title: `第 ${index + 1} 条`,
        body: "很长的一段话".repeat(400),
        images: [image(index + 1)],
      })),
    };
    const cut = renderFeishuCardInfo(huge);
    expect(cut.imagesDropped).toBe(true);
    expect(imageBlocks(cut.card)).toEqual([]);
    expect(JSON.stringify(cut.card)).toContain("📎 shot-1.png（12.0 KB）");
    fits(cut.card);
  });

  it("正文很长时截短文字，正文后的图片保留；群里去掉敏感内容时图片不动", () => {
    const rich = reply({ body: "很长的一段话".repeat(3000), images: images(3) });
    const info = renderFeishuCardInfo(rich);
    expect(info.imagesDropped).toBe(false);
    expect(imageBlocks(info.card)).toHaveLength(1);
    fits(info.card);
    expect(redactRichForGroup(rich).images).toEqual(images(3));
  });
});
