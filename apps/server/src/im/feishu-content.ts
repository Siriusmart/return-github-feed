import { imText, type ImLocale, type ImTextKey, type ImTextParams } from "./im-texts.js";
import { boldName, clip, formatSentAt, neutralizeMentions, quoteLines } from "./im-context.js";
import { stripSecretUrls } from "./im-groups.js";
import type { ImInboundFile, ImUnsupportedKind } from "./types.js";

/**
 * 飞书各类消息的内容（content 是 JSON 字符串，格式见「接收消息内容结构」）归一成文字：
 * 文字、富文本照原样；卡片抽出里面的字；位置、投票、日程等写成一行占位；语音、表情包、文件夹标成收不了；
 * 合并转发、新版卡片、群名片要再调接口，先打上标记，由 feishu.ts 补全。
 * 这里只有纯函数，不调接口。
 */

export type FeishuMention = {
  key: string;
  name?: string;
  id?: string;
  /** 入站消息提到当前机器人时，移除这个提及，节点上的人名也不回填。 */
  omit?: boolean;
};

export type FeishuContent = {
  text: string;
  files: ImInboundFile[];
  /** 排版可能生成卡片标题、图片说明或代码围栏，单靠这些文字不能确认引用有效。 */
  placeholderOnly?: boolean;
  unsupportedKind?: ImUnsupportedKind;
  /** 合并转发：子消息要另外拉 */
  mergeForward?: boolean;
  /** 卡片的简化结构里只有「请升级客户端」之类的占位（新版卡片）：要另外拉原始卡片 JSON */
  rawCard?: boolean;
  /** 群名片：群名要另外查 */
  shareChatId?: string;
  /** 个人名片：名字认得出来时换上 */
  shareUserId?: string;
  /** 系统消息（谁进了群之类）：不记 */
  skip?: boolean;
};

export type FeishuContentOptions = {
  locale: ImLocale;
  /** @_user_1 这类占位换成 @名字，未传时原样保留序号 */
  mentions?: FeishuMention[];
  /** 图片、文件也在文字里写个占位（上下文、转发记录里要知道它在哪） */
  placeholders?: boolean;
  /** 图片、文件所在的那条消息（不是收到的这条本身时：被回复的、转发记录里的） */
  fileMessageId?: string;
  now?: number;
};

type Node = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** 只在读取原始节点值时记下材料，不能把拼接时加的分隔符算作正文。 */
type ReadValue = typeof str;
type ReadMention = (id: unknown, name: unknown) => string;

function nonBlank(value: unknown): string {
  return typeof value === "string" && /[^\s\p{Cf}]/u.test(value) ? value : "";
}

function imageKey(node: Node): string {
  return nonBlank(node?.img_key) || nonBlank(node?.image_key);
}

function text(locale: ImLocale, key: ImTextKey, params?: ImTextParams): string {
  return imText(locale, key, params);
}

/** 新版卡片在简化结构里只剩这句（不同语言的客户端文案不同） */
const UPGRADE_PLACEHOLDER = /升级至最新版本|請升級至最新版本|upgrade to the latest version/i;

