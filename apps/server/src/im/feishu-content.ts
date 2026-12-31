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
  /** 提及表里的 open_id。同一人的节点也可能只写 user_id。 */
  id?: string;
  userId?: string;
  unionId?: string;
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
  /** 原卡和富文本可能直接写机器人的 open_id，不经过提及表。 */
  botOpenId?: string | undefined;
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
type ReadValue = (value: unknown, separate?: boolean) => string;
type ReadMention = (node: Node, separate?: boolean) => string;

const NAME_CONTINUATION = /^[\p{L}\p{N}_.-]/u;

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

/** 先去除同一行的样式，再分出独立的提及。不能让标签中的名字先被记成有效正文。 */
function markdownNodes(value: string, rawCard = false): Node[] {
  const styles = rawCard ? /<\/?(?!at\b)[a-z_]+\b[^>]*>/gi : /<\/?(?:font|text_tag)\b[^>]*>/gi;
  const visible = value.replace(/<br\s*\/?>/gi, "\n").replace(styles, "");
  const nodes: Node[] = [];
  let start = 0;
  for (const tag of visible.matchAll(/<at\b([^>]*?)(?:\/>|>([^<]*)<\/at\s*>)/gi)) {
    // 属性顺序不代表身份优先级。保留同一标签给出的全部标识，与结构化 at 共用解析。
    const ids: Node = {};
    for (const attr of tag[1]!.matchAll(
      /(?:^|\s)(id|user_id|open_id|union_id)\s*=\s*["']?([^\s"'/>]+)/gi,
    )) {
      ids[attr[1]!.toLowerCase()] = attr[2];
    }
    if (tag.index > start) nodes.push({ tag: "text", text: visible.slice(start, tag.index) });
    nodes.push({
      tag: "at",
      ...ids,
      user_name: nonBlank(tag[2]) || (Object.values(ids).includes("all") ? "all" : ""),
    });
    start = tag.index + tag[0].length;
  }
  if (start < visible.length) nodes.push({ tag: "text", text: visible.slice(start) });
  return nodes;
}

function cardMarkdown(value: string, read: ReadValue, mention: ReadMention): string {
  return renderLine(markdownNodes(value, true), read, mention)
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
  return renderRawCard(card, locale, contentReader(undefined, locale));
}

function renderRawCard(
  card: unknown,
  locale: ImLocale,
  { read, mention }: ReturnType<typeof contentReader>,
): string {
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
    if (tag === "at") {
      lines.push(mention(node));
      return;
    }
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
      const content = cardMarkdown(str(pickI18n(node, "content")), read, mention);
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
          lines.push(cardMarkdown(child, read, mention));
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
      if (typeof value === "string" && value.trim()) lines.push(cardMarkdown(value, read, mention));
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

/** 同一行的文字可以跨样式分段。序号要拼回去再识别，独立提及、链接、换行则保留边界。 */
function renderLine(
  row: Node[],
  read: ReadValue,
  mention: ReadMention,
  other?: (node: Node, separate: boolean) => string,
  separateEnd = false,
): string {
  const runs: Node[] = [];
  const append = (node: Node) => {
    if (!node) return;
    const last = runs.at(-1);
    if (last?.tag === "text" && node.tag === "text") {
      runs[runs.length - 1] = { tag: "text", text: str(last.text) + str(node.text) };
    } else {
      runs.push(node);
    }
  };
  for (const node of row) {
    if (node?.tag === "md") markdownNodes(str(node.text) || str(node.content)).forEach(append);
    else append(node);
  }
  let line = "";
  let gap = false;
  for (const [index, node] of runs.entries()) {
    const next = runs[index + 1];
    const separate = next
      ? next.tag !== "text" || !str(next.text) || NAME_CONTINUATION.test(str(next.text))
      : separateEnd;
    let part: string;
    if (node.tag === "text") part = read(node.text, separate);
    else if (node.tag === "at") part = mention(node, separate);
    else part = other?.(node, separate) ?? "";
    // 图片、视频等单独收作附件，仍要保留它们在行内隔开的文字边界。
    // 不能把「@writer [图] code」拼成另一个名字，也不为纯图片行生成正文。
    if (!part) {
      gap ||= node.tag !== "text";
      continue;
    }
    if (gap && /\S$/u.test(line) && /^\S/u.test(part)) line += " ";
    line += part;
    gap = false;
  }
  return line;
}

/** 卡片的简化结构（收消息事件、默认的查询接口给的）：title + 按行排的 elements */
function simpleCardText(
  content: Node,
  locale: ImLocale,
  read: ReadValue,
  mention: ReadMention,
): string {
  const rows = Array.isArray(content.elements) ? (content.elements as unknown[]) : [];
  const renderNode = (node: Node, separate: boolean): string => {
    const tag = str(node.tag);
    if (tag === "a") return read(node.text, separate);
    if (tag === "img") {
      read(imageKey(node));
      return cardImages(locale, 1);
    }
    if (tag === "note" && Array.isArray(node.elements)) {
      return renderLine(node.elements, read, mention, renderNode, separate);
    }
    if (tag === "code_block") return `\n\`\`\`\n${read(node.text)}\n\`\`\`\n`;
    return "";
  };
  const lines = rows.map((row) =>
    renderLine(Array.isArray(row) ? row : [row as Node], read, mention, renderNode).trim(),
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
    renderLine(Array.isArray(row) ? row : [], read, mention, (node, separate) => {
      switch (node.tag) {
        case "a": {
          const href = str(node.href);
          const label = str(node.text);
          return href && label && label !== href
            ? `[${read(label)}](${read(href)})`
            : read(href || label, separate);
        }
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
    }),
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

// 缺项可补，null 表示同一人该类编号有分歧，不能用来认人。
type MentionIds = Partial<Record<"id" | "userId" | "unionId", string | null>>;

/** 只有已确认同一 open_id 才可隔离有分歧的附加编号。核对不同来源时仍严格比对。 */
function combineIds(
  records: Iterable<MentionIds | undefined>,
  sameOwner = false,
): MentionIds | undefined {
  const ids: MentionIds = {};
  for (const record of records) {
    if (!record) return undefined;
    for (const field of ["id", "userId", "unionId"] as const) {
      const value = record[field] === null ? null : nonBlank(record[field]).trim();
      if (value === "") continue;
      if (ids[field] !== undefined && ids[field] !== value) {
        if (!sameOwner || field === "id") return undefined;
        ids[field] = null;
      } else {
        ids[field] = value;
      }
    }
  }
  return ids;
}

type MentionBucket = {
  rows: FeishuMention[];
  openId?: string;
  person?: symbol;
  ids: MentionIds | undefined;
  name?: string;
  omit?: boolean;
  ambiguous?: boolean;
};

function mentionValues(rows: Iterable<FeishuMention>, field: "id" | "userId" | "unionId" | "name") {
  return new Set(Array.from(rows, (row) => nonBlank(row[field]).trim()).filter(Boolean));
}

function mentionPair(ids: MentionIds | undefined) {
  const user = nonBlank(ids?.userId).trim();
  const union = nonBlank(ids?.unionId).trim();
  return user && union ? JSON.stringify([user, union]) : undefined;
}

/** 同一条消息里，一个人可以被提到多次。事件和原卡也可能各自只给出一部分标识。
 * 按非空序号或同类型 ID 关联所有记录，不能让最后一行决定前面几次提及的身份。 */
function indexMentions(mentions: FeishuMention[], botOpenId?: string) {
  const fields = ["key", "id", "userId", "unionId"] as const;
  const isBot = (row: FeishuMention) => row.omit || (botOpenId && str(row.id).trim() === botOpenId);
  const index = {
    key: new Map<string, MentionBucket>(),
    id: new Map<string, MentionBucket>(),
    userId: new Map<string, MentionBucket>(),
    unionId: new Map<string, MentionBucket>(),
  };
  const buckets = new Set<MentionBucket>();
  for (const row of mentions) {
    for (const field of fields) {
      const value = nonBlank(row[field]).trim();
      if (!value) continue;
      let bucket = index[field].get(value);
      if (!bucket) {
        bucket = { rows: [], ids: undefined };
        index[field].set(value, bucket);
        buckets.add(bucket);
      }
      bucket.rows.push(row);
    }
  }
  // 同一序号在事件和原卡中指同一次提及。先补全它，避免把只写了员工编号的
  // 那一行算到另一人名下。不同 open_id 争用同一序号时，不能再按序号关联。
  for (const bucket of index.key.values()) {
    const ids = mentionValues(bucket.rows, "id");
    if (ids.size === 1) bucket.openId = [...ids][0]!;
    if (ids.size > 1) bucket.ambiguous = true;
    bucket.ids = combineIds(bucket.rows, ids.size === 1);
  }

  const ownerOf = (row: FeishuMention) =>
    nonBlank(row.id).trim() || index.key.get(str(row.key).trim())?.openId;
  // 先汇总同序号、同 open_id 的全部编号，查到一个人时就能核对其他行的标识。
  for (const row of mentions) {
    if (nonBlank(row.id)) continue;
    const open = ownerOf(row);
    if (open) index.id.get(open)!.rows.push(row);
  }
  const localIds = (row: FeishuMention) => {
    const key = index.key.get(str(row.key).trim());
    return key ? key.ids : row;
  };
  // 同一人的附加编号有分歧时，汇总值 null 不再保留原值。只记录同一行或
  // 同一序号确实给过的编号对，不能把不同记录里的两个值任意组合。
  const pairs = new Map<string, MentionIds | undefined>();
  for (const bucket of index.id.values()) {
    const ids = combineIds(bucket.rows, true);
    bucket.ids = ids;
    if (!ids) continue;
    const stable =
      ids.userId === null ? ids.unionId : ids.unionId === null ? ids.userId : undefined;
    if (!stable) continue;
    for (const row of bucket.rows) {
      const pair = mentionPair(row) ?? mentionPair(localIds(row));
      if (!pair) continue;
      if (!pairs.has(pair)) pairs.set(pair, ids);
      else if (pairs.get(pair) !== ids) pairs.set(pair, undefined);
    }
  }
  const idsOf = (row: FeishuMention) => {
    const open = ownerOf(row);
    if (open) return index.id.get(open)?.ids;
    // 重复的部分记录按原组合核对，不让已知分歧连带否定稳定编号。
    // 这里只用于一致性检查，序号归属仍须通过下方的候选人核对。
    const local = localIds(row);
    const pair = mentionPair(local);
    return (pair && pairs.get(pair)) || local;
  };
  // 共用的编号不能关联两人。即使缺少 open_id，另一类编号也可能足以区分他们。
  const aliases = new Set([...index.userId.values(), ...index.unionId.values()]);
  for (const field of ["userId", "unionId"] as const) {
    for (const bucket of index[field].values()) {
      const ids = combineIds(bucket.rows.map(idsOf));
      if (!ids || ids[field] === null) {
        bucket.ambiguous = true;
        // 同一人出现多个附加编号时不能用其反查，只保留可供其他编号核对的归属。
        if (ids?.id) bucket.ids = ids;
      }
    }
  }

  // 只沿尚未确定身份的记录继续查找。遇到明确的人就记为候选并停下，
  // 否则有冲突的员工编号会沿着这个人污染他独有的序号、union_id 和姓名。
  const people = new Map<string, Set<MentionBucket>>();
  const unassigned: Set<MentionBucket>[] = [];
  for (const first of buckets) {
    if (first.ambiguous) continue;
    const linked = new Set([first]);
    const rows = new Set<FeishuMention>();
    const candidates = new Set<string>();
    let touchesConflict = false;
    let hasPartial = false;
    for (const bucket of linked) {
      buckets.delete(bucket);
      for (const row of bucket.rows) {
        if (rows.has(row)) continue;
        rows.add(row);
        const open = ownerOf(row);
        if (open) {
          candidates.add(open);
          continue;
        }
        hasPartial = true;
        for (const field of fields) {
          const related = index[field].get(str(row[field]).trim());
          if (related?.ambiguous) touchesConflict = true;
          else if (related) linked.add(related);
        }
      }
    }
    const [open] = candidates;
    // 部分记录还要核对同类型编号，避免一方缺 open_id 时继承另一方的身份。
    const inconsistent = hasPartial && !combineIds([...rows].map(idsOf));
    // 只有冲突编号的记录不能按节点显示名猜人。若提及表另有独立编号，
    // 且它明确对应唯一姓名，则这条记录仍可单独使用。
    const unresolved =
      !open &&
      touchesConflict &&
      (![...linked].some((entry) => aliases.has(entry)) || mentionValues(rows, "name").size !== 1);
    if (candidates.size > 1 || inconsistent || unresolved) {
      for (const bucket of linked) bucket.ambiguous = true;
      continue;
    }
    if (open) {
      const person = people.get(open) ?? new Set<MentionBucket>();
      people.set(open, person);
      for (const bucket of linked) {
        bucket.openId = open;
        person.add(bucket);
      }
    } else {
      unassigned.push(linked);
    }
  }
  // 相同 open_id 的不同序号可共用已确认的姓名和机器人标记。
  for (const group of [...people.values(), ...unassigned]) {
    // 没有 open_id 时也要区分已关联的记录和仅仅同名、编号碰巧相同的两个人。
    const person = Symbol();
    const members = [...group];
    const all = members.flatMap((bucket) => bucket.rows);
    const ids = combineIds(all, !!members[0]?.openId);
    const omit = all.some(isBot);
    const names = mentionValues(all, "name");
    for (const bucket of members) {
      bucket.person = person;
      // 同一人不同序号可各自带有局部编号。仅核对该序号时保留本行证据，
      // 不把有分歧的值借给其他序号或用于反查。
      const local = bucket.ids;
      bucket.ids = ids;
      if (local && (ids?.userId === null || ids?.unionId === null)) {
        bucket.ids = {
          ...ids,
          ...(ids.userId === null && local.userId && { userId: local.userId }),
          ...(ids.unionId === null && local.unionId && { unionId: local.unionId }),
        };
      }
      bucket.omit = omit;
      const known = names.size > 1 ? mentionValues(bucket.rows, "name") : names;
      if (known.size === 1) bucket.name = [...known][0]!;
    }
  }
  if (botOpenId && !index.id.has(botOpenId)) {
    index.id.set(botOpenId, { rows: [], openId: botOpenId, ids: { id: botOpenId }, omit: true });
  }
  return index;
}

function hasBucket(entry: MentionBucket | undefined): entry is MentionBucket {
  return !!entry;
}

function samePerson(a: MentionBucket, b: MentionBucket) {
  return a === b || (a.person !== undefined && a.person === b.person);
}

/** 无类型的 id 可能同时命中多种编号。只接受已关联到同一人的记录，
 * 或能由节点的其他明确标识区分的记录。不能按查询顺序选人。 */
function resolveBareId(hits: MentionBucket[], typed: MentionBucket[]) {
  if (hits.length < 2) return hits;
  const confirmed = hits.filter((hit) => typed.some((entry) => samePerson(hit, entry)));
  const matches = confirmed.length ? confirmed : hits;
  return matches.every((entry) => samePerson(matches[0]!, entry)) ? matches : undefined;
}

/** 只扫描原文中的完整序号，不在换入的名字里继续替换。没有姓名的提及不能算作正文。 */
function contentReader(
  mentions: FeishuMention[] | undefined,
  locale: ImLocale,
  botOpenId?: string,
) {
  let hasMaterial = false;
  let omittedBot = false;
  const mark = (value: string) => {
    if (!hasMaterial && nonBlank(value)) hasMaterial = true;
  };
  const {
    key: entries,
    id: byOpen,
    userId: byUser,
    unionId: byUnion,
  } = indexMentions(mentions ?? [], botOpenId);
  const keys = [...entries.keys()]
    .sort((a, b) => b.length - a.length)
    .map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = keys.length ? new RegExp(`(?:${keys.join("|")})(?!\\d)`, "g") : undefined;
  const mention: ReadMention = (node, separate) => {
    const nested = node.id && typeof node.id === "object" ? (node.id as Node) : undefined;
    const open = str(node.open_id ?? nested?.open_id).trim();
    const user = str(node.user_id ?? nested?.user_id).trim();
    const union = str(node.union_id ?? nested?.union_id).trim();
    const id = str(node.id).trim();
    // 提及序号也会出现在有类型的字段里。从序号查到的 open_id 并非节点明确指定的本人。
    const openKey = byOpen.has(open) ? undefined : entries.get(open);
    const explicitOpen = openKey ? "" : open;
    const idKey = entries.get(id);
    const employee = byUser.get(user);
    const unified = byUnion.get(union);
    const userKey = employee ? undefined : entries.get(user);
    const unionKey = unified ? undefined : entries.get(union);
    const slots = [openKey, idKey, userKey, unionKey].filter(hasBucket);
    const slot = slots[0];
    const userOpen = !userKey && !employee ? byOpen.get(user) : undefined;
    const typed = [employee ?? userOpen, unified, ...slots].filter(hasBucket);
    const bareOpen = byOpen.get(id);
    // 本行已经列出的编号可以核实序号，即使同一个人另一次提及所带的编号不同。
    const onSlot = slot?.openId && (slot.ids?.userId === id || slot.ids?.unionId === id);
    const matches =
      !id || idKey || onSlot
        ? []
        : resolveBareId([bareOpen, byUser.get(id), byUnion.get(id)].filter(hasBucket), typed);
    const direct = explicitOpen
      ? byOpen.get(explicitOpen)
      : (slot ?? (bareOpen && matches?.includes(bareOpen) ? bareOpen : undefined));
    const aliases = matches ? [...typed, ...matches] : typed;
    // 序号或 open_id 确定的人优先。借用其他行的姓名、机器人标记前，
    // 还要同时核对节点和提及表，不能只看双方有没有 open_id。
    const owner = explicitOpen || direct?.openId || "";
    const extra = aliases.filter((entry) => !entry.ambiguous && !(owner && entry.openId));
    // 已用独立编号确认同一人时，分歧编号只作佐证；序号仍须核对本行的实际值。
    const corroborated = (entry: MentionBucket | undefined) =>
      !slot &&
      entry?.ambiguous &&
      entry.ids?.id &&
      extra.some((row) => row.openId === entry.ids?.id);
    const nodeIds = {
      id: owner,
      ...(!userKey && !userOpen && !corroborated(employee) && { userId: user }),
      ...(!unionKey && !corroborated(unified) && { unionId: union }),
    };
    // 序号关联的编号必须和节点一致。user_id 里放的 open_id 及无类型 id
    // 不在 nodeIds 的员工编号、union_id 中，需要按解析出的实际身份核对。
    // 节点明确给出 open_id 时仍可采用本人的姓名，但不能沿冲突记录借名。
    // 表外 open_id 仍可用唯一的附加编号补名，但不能借用另一个 open_id 或未知编号。
    const unrelatedId = id && !idKey && id !== explicitOpen && (bareOpen || !matches?.length);
    const conflict =
      !matches ||
      (explicitOpen && !direct && unrelatedId) ||
      (explicitOpen && aliases.some((entry) => entry.openId && entry.openId !== explicitOpen)) ||
      (slot &&
        (slot.ambiguous ||
          slots.some((entry) => !samePerson(slot, entry)) ||
          !combineIds([
            nodeIds,
            slot.ids,
            ...(userOpen && !samePerson(slot, userOpen) ? [userOpen.ids] : []),
            ...matches.filter((entry) => !samePerson(slot, entry)).map((entry) => entry.ids),
          ])));
    if (!explicitOpen && conflict) {
      return `[${text(locale, "im.content.someone")}]`;
    }
    const compatible =
      !conflict &&
      combineIds([
        nodeIds,
        ...(direct && owner ? [direct.ids] : []),
        ...extra.map((entry) => entry.ids),
      ]);
    // 独立序号能确认真人时，不沿其他人的编号剔除该提及。仅有节点显示名
    // 则不能覆盖平台标明的机器人身份。
    const directName = owner || compatible ? direct?.name : undefined;
    if (direct?.omit || (!directName && compatible && extra.some((entry) => entry.omit))) {
      omittedBot = true;
      return " ";
    }
    // 两行各给一种编号时，字段不冲突也不能证明是同一个人。没有明确点名时，
    // 不能按编号查询顺序选人，也不能用节点显示名消除两个候选姓名的分歧。
    const names = new Set(extra.map((entry) => entry.name).filter(Boolean));
    const ambiguous = !compatible || names.size > 1 || (aliases.length > 0 && !extra.length);
    const [candidate] = names;
    const label = nonBlank(node.user_name) || nonBlank(node.name);
    const name = directName || (owner && label) || (ambiguous ? "" : candidate || label);
    mark(name);
    const key = !mentions && [open, user, union, id].find((value) => value.startsWith("@_"));
    if (key) return key;
    // 单独的 @ 遇到紧随的英文会拼成选人指令，可能连同附件派到别的房间。
    if (!name) return `[${text(locale, "im.content.someone")}]`;
    // 平台提及的名字到此结束。紧跟的正文不能把 writer 变成另一个成员 writercode。
    return `@${name}${separate ? " " : ""}`;
  };
  const read: ReadValue = (value, separate) => {
    const raw = str(value);
    if (!pattern || !raw) {
      mark(raw);
      return raw;
    }
    let start = 0;
    const rendered = raw.replace(pattern, (key: string, index: number) => {
      mark(raw.slice(start, index));
      start = index + key.length;
      return mention(
        { id: key },
        start === raw.length ? separate : NAME_CONTINUATION.test(raw.slice(start)),
      );
    });
    mark(raw.slice(start));
    return rendered;
  };
  return { read, mention, mark, hasMaterial: () => hasMaterial, omittedBot: () => omittedBot };
}

export function applyMentions(value: string, mentions: FeishuMention[] | undefined): string {
  return contentReader(mentions, "zh-CN").read(value);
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
  const reader = contentReader(options.mentions, locale, options.botOpenId);
  const { read, mention, mark, hasMaterial } = reader;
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
        : renderRawCard(content, locale, reader);
      if (!body && reader.omittedBot())
        return done({ text: text(locale, "im.content.card"), files: [] });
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
            .map((option) => read(option))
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
  mentions?: Array<{
    key?: string;
    id?: string | { open_id?: string; user_id?: string; union_id?: string };
    id_type?: string;
    name?: string;
  }>;
};

/** 查询通常返回单个 ID，事件则可以同时带多种 ID。保留类型和无序号的记录。 */
export function itemMentions(item: FeishuItem): FeishuMention[] {
  return (item.mentions ?? []).map(({ key, id, id_type, name }) => {
    const ids = typeof id === "string" ? { [id_type || "open_id"]: id } : id;
    return {
      key: key ?? "",
      name: name ?? "",
      ...(ids?.open_id && { id: ids.open_id }),
      ...(ids?.user_id && { userId: ids.user_id }),
      ...(ids?.union_id && { unionId: ids.union_id }),
    };
  });
}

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
    mentions: itemMentions(item),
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