/** 卡片 Markdown 里的标签：<font>、<text_tag> 只留字，<at> 换成 @名字，<br> 换行，其余去掉 */
function cardMarkdown(value: string, read: ReadValue): string {
  const expanded = value.replace(/<at\b[^>]*\bid=["']?all["']?[^>]*>\s*<\/at>/gi, "@all");
  const tags = /(<\/?[a-z_]+\b[^>]*>)/gi;
  // 只处理标签之间的正文，空的 <at> 也可能排版出「@」。
  return expanded
    .split(tags)
    .map((part, index) => (index % 2 ? part : read(part)))
    .join("")
    .replace(/<at\b[^>]*>([^<]*)<\/at>/gi, (_match, name: string) => (name ? `@${name}` : ""))
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(tags, "")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

/** 卡片里的一张或一组图片写成占位（卡片里的图不下载） */
function cardImages(locale: ImLocale, count: number): string {
  return count > 1
    ? text(locale, "im.content.images", { count })
    : text(locale, "im.content.image");
}

/** 表格单元格：字符串、数字原样，选项 / 人员之类取里面的字 */
function cellText(value: unknown, read: ReadValue): string {
  if (typeof value === "string" || typeof value === "number") return read(String(value));
  if (Array.isArray(value))
    return value
      .map((item) => cellText(item, read))
      .filter(Boolean)
      .join("、");
  if (value && typeof value === "object") {
    const node = value as Node;
    return read(str(node.text) || str(node.content) || str(node.name));
  }
  return "";
}

/** 卡片里不是给人读的部分：按钮、选择器、输入框、图表等交互组件，以及链接、配置 */
const CARD_SKIP_TAGS = new Set([
  "button",
  "select_static",
  "multi_select_static",
  "select_person",
  "multi_select_person",
  "select_img",
  "overflow",
  "date_picker",
  "picker_time",
  "picker_datetime",
  "input",
  "checker",
  "chart",
  "audio",
  "video",
  "person",
  "person_list",
  "avatar",
]);
const CARD_SKIP_KEYS = new Set([
  "config",
  "card_link",
  "behaviors",
  "url",
  "multi_url",
  "href",
  "icon",
  "image_key",
  "img_key",
  "element_id",
  "style",
  "template",
  "template_color",
  "text_tag_list",
  "i18n_text_tag_list",
  "extra",
  "confirm",
  "value",
  "options",
  "placeholder",
]);

/**
 * 原始卡片 JSON（1.0 / 2.0，card_msg_content_type=user_card_content 拿到的）里给人读的字：
 * 标题、副标题、Markdown 和文本组件、表格单元格里的字，图片写占位；按钮、选择器、链接地址都不要
 * （Hive 自己推的卡片按钮上带登录票，绝不能抄进房间）。
 * 读出的每一行都去掉网址里的登录票、令牌参数：Hive 卡片页脚「网页查看」的链接带房主登录票，
 * 别的机器人可能把带票的链接写进表格、正文，卡片被转发、引用时都不能抄进房间
 */
export function rawCardText(card: unknown, locale: ImLocale): string {
  return renderRawCard(card, locale, str);
}

function renderRawCard(card: unknown, locale: ImLocale, read: ReadValue): string {
  const lines: string[] = [];
  /** 图片占位：几张图各占一行，不和别的行一起去重 */
  const images = new Set<number>();
  const pushImages = (count: number) => {
    images.add(lines.length);
    lines.push(cardImages(locale, count));
  };
  const pickI18n = (node: Node, key: string): unknown => {
    const i18n = node[`i18n_${key}`] as Record<string, unknown> | undefined;
    if (i18n && typeof i18n === "object") {
      return i18n[locale === "en" ? "en_us" : "zh_cn"] ?? i18n.zh_cn ?? Object.values(i18n)[0];
    }
    return node[key];
  };
  const walk = (value: unknown, depth: number): void => {
    if (depth > 40 || lines.length > 400) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (!value || typeof value !== "object") return;
    const node = value as Node;
    const tag = str(node.tag);
    if (CARD_SKIP_TAGS.has(tag)) return;
    if (tag === "img" || tag === "image") {
      read(imageKey(node));
      pushImages(1);
      return;
    }
    // 多图组合（一行两张、三张、四宫格……）
    if (tag === "img_combination") {
      if (Array.isArray(node.img_list)) node.img_list.some((image) => read(imageKey(image)));
      pushImages(Array.isArray(node.img_list) ? Math.max(1, node.img_list.length) : 1);
      return;
    }
    if (tag === "hr") return;
    if (tag === "table") {
      const columns = (Array.isArray(node.columns) ? node.columns : []) as Node[];
      const rows = (Array.isArray(node.rows) ? node.rows : []) as Node[];
      const names = columns.map((column) => str(column?.name));
      lines.push(
        columns.map((column) => read(str(column?.display_name) || str(column?.name))).join(" | "),
      );
      for (const row of rows.slice(0, 30)) {
        lines.push(names.map((name) => cellText(row?.[name], read)).join(" | "));
      }
      return;
    }
    if ((tag === "markdown" || tag === "lark_md" || tag === "plain_text") && "content" in node) {
      const content = cardMarkdown(str(pickI18n(node, "content")), read);
      if (content) lines.push(content);
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if (CARD_SKIP_KEYS.has(key) || key.startsWith("i18n_")) continue;
      if (key === "elements" || key === "header" || key === "body" || key === "columns") {
        walk(pickI18n(node, key), depth + 1);
        continue;
      }
      if (typeof child === "string") {
        if ((key === "content" || key === "text") && child.trim())
          lines.push(cardMarkdown(child, read));
        continue;
      }
      walk(child, depth + 1);
    }
  };
  const root = card as Node | undefined;
  if (!root || typeof root !== "object") return "";
  // 模板卡片只有模板 ID 和变量：变量里的字就是内容
  if (root.type === "template") {
    const data = root.data as { template_variable?: Record<string, unknown> } | undefined;
    for (const value of Object.values(data?.template_variable ?? {})) {
      if (typeof value === "string" && value.trim()) lines.push(cardMarkdown(value, read));
      else walk(value, 1);
    }
    return stripSecretUrls(lines.join("\n").trim());
  }
  const header = root.header as Node | undefined;
  if (header) walk(header, 1);
  walk(pickI18n(root, "elements"), 1);
  walk(root.body, 1);
  // 同一句在标题、摘要、正文里重复时只留一次（去掉登录票之后再比）；图片占位每处都留
  const seen = new Set<string>();
  return lines
    .map(stripSecretUrls)
    .filter((line, index) => {
      if (images.has(index)) return true;
      if (seen.has(line)) return false;
      seen.add(line);
      return true;
    })
    .join("\n")
    .trim();
}

/** 同一行的文字可能按样式分段。先拼回相邻的文字，序号才能一次读全；独立的 at 节点仍有明确边界。 */
function textRuns<T extends { tag?: unknown; text?: unknown }>(row: T[]): T[] {
  const result: T[] = [];
  for (const node of row) {
    const last = result.at(-1);
    if (last?.tag === "text" && node?.tag === "text") {
      result[result.length - 1] = { ...last, text: str(last.text) + str(node.text) };
    } else {
      result.push(node);
    }
  }
  return result;
}

/** 卡片的简化结构（收消息事件、默认的查询接口给的）：title + 按行排的 elements */
function simpleCardText(
  content: Node,
  locale: ImLocale,
  read: ReadValue,
  mention: ReadMention,
): string {
  const rows = Array.isArray(content.elements) ? (content.elements as unknown[]) : [];
  const renderNode = (node: Node): string => {
    const tag = str(node?.tag);
    if (tag === "text" || tag === "a") return read(node.text);
    if (tag === "at") return mention(node.user_id, node.user_name);
    if (tag === "img") {
      read(imageKey(node));
      return cardImages(locale, 1);
    }
    if (tag === "note" && Array.isArray(node.elements)) {
      return textRuns(node.elements as Node[])
        .map(renderNode)
        .join("");
    }
    if (tag === "code_block") return `\n\`\`\`\n${read(node.text)}\n\`\`\`\n`;
    return "";
  };
  const lines = rows.map((row) =>
    textRuns(Array.isArray(row) ? (row as Node[]) : [row as Node])
      .map(renderNode)
      .join("")
      .trim(),
  );
  return stripSecretUrls([read(content.title), ...lines].filter(Boolean).join("\n").trim());
}

type PostNode = {
  tag?: string;
  text?: string;
  user_name?: string;
  user_id?: string;
  href?: string;
  image_key?: string;
  file_key?: string;
  language?: string;
};

/** 富文本按行拼成 Markdown；图片、视频进 files（placeholders 时在原位写占位） */
function postContent(
  content: unknown,
  options: FeishuContentOptions,
  read: ReadValue,
  mention: ReadMention,
): { text: string; files: ImInboundFile[] } {
  const body = content as {
    title?: string;
    content?: PostNode[][];
    zh_cn?: { title?: string; content?: PostNode[][] };
  };
  const post = (body.content ? body : (body.zh_cn ?? Object.values(body as object)[0])) as
    { title?: string; content?: PostNode[][] } | undefined;
  const files: ImInboundFile[] = [];
  const at = options.fileMessageId ? { messageId: options.fileMessageId } : {};
  const lines = (Array.isArray(post?.content) ? post.content : []).map((row) =>
    textRuns(Array.isArray(row) ? row : [])
      .map((node) => {
        switch (node?.tag) {
          case "text":
          case "md":
            return read(node.text);
          case "a": {
            const href = str(node.href);
            const label = str(node.text);
            return href && label && label !== href
              ? `[${read(label)}](${read(href)})`
              : read(href || label);
          }
          case "at":
            return mention(node.user_id, node.user_name);
          case "img":
          case "media": {
            const image = node.tag === "img";
            const key = nonBlank(image ? node.image_key : node.file_key);
            if (key) {
              read(key);
              files.push({ key, kind: image ? "image" : "file", ...at });
            }
            return options.placeholders
              ? text(options.locale, image ? "im.content.image" : "im.content.videoUnnamed")
              : "";
          }
          case "code_block":
            return `\n\`\`\`${str(node.language).toLowerCase()}\n${read(node.text)}\n\`\`\`\n`;
          default:
            return "";
        }
      })
      .join(""),
  );
  return {
    text: [read(post?.title), ...lines]
      .filter((line) => line !== undefined && line !== "")
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    files,
  };
}

function ms(value: unknown): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

function timeRange(start: unknown, end: unknown, now?: number): string {
  const from = ms(start);
  const to = ms(end);
  if (!from) return "";
  const first = formatSentAt(from, now);
  if (!to) return first;
  const last = formatSentAt(to, now);
  // 同一天的结束时间只写时分
  const sameDay = new Date(from).toDateString() === new Date(to).toDateString();
  return `${first}–${sameDay ? last.split(" ").pop() : last}`;
}

/** 只扫描原文中的完整序号，不在换入的名字里继续替换。没有姓名的提及不能算作正文。 */
function contentReader(mentions: FeishuMention[] | undefined) {
  let hasMaterial = false;
  const mark = (value: string) => {
    if (!hasMaterial && nonBlank(value)) hasMaterial = true;
  };
  const entries = new Map((mentions ?? []).filter((m) => nonBlank(m.key)).map((m) => [m.key, m]));
  const keys = [...entries.keys()]
    .sort((a, b) => b.length - a.length)
    .map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = keys.length ? new RegExp(`(?:${keys.join("|")})(?!\\d)`, "g") : undefined;
  const mention: ReadMention = (id, fallback) => {
    const key = str(id);
    const entry = entries.get(key);
    if (entry?.omit) return "";
    const name = nonBlank(entry?.name) || nonBlank(fallback);
    mark(name);
    return !mentions && key.startsWith("@_") ? key : `@${name}`;
  };
  const read: ReadValue = (value) => {
    const raw = str(value);
    if (!pattern || !raw) {
      mark(raw);
      return raw;
    }
    let start = 0;
    const rendered = raw.replace(pattern, (key: string, index: number) => {
      mark(raw.slice(start, index));
      start = index + key.length;
      return mention(key, undefined);
    });
    mark(raw.slice(start));
    return rendered;
  };
  return { read, mention, mark, hasMaterial: () => hasMaterial };
}

export function applyMentions(value: string, mentions: FeishuMention[] | undefined): string {
  return contentReader(mentions).read(value);
}

/** 一条飞书消息的内容归一成文字 + 要下载的图片、文件 */
export function parseFeishuContent(
  msgType: string,
  raw: string | undefined,
  options: FeishuContentOptions,
): FeishuContent {
  const { locale } = options;
  let content: Node;
  try {
    content = (raw ? JSON.parse(raw) : {}) as Node;
  } catch {
    // 合并转发的 content 是一句固定的英文（不是 JSON），按类型照常处理
    if (msgType !== "merge_forward" && msgType !== "system") {
      return { text: "", files: [], unsupportedKind: "other" };
    }
    content = {};
  }
  if (!content || typeof content !== "object") content = {};
  const at = options.fileMessageId ? { messageId: options.fileMessageId } : {};
  const placeholder = (key: ImTextKey, params?: ImTextParams) =>
    options.placeholders ? text(locale, key, params) : "";
  // 不从渲染结果反推有没有材料。用户写的「[图片]」是正文，空图片节点生成的同一句不是。
  const { read, mention, mark, hasMaterial } = contentReader(options.mentions);
  const resourceKey = (value: unknown) => {
    const key = nonBlank(value);
    mark(key);
    return key;
  };
  const done = (result: FeishuContent): FeishuContent =>
    hasMaterial() ? result : { ...result, placeholderOnly: true };
  switch (msgType) {
    case "text":
      return done({ text: read(content.text), files: [] });
    case "post":
      return done(postContent(content, options, read, mention));
    case "image": {
      const key = resourceKey(content.image_key);
      return done({
        text: placeholder("im.content.image"),
        files: key ? [{ key, kind: "image", ...at }] : [],
      });
    }
    case "file":
    case "media": {
      const key = resourceKey(content.file_key);
      const name = str(content.file_name);
      const placeholderKey: ImTextKey =
        msgType === "media"
          ? name
            ? "im.content.video"
            : "im.content.videoUnnamed"
          : name
            ? "im.content.file"
            : "im.content.fileUnnamed";
      return done({
        text: placeholder(placeholderKey, { name }),
        files: key ? [{ key, kind: "file", ...(name ? { name } : {}), ...at }] : [],
      });
    }
    case "audio": {
      const seconds = Math.max(1, Math.round((ms(content.duration) ?? 0) / 1000));
      return {
        text: text(locale, "im.content.audio", { seconds }),
        files: [],
        unsupportedKind: "audio",
      };
    }
    case "sticker":
      return { text: placeholder("im.content.sticker"), files: [], unsupportedKind: "sticker" };
    case "folder":
      return {
        text: text(locale, "im.content.folder", { name: str(content.file_name) }),
        files: [],
        unsupportedKind: "folder",
      };
    case "interactive": {
      // 简化结构的 elements 是按行排的二维数组；原始卡片 JSON（查询接口按 user_card_content 返回的）不是
      const elements = content.elements;
      const simple =
        !content.schema &&
        !content.header &&
        !content.body &&
        content.type !== "template" &&
        (elements === undefined || (Array.isArray(elements) && elements.every(Array.isArray)));
      const body = simple
        ? simpleCardText(content, locale, read, mention)
        : renderRawCard(content, locale, read);
      if (!body || UPGRADE_PLACEHOLDER.test(body)) {
        const title = str(content.title);
        return {
          text: [text(locale, "im.content.card"), title].filter(Boolean).join(" "),
          files: [],
          rawCard: true,
        };
      }
      return done({ text: `${text(locale, "im.content.card")} ${body}`, files: [] });
    }
    case "share_chat": {
      const shareChatId = resourceKey(content.chat_id);
      return done({
        text: text(locale, "im.content.shareChatUnnamed"),
        files: [],
        ...(shareChatId ? { shareChatId } : {}),
      });
    }
    case "share_user": {
      const shareUserId = resourceKey(content.user_id);
      return done({
        text: text(locale, "im.content.shareUserUnnamed"),
        files: [],
        ...(shareUserId ? { shareUserId } : {}),
      });
    }
    case "location":
      return done({
        text: text(locale, "im.content.location", { name: read(content.name) }),
        files: [],
      });
    case "todo": {
      const summary = postContent(content.summary ?? {}, { locale }, read, mention).text.replace(
        /\n+/g,
        " ",
      );
      const due = ms(content.due_time);
      if (due) mark(String(due));
      return done({
        text: due
          ? text(locale, "im.content.todoDue", {
              title: summary,
              due: formatSentAt(due, options.now),
            })
          : text(locale, "im.content.todo", { title: summary }),
        files: [],
      });
    }
    case "vote":
      return done({
        text: text(locale, "im.content.vote", {
          topic: read(content.topic),
          options: (Array.isArray(content.options) ? content.options : [])
            .map(read)
            .filter(Boolean)
            .join(" / "),
        }),
        files: [],
      });
    case "share_calendar_event":
    case "calendar":
    case "general_calendar":
      return done({
        text: text(locale, "im.content.calendar", {
          summary: read(content.summary),
          time: read(timeRange(content.start_time, content.end_time, options.now)),
        }),
        files: [],
      });
    case "video_chat":
      return done({
        text: text(locale, "im.content.videoChat", { topic: read(content.topic) }),
        files: [],
      });
    case "hongbao":
      return { text: placeholder("im.content.hongbao"), files: [], unsupportedKind: "sticker" };
    case "merge_forward":
      return { text: text(locale, "im.content.forwardUnreadable"), files: [], mergeForward: true };
    case "system":
      return { text: "", files: [], skip: true };
    default:
      return {
        text: text(locale, "im.content.unknown", { type: msgType || "?" }),
        files: [],
        unsupportedKind: "other",
      };
  }
}

/* ---------- 合并转发 ---------- */

/** 查询接口返回的一条消息（获取指定消息 / 获取会话历史消息共用的形状） */
export type FeishuItem = {
  message_id?: string;
  root_id?: string;
  parent_id?: string;
  thread_id?: string;
  upper_message_id?: string;
  msg_type?: string;
  create_time?: string;
  deleted?: boolean;
  chat_id?: string;
  sender?: {
    id?: string;
    id_type?: string;
    sender_type?: string;
    sender_name?: string;
    /** 机器人发的（id_type 是 app_id）：它的 open_id，和收消息事件、@ 里给的一样 */
    open_bot_id?: string;
  };
  body?: { content?: string };
  mentions?: Array<{ key?: string; id?: string; name?: string }>;
};

/** 一次最多展开多少条、套几层、每条和总共多少字（UTF-16） */
export const FORWARD_LIMITS = { items: 100, depth: 3, itemChars: 2000, totalChars: 30_000 };

export type ForwardEntry = {
  id: string;
  sender: string;
  sentAt?: number;
  text: string;
  /** 里面又是一段转发的聊天记录：展开的子消息；deep 套得太深没展开；unreadable 读不出来 */
  nested?: ForwardEntry[] | "deep" | "unreadable";
};

/** 发送人的名字：认不出来时按出现顺序写「某人」「某人 2」，不露出 open_id */
export class SenderNames {
  private readonly unknown = new Map<string, number>();

  constructor(
    private readonly locale: ImLocale,
    private readonly lookup: (id: string) => string | undefined,
  ) {}

  /** 房主、记过名字的群成员用房间里的名字（Agent 认得）；其余用飞书上的名字 */
  of(item: FeishuItem): string {
    const sender = item.sender;
    const id = sender?.id;
    const known = id ? this.lookup(id) : undefined;
    if (known) return known;
    const name = sender?.sender_name?.trim();
    if (name) return name;
    if (sentByApp(item)) {
      return text(this.locale, "im.content.bot");
    }
    const key = id || `?${this.unknown.size}`;
    let index = this.unknown.get(key);
    if (index === undefined) {
      index = this.unknown.size + 1;
      this.unknown.set(key, index);
    }
    return index === 1
      ? text(this.locale, "im.content.someone")
      : text(this.locale, "im.content.someoneN", { n: index });
  }
}

/** 机器人发的（Hive 自己的、别的应用的）：查询接口返回的发送人是 app_id */
export function sentByApp(item: FeishuItem): boolean {
  return item.sender?.sender_type === "app" || item.sender?.id_type === "app_id";
}

/**
 * 一条子消息写成文字（图片、文件写占位；@ 换成名字），并收下它的图片、文件。
 * 图片、文件默认记在这条消息上；转发记录里的要传 fileMessageId 记在最外层那条转发上
 * （飞书只认最外层的：拿子消息或里层记录的 ID 下载都回 234003 File not in msg.）。
 * 机器人发的文字、富文本也去掉网址里的登录票、令牌参数：卡片被飞书拒收时 Hive 改发纯文字，
 * 链接上带着房主登录票，被转发、引用回来时不能抄进房间；人发的照原样（可能是故意把带参数的链接给 Agent）
 */
export function itemContent(item: FeishuItem, options: FeishuContentOptions): FeishuContent {
  const content = parseFeishuContent(item.msg_type ?? "", item.body?.content, {
    ...options,
    placeholders: true,
    mentions: (item.mentions ?? []).flatMap((mention) =>
      mention.key
        ? [
            {
              key: mention.key,
              name: mention.name ?? "",
              ...(mention.id ? { id: mention.id } : {}),
            },
          ]
        : [],
    ),
    ...(options.fileMessageId || item.message_id
      ? { fileMessageId: options.fileMessageId ?? item.message_id }
      : {}),
  });
  return sentByApp(item) ? { ...content, text: stripSecretUrls(content.text) } : content;
}

function dayOf(value: number | undefined): string {
  return value ? new Date(value).toDateString() : "";
}

function clock(value: number): string {
  const date = new Date(value);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function formatDay(value: number, now = Date.now()): string {
  const date = new Date(value);
  const day = `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  return date.getFullYear() === new Date(now).getFullYear() ? day : `${date.getFullYear()}-${day}`;
}

function countEntries(entries: ForwardEntry[]): number {
  return entries.reduce(
    (sum, entry) => sum + 1 + (Array.isArray(entry.nested) ? countEntries(entry.nested) : 0),
    0,
  );
}

/**
 * 转发的聊天记录写成 Markdown：标题一行，每条「**发送人** 时间：内容」放进引用块，
 * 嵌套的记录再套一层引用；超过条数、字数上限的写明省略了多少条
 */
export function renderForward(
  entries: ForwardEntry[],
  locale: ImLocale,
  options: { now?: number; filesSkipped?: boolean } = {},
): string {
  const state = { count: 0, chars: 0, omitted: 0, reason: "" as "" | "items" | "chars" };
  const header = (list: ForwardEntry[]): string => {
    const days = new Set(list.map((entry) => dayOf(entry.sentAt)).filter(Boolean));
    const first = list.find((entry) => entry.sentAt)?.sentAt;
    return days.size === 1 && first
      ? text(locale, "im.content.forwardDay", {
          count: list.length,
          day: formatDay(first, options.now),
        })
      : text(locale, "im.content.forward", { count: list.length });
  };
  const renderList = (list: ForwardEntry[]): string[] => {
    const sameDay = new Set(list.map((entry) => dayOf(entry.sentAt)).filter(Boolean)).size === 1;
    const lines: string[] = [];
    for (const entry of list) {
      if (state.count >= FORWARD_LIMITS.items || state.chars >= FORWARD_LIMITS.totalChars) {
        state.omitted += 1 + (Array.isArray(entry.nested) ? countEntries(entry.nested) : 0);
        state.reason ||= state.count >= FORWARD_LIMITS.items ? "items" : "chars";
        continue;
      }
      state.count += 1;
      // 整段都在同一天时日期写在标题里，每条只写时分
      const when = entry.sentAt
        ? sameDay
          ? clock(entry.sentAt)
          : formatSentAt(entry.sentAt, options.now)
        : "";
      const head = [boldName(entry.sender), when].filter(Boolean).join(" ");
      if (Array.isArray(entry.nested)) {
        lines.push(`${head}：${header(entry.nested)}`);
        lines.push(...renderList(entry.nested).map((line) => (line ? `> ${line}` : ">")), "");
        continue;
      }
      const body =
        entry.nested === "deep"
          ? text(locale, "im.content.forwardTooDeep")
          : entry.nested === "unreadable"
            ? text(locale, "im.content.forwardUnreadable")
            : neutralizeMentions(clip(entry.text.trim(), FORWARD_LIMITS.itemChars));
      state.chars += body.length;
      const [first = "", ...rest] = body.split("\n");
      lines.push(`${head}：${first}`, ...rest);
    }
    return lines;
  };
  const body = renderList(entries);
  while (body.length && !body[body.length - 1]) body.pop();
  const notes: string[] = [];
  if (state.omitted) {
    notes.push(
      state.reason === "items"
        ? text(locale, "im.content.forwardOmitted", {
            count: state.omitted,
            max: FORWARD_LIMITS.items,
          })
        : text(locale, "im.content.forwardTooLong", { count: state.omitted }),
    );
  }
  if (options.filesSkipped) notes.push(text(locale, "im.content.filesSkipped"));
  return [`**${header(entries)}**`, quoteLines(body.join("\n")), ...notes].join("\n");
}
