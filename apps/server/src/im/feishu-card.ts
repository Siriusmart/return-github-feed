import { feishuCardAt, linkMentions } from "./im-mentions.js";
import { imLocaleOf, imText } from "./im-texts.js";
import type { ImRich, ImRichImage, ImRichMenuItem } from "./types.js";

/** 卡片 JSON 上限约 30KB；正文留足余量，超出部分由调用方截断并给网页链接 */
export const FEISHU_CARD_BODY_LIMIT = 12_000;
/**
 * 飞书卡片的硬上限（JSON 2.0 结构文档、发送消息接口错误码 230099/11310、200860）：
 * 一张卡片最多 200 个组件和元素（plain_text 这类文本元素也算），整张卡片 JSON 不超过 30KB
 */
export const FEISHU_CARD_MAX_ELEMENTS = 200;
export const FEISHU_CARD_MAX_BYTES = 30 * 1024;
/** 下拉框最多放多少项：每项带一个文本元素，留足余量不碰 200 个元素的上限 */
export const FEISHU_SELECT_MAX_OPTIONS = 80;
/**
 * 「…」（overflow）里最多放几项：文档没写上限，但菜单长了不好找；
 * 选择类（房间、对象）的其余项走下拉框，不走这里
 */
export const FEISHU_OVERFLOW_MAX_OPTIONS = 10;
/** 主操作最多几个按钮横排，再多的收进「…」 */
export const INLINE_ACTIONS_MAX = 3;
/** 渲染时给上限留的余量：按钮回调更新卡片时超限没有退路（发送失败还能退回文字） */
const ELEMENT_BUDGET = FEISHU_CARD_MAX_ELEMENTS - 10;
const BYTE_BUDGET = FEISHU_CARD_MAX_BYTES - 1024;
/** 正文超过这么长就只放前面一段，其余收进折叠面板 */
const BODY_FOLD_AT = 1500;
const BODY_PREVIEW_MAX = 800;
/** 附件超过这么多个就收进折叠面板 */
const ATTACHMENTS_INLINE = 3;
/**
 * 卡片里直接显示几张图：和朋友圈一样的九宫格（一行 3 张、最多三行），手机上一屏看得完。
 * 一条消息的附件最多 10 个，第 10 张收进「还有 1 张图」折叠面板——展开收起由飞书客户端
 * 自己完成，不回调我们的服务，服务挂了也能看全
 */
export const FEISHU_IMAGES_VISIBLE = 9;
/**
 * 一行按钮的估算宽度上限（px）。分栏放不下时飞书不换行、而是把按钮文字截成「rd-…」
 * （真机把窗口拉到手机宽度时 flow 也没换行），所以按估算宽度提前分行，每行按手机卡片
 * 约 290px 的内容宽度来装；估算偏宽，320 实际约 260～280px
 */
const ROW_WIDTH = 320;
const OVERFLOW_WIDTH = 34;

// 图标 token 只用官方常用表里的精确值，写错了图标不渲染
const TONES: Record<ImRich["tone"], { template: string; tag: string; icon: string }> = {
  reply: { template: "blue", tag: "blue", icon: "ai-common_colorful" },
  mention: { template: "wathet", tag: "wathet", icon: "bell_outlined" },
  question: { template: "violet", tag: "violet", icon: "todo_colorful" },
  warning: { template: "orange", tag: "orange", icon: "warning_outlined" },
  danger: { template: "red", tag: "red", icon: "warning-hollow_filled" },
  approval: { template: "yellow", tag: "yellow", icon: "approval_colorful" },
  digest: { template: "grey", tag: "neutral", icon: "chat_outlined" },
};

/** 处理完的卡片：成功变绿、其余（忽略、失效）变灰，按钮全部去掉 */
const RESOLVED_OK = { template: "green", tag: "green", icon: "succeed_filled" };
const RESOLVED_OTHER = { template: "grey", tag: "neutral", icon: "done_outlined" };
/** 已经重新发到下面的卡片：变灰、去掉按钮，图标不换（还没处理完，不打勾） */
const MOVED = { template: "grey", tag: "neutral" };

/** 卡片上不再能操作：处理完了，或者已经重新发到下面（按钮只留在下面那张上） */
const settled = (rich: ImRich) => Boolean(rich.resolved || rich.moved);

/**
 * 卡片 Markdown 会解析 <font>、<at> 等标签：正文里的尖括号（代码块之外）转成实体，
 * 避免 Agent 回复里的 HTML/泛型被当成卡片标签吃掉或让整张卡片发送失败。
 */
export function escapeCardMarkdown(markdown: string): string {
  const parts = markdown.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/g);
  return parts
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part
            .replace(/</g, "&#60;")
            // 行首（可带缩进）的 > 是引用语法，保留
            .replace(/(^|\n)([ \t]*)>|>/g, (match, start?: string, indent?: string) =>
              start !== undefined ? `${start}${indent ?? ""}>` : "&#62;",
            ),
    )
    .join("");
}

/**
 * 正文（含合并推送的各段）：转义尖括号后，把要变成真提及的 @名字（rich.mentions）换成 <at id=…></at>。
 * 其余 @ 推送前已经换成全角 ＠，不会被认成提及
 */
function cardBody(rich: ImRich, text: string): string {
  return linkMentions(escapeCardMarkdown(text), rich.mentions, feishuCardAt);
}

/** 卡片标题等纯文本字段：去掉换行、限制长度 */
function plainText(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max
    ? `${single.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…`
    : single;
}

/**
 * 正文字号：桌面端和网页一样是 normal，手机上大一号（heading），和聊天里的文字一样大。
 * 卡片 config.style.text_size 里定义，正文、字段值的 Markdown 都用它；灰色小字仍是 notation
 */
const TEXT_SIZE = "normal_v2";
const CARD_STYLE = {
  text_size: { [TEXT_SIZE]: { default: "normal", pc: "normal", mobile: "heading" } },
};
const HEADER_PADDING = "12px 16px 12px 16px";
const BODY_PADDING = "14px 16px 12px 16px";
const BODY_SPACING = "12px";

function markdown(content: string, extra: Record<string, unknown> = {}) {
  return { tag: "markdown", content, text_size: TEXT_SIZE, ...extra };
}

/** 灰色小字一行（说明、脚注） */
function notation(content: string, extra: Record<string, unknown> = {}) {
  return markdown(content, { text_size: "notation", ...extra });
}

const grey = (text: string) => `<font color='grey'>${text}</font>`;

/** 图标 token 只用官方常用表里的精确值，写错了图标不渲染 */
function icon(token: string, color?: string) {
  return { tag: "standard_icon", token, ...(color ? { color } : {}) };
}

type Element = Record<string, unknown>;

/** 分栏里的一列：给了 weight 就按比例占满剩下的宽度，否则按内容宽 */
function column(
  elements: Element[],
  { weight, valign = "center", ...extra }: { weight?: number; valign?: string } & Element = {},
): Element {
  return {
    tag: "column",
    width: weight ? "weighted" : "auto",
    ...(weight ? { weight } : {}),
    vertical_align: valign,
    elements,
    ...extra,
  };
}

function columnSet(columns: Element[], spacing = "8px"): Element {
  return { tag: "column_set", flex_mode: "none", horizontal_spacing: spacing, columns };
}

/** 一行里撑开中间的空白：左边的按钮靠左、右边的链接靠右 */
const spacer = () => column([markdown("")], { weight: 1 });

/** 卡片回调里认这个字段：只处理我们自己发出的按钮 */
export const CARD_ACTION_KEY = "hive";
/** 表单里「其它答案」输入框与选项勾选框的字段名 */
export const OTHER_FIELD = "other";
export const OPTION_FIELD_PREFIX = "opt_";
export const SESSION_TITLE_FIELD = "session_title";
export const SESSION_SUBMIT = "session_submit";

const STEP_ICONS: Record<NonNullable<ImRich["steps"]>[number]["state"], string> = {
  queued: "⏳",
  running: "🔄",
  waiting: "❓",
  done: "✅",
  failed: "⚠️",
};

/** 估算一段文字在小号按钮里的宽度（px）：中文、全角约 14px，emoji 约 18px，英文数字 7.5～9px */
export function textWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x1f000) width += 18;
    else if (code >= 0x2e80) width += 14;
    else if (/[A-Z0-9#@%&MW]/.test(char)) width += 9;
    else width += 7.5;
  }
  return width;
}

/** 小号按钮：左右内边距加边框约 26px，带图标再加约 18px */
const buttonWidth = (label: string, withIcon = false) =>
  textWidth(label) + 26 + (withIcon ? 18 : 0);

function button(
  label: string,
  value: Record<string, string>,
  type: string,
  iconToken?: string,
): { element: Record<string, unknown>; width: number } {
  const content = plainText(label, 40);
  return {
    element: {
      tag: "button",
      text: { tag: "plain_text", content },
      type,
      size: "small",
      ...(iconToken ? { icon: icon(iconToken) } : {}),
      behaviors: [{ type: "callback", value: { [CARD_ACTION_KEY]: "1", ...value } }],
    },
    width: buttonWidth(content, Boolean(iconToken)),
  };
}

/** 去网页的文字按钮（带链接图标）：放在一行的右边。地址不是 http(s) 时不放 */
function webButton(url: string, label: string): { element: Element; width: number } | undefined {
  if (!/^https?:\/\//i.test(url)) return undefined;
  const content = plainText(label, 40);
  return {
    element: {
      tag: "button",
      text: { tag: "plain_text", content },
      type: "text",
      size: "small",
      icon: icon("link-copy_outlined"),
      behaviors: [{ type: "open_url", default_url: url }],
    },
    width: buttonWidth(content, true),
  };
}

function linkButton(link: NonNullable<ImRich["link"]>): {
  element: Record<string, unknown>;
  width: number;
} {
  const content = plainText(link.label, 40);
  return {
    element: {
      tag: "button",
      text: { tag: "plain_text", content },
      type: "primary_filled",
      size: "small",
      behaviors: [{ type: "open_url", default_url: link.url }],
    },
    width: buttonWidth(content),
  };
}

/**
 * 收起来的一组操作：选项的 value 就是按钮原本的回传值（JSON），
 * 回调里由 normalizeCardAction 还原成和点按钮一样的动作。「…」和下拉框共用这套回传
 */
function optionList(items: ImRichMenuItem[], max: number) {
  return items.slice(0, max).map((item) => ({
    text: { tag: "plain_text", content: plainText(item.label, 60) },
    value: JSON.stringify(item.value),
  }));
}

const MORE_BEHAVIORS = [{ type: "callback", value: { [CARD_ACTION_KEY]: "1", do: "more" } }];

/** 按钮行末尾的「…」：点开是一列次要操作 */
function overflow(items: ImRichMenuItem[]): Record<string, unknown> {
  return {
    tag: "overflow",
    options: optionList(items, FEISHU_OVERFLOW_MAX_OPTIONS),
    behaviors: MORE_BEHAVIORS,
  };
}

/** 选项多了收不下的放进一个下拉框 */
function moreSelect(more: NonNullable<ImRich["more"]>): Record<string, unknown> {
  return {
    tag: "select_static",
    placeholder: { tag: "plain_text", content: plainText(more.placeholder, 40) },
    width: "fill",
    behaviors: MORE_BEHAVIORS,
    options: optionList(more.actions, FEISHU_SELECT_MAX_OPTIONS),
  };
}

/** 一排紧凑按钮：放进分栏里横向排开，窄屏自动换行 */
function buttonRow(elements: Array<Record<string, unknown>>) {
  return {
    tag: "column_set",
    flex_mode: "flow",
    horizontal_spacing: "8px",
    columns: elements.map((element) => ({
      tag: "column",
      width: "auto",
      vertical_align: "center",
      elements: [element],
    })),
  };
}

/**
 * 按钮排成几行：按估算宽度装行，装不下另起一行；「…」跟在最后一行末尾。
 * 每行按手机宽度装，分栏再设成 flow 兜底，不会挤爆
 */
export function buttonLayout(
  buttons: Array<{ element: Record<string, unknown>; width: number }>,
  menu?: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const rows: Array<Array<Record<string, unknown>>> = [];
  let row: Array<Record<string, unknown>> = [];
  let used = 0;
  const place = (element: Record<string, unknown>, width: number) => {
    if (row.length && used + 8 + width > ROW_WIDTH) {
      rows.push(row);
      row = [];
      used = 0;
    }
    used += (row.length ? 8 : 0) + width;
    row.push(element);
  };
  for (const item of buttons) place(item.element, item.width);
  if (menu) place(menu, OVERFLOW_WIDTH);
  if (row.length) rows.push(row);
  return rows.map(buttonRow);
}

/**
 * 折叠面板（默认收起）：标题前一个「›」，展开时转成「⌄」。内容默认缩进到和标题文字对齐；
 * 放图片时不缩进（flush），展开后的方格和面板上面那组一样宽
 */
function foldPanel(
  title: string,
  elements: Array<Record<string, unknown>>,
  { expanded = false, flush = false }: { expanded?: boolean; flush?: boolean } = {},
) {
  return {
    tag: "collapsible_panel",
    expanded,
    header: {
      title: { tag: "markdown", content: title },
      vertical_align: "center",
      padding: "2px 0px 2px 0px",
      icon: { tag: "standard_icon", token: "right-small-ccm_outlined", size: "16px 16px" },
      icon_position: "left",
      icon_expanded_angle: 90,
    },
    vertical_spacing: "8px",
    padding: flush ? "4px 0px 4px 0px" : "4px 0px 4px 20px",
    elements,
  };
}

/**
 * 长正文分成「先看的一段」和「收起来的其余部分」：只在代码块外、表格外的行尾切，
 * 优先切在空行（段落之间），两段各自都是完整的 Markdown。切不出合适的位置就不折叠
 */
export function splitLongBody(
  text: string,
  foldAt = BODY_FOLD_AT,
  previewMax = BODY_PREVIEW_MAX,
): { head: string; rest?: string } {
  if (text.length <= foldAt) return { head: text };
  const lines = text.split("\n");
  let fence = false;
  let offset = 0;
  let paragraph = -1;
  let line = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const current = lines[index]!;
    if (/^\s*(```|~~~)/.test(current)) fence = !fence;
    offset += current.length + 1;
    if (offset > previewMax) break;
    // 越靠后越好：后面的切点会覆盖前面的；只有前面一段能切时（比如后面是一整块代码）也照切
    if (fence) continue;
    const next = lines[index + 1] ?? "";
    if (/^\s*\|/.test(current) && /^\s*\|/.test(next)) continue;
    if (current.trim() === "" || next.trim() === "") paragraph = offset;
    else if (!/^\s*([-*+]|\d+\.)\s/.test(next)) line = offset;
  }
  const cut = paragraph > 0 ? paragraph : line;
  if (cut <= 0) {
    // 一整段没有换行：在代码块外的句号处切
    if (/```|~~~/.test(text.slice(0, previewMax))) return { head: text };
    const window = text.slice(0, previewMax);
    const sentence = Math.max(
      ...["。", "！", "？", ". ", "! ", "? "].map((mark) => {
        const at = window.lastIndexOf(mark);
        return at >= previewMax / 4 ? at + mark.length : -1;
      }),
    );
    if (sentence <= 0) return { head: text };
    return { head: text.slice(0, sentence).trimEnd(), rest: text.slice(sentence).trimStart() };
  }
  return { head: text.slice(0, cut).trimEnd(), rest: text.slice(cut).replace(/^\n+/, "") };
}

/**
 * 提问的一个选项：整行描边圆角框，字母紫色加粗，整句看得全。readonly（已答、已结束、不能在卡片上作答）
 * 时同样的框但点不了；选中的绿边、写「✓ A」
 */
function optionBox(
  option: { key: string; label: string },
  { chosen = false, readonly = false }: { chosen?: boolean; readonly?: boolean },
): Element {
  const letter = chosen
    ? `<font color='green'>**✓ ${option.key}**</font>`
    : `<font color='violet'>**${option.key}**</font>`;
  return {
    tag: "interactive_container",
    width: "fill",
    has_border: true,
    border_color: chosen ? "green" : "grey",
    corner_radius: "8px",
    padding: "9px 12px 9px 12px",
    // 只读的框不带 behaviors：点了没反应
    ...(readonly
      ? {}
      : {
          behaviors: [
            { type: "callback", value: { [CARD_ACTION_KEY]: "1", do: "answer", key: option.key } },
          ],
        }),
    elements: [markdown(`${letter}\u3000${escapeCardMarkdown(plainText(option.label, 300))}`)],
  };
}

/** 表单自己的横排在飞书里不生效，输入框和提交按钮用分栏并排。 */
function formRow(
  field: { name: string; placeholder: string; maxLength: number },
  submit: { name: string; label: string },
): Element {
  const input = {
    tag: "input",
    name: field.name,
    placeholder: { tag: "plain_text", content: field.placeholder },
    max_length: field.maxLength,
    width: "fill",
  };
  const button = {
    tag: "button",
    text: { tag: "plain_text", content: submit.label },
    type: "primary_filled",
    form_action_type: "submit",
    name: submit.name,
  };
  return columnSet([column([input], { weight: 1 }), column([button])]);
}

/** 提问的选项：单选每项一行可点的框，多选是勾选框加提交，都能另填「其它」；已答或不能交互时是只读的框 */
function choiceElements(rich: ImRich): Array<Record<string, unknown>> {
  const locale = imLocaleOf(rich.locale);
  const options = rich.options ?? [];
  const selected = new Set(rich.selected ?? []);
  if (!rich.choice || settled(rich)) {
    return options.map((option) =>
      optionBox(option, { chosen: selected.has(option.key), readonly: true }),
    );
  }
  // 只认选项的单选题（Agent 执行中的选择题）：没有「其它」输入框，点一项就交
  if (rich.choice.other === false && !rich.choice.multiple) {
    return options.map((option) => optionBox(option, {}));
  }
  const otherRow = formRow(
    { name: OTHER_FIELD, placeholder: imText(locale, "im.card.otherAnswer"), maxLength: 1000 },
    { name: "answer_submit", label: imText(locale, "im.button.submit") },
  );
  if (rich.choice.multiple) {
    return [
      {
        tag: "form",
        name: "answer_form",
        vertical_spacing: "8px",
        elements: [
          ...options.map((option) => ({
            tag: "checker",
            name: `${OPTION_FIELD_PREFIX}${option.key}`,
            checked: false,
            text: { tag: "plain_text", content: plainText(`${option.key}. ${option.label}`, 100) },
          })),
          otherRow,
        ],
      },
    ];
  }
  return [
    ...options.map((option) => optionBox(option, {})),
    { tag: "form", name: "answer_form", elements: [otherRow] },
  ];
}

const OTHER_ROOM = { template: "orange", tag: "orange" };

/** 单独截短房间名，给子会话留出空间。只有房间时仍沿用原来的长度。 */
function roomLabel(room: string): string {
  const separator = " › ";
  const index = room.indexOf(separator);
  if (index < 0) return plainText(room, 24);
  const name = plainText(room.slice(0, index), 40);
  const title = plainText(
    room.slice(index + separator.length),
    80 - name.length - separator.length,
  );
  return name + separator + title;
}

/** 一句话说清是哪个房间的哪张卡片：「房间｜谁在做什么」（「还有 1 件等你处理：…」这类文字里用） */
export function cardTitle(rich: Pick<ImRich, "title" | "room">): string {
  if (!rich.room) return plainText(rich.title, 80);
  return `${roomLabel(rich.room)}｜${plainText(rich.title, 56)}`;
}

/** 标题栏副标题：房间放最前（「build · #11088 · 19:12」），没有副标题时就是房间名 */
function headerSubtitle(rich: Pick<ImRich, "room" | "subtitle" | "sessionForm">): string {
  const room = rich.room ? roomLabel(rich.room) : "";
  const subtitle =
    rich.sessionForm && rich.subtitle?.includes(" › ")
      ? roomLabel(rich.subtitle)
      : plainText(rich.subtitle ?? "", 80);
  if (!room || subtitle === room) return subtitle;
  return subtitle ? `${room} · ${subtitle}` : room;
}

/** 网页链接：飞书 Markdown 只认 http(s)；括号、空格编码掉，免得截断链接 */
function linkMarkdown(link: NonNullable<ImRich["link"]>): string | undefined {
  if (!/^https?:\/\//i.test(link.url)) return undefined;
  const url = link.url.replace(/[()\s<>]/g, (char) => encodeURIComponent(char));
  const label = plainText(link.label, 40).replace(/[[\]<>]/g, "");
  return `[${label}](${url})`;
}

/** 卡片里有几个组件和元素：凡是带 tag 的对象都算（和飞书的计数口径一致，偏保守） */
export function countCardElements(node: unknown): number {
  if (Array.isArray(node))
    return node.reduce<number>((sum, item) => sum + countCardElements(item), 0);
  if (!node || typeof node !== "object") return 0;
  // 多图混排里的每张图没有 tag，也按一个算（飞书怎么算没写明，宁可多算）
  const item = node as { tag?: unknown; img_key?: unknown };
  let count = typeof item.tag === "string" || typeof item.img_key === "string" ? 1 : 0;
  for (const value of Object.values(node)) {
    if (value && typeof value === "object") count += countCardElements(value);
  }
  return count;
}

type BuildOptions = {
  /** 合并推送每节右侧的「…」 */
  sectionMenus: boolean;
  /** 合并推送各节的图片放不下：改成只列名字 */
  dropSectionImages?: boolean;
  /** 正文后的图片也放不下（最后的退路）：改成只列名字 */
  dropImages?: boolean;
  /** 各节合成一段 Markdown（项数太多时省元素） */
  compactSections: boolean;
  /** 按字节截短后的正文、灰底块的正文、各节正文 */
  body?: string;
  quote?: string;
  sectionBodies?: string[];
  cut?: boolean;
};

/**
 * 单张竖图（高 ÷ 宽超过这个）不撑满宽度：桌面端卡片宽，撑满后一张手机截图要占好几屏。
 * 改成固定 TALL_IMAGE_WIDTH 宽、按比例的高（最高 16:9，再长从顶上裁），点开看全图
 */
const TALL_IMAGE_RATIO = 1.3;
const TALL_IMAGE_WIDTH = 240;
const TALL_IMAGE_MAX_RATIO = 16 / 9;

/** 单张图的尺寸：不知道宽高或不是竖图时撑满宽度（太长的飞书自己从顶上裁到 16:9） */
function singleImageSize(image: ImRichImage): string {
  const ratio = image.width && image.height ? image.height / image.width : 0;
  if (ratio < TALL_IMAGE_RATIO) return "stretch";
  const height = Math.round(TALL_IMAGE_WIDTH * Math.min(ratio, TALL_IMAGE_MAX_RATIO));
  return `${TALL_IMAGE_WIDTH}px ${height}px`;
}

/**
 * 一串图怎么排（和朋友圈一样）：1 张是紧跟正文的大图（宽图撑满宽度，竖图固定宽、从顶上裁，
 * 点开看全图）；2 张一行两张；4 张两行、每行两张；3 张和 5～9 张一行三张往下排。
 * thumbnails：折叠面板里剩下的那几张，哪怕只有 1 张也排成和上面一样大的小方格
 */
function imageGrid(images: ImRichImage[], thumbnails = false): Record<string, unknown> {
  if (images.length === 1 && !thumbnails) {
    const image = images[0]!;
    return {
      tag: "img",
      img_key: image.key,
      alt: { tag: "plain_text", content: plainText(image.name, 60) },
      scale_type: "crop_top",
      size: singleImageSize(image),
      corner_radius: "8px",
      preview: true,
    };
  }
  return {
    tag: "img_combination",
    combination_mode:
      !thumbnails && (images.length === 2 || images.length === 4) ? "bisect" : "trisect",
    corner_radius: "8px",
    img_list: images.map((image) => ({ img_key: image.key })),
  };
}

/**
 * 卡片里的一串图（正文后面的、合并推送每节的）：前 9 张按九宫格直接显示；再多（只有 10 张时）
 * 收进「还有 N 张图」折叠面板，点开是飞书客户端本地展开、不回调服务。
 * expanded：面板一开始就展开（旧卡片点了翻页按钮、换成这种排法时用）
 */
function imageGroups(
  images: ImRichImage[],
  locale: ReturnType<typeof imLocaleOf>,
  expanded = false,
  /** 每个顶层组件额外的属性（合并推送里缩进到和名字对齐的 margin） */
  extra: Element = {},
): Array<Record<string, unknown>> {
  if (!images.length) return [];
  const shown = images.slice(0, FEISHU_IMAGES_VISIBLE);
  const rest = images.slice(FEISHU_IMAGES_VISIBLE);
  return [
    { ...imageGrid(shown), ...extra },
    ...(rest.length
      ? [
          {
            ...foldPanel(
              grey(imText(locale, "im.card.moreImages", { count: rest.length })),
              [imageGrid(rest, true)],
              { expanded, flush: true },
            ),
            ...extra,
          },
        ]
      : []),
  ];
}

/** 放不下的图退回只列名字：和合并推送里附件那一行同样写法 */
function imageNameLines(locale: ReturnType<typeof imLocaleOf>, images: ImRichImage[]): string[] {
  return images.map(
    (image) =>
      `📎 ${imText(locale, "im.message.attachment", { name: image.name, size: image.size }).replace(/^· /, "")}`,
  );
}

function sectionTitle(section: NonNullable<ImRich["sections"]>[number]): string {
  const title = section.sender?.name ?? section.title;
  const subtitle = section.sender?.meta ?? section.subtitle;
  return `**${escapeCardMarkdown(plainText(title, 80))}**${tagMarkdown(section.sender?.tags ?? [])}${
    subtitle ? `\u3000${grey(escapeCardMarkdown(plainText(subtitle, 80)))}` : ""
  }`;
}

/** 名字后面的小标签：<text_tag> 的颜色只用我们自己定的几种 */
function tagMarkdown(tags: Array<{ text: string; color: string }>): string {
  return tags
    .map(
      (tag) =>
        ` <text_tag color='${tag.color.replace(/[^\w-]/g, "")}'>${escapeCardMarkdown(plainText(tag.text, 20))}</text_tag>`,
    )
    .join("");
}

/** 圆形头像：点了不放大 */
function avatarImage(key: string, size: number): Element {
  return {
    tag: "img",
    img_key: key,
    size: `${size}px ${size}px`,
    corner_radius: "50%",
    scale_type: "crop_center",
    preview: false,
  };
}

/** 一节右侧的操作：只有一项（比如「继续问它」）就直接是个带图标的文字按钮，不用点开「…」再选 */
function sectionMenu(menu: ImRichMenuItem[]): Element {
  return menu.length === 1
    ? button(menu[0]!.label, menu[0]!.value, "primary_text", actionIcon(menu[0]!.value)).element
    : overflow(menu);
}

/** 合并推送里一条的开头：小头像、名字、灰字序号时间，右边「继续问它」；正文缩进到和名字对齐 */
const SECTION_AVATAR = 20;
const SECTION_INDENT = "0px 0px 0px 28px";

function sectionElements(
  rich: ImRich,
  options: BuildOptions,
  hasContentAbove: boolean,
): Array<Record<string, unknown>> {
  const sections = rich.sections ?? [];
  const locale = imLocaleOf(rich.locale);
  const dropImages = options.compactSections || options.dropSectionImages || options.dropImages;
  const bodyOf = (index: number) => {
    const body = options.sectionBodies?.[index] ?? sections[index]!.body;
    const images = sections[index]!.images ?? [];
    // 图片放不下：名字接在这一节正文后面
    return dropImages && images.length
      ? [body, ...imageNameLines(locale, images)].filter(Boolean).join("\n")
      : body;
  };
  if (options.compactSections) {
    if (!sections.length) return [];
    return [
      markdown(
        sections
          .map((section, index) => `${sectionTitle(section)}\n${cardBody(rich, bodyOf(index))}`)
          .join("\n<hr>\n"),
      ),
    ];
  }
  const elements: Array<Record<string, unknown>> = [];
  for (const [index, section] of sections.entries()) {
    const body = cardBody(rich, bodyOf(index));
    if (section.fold) {
      elements.push(foldPanel(sectionTitle(section), [markdown(body)]));
      continue;
    }
    const menu = options.sectionMenus && !settled(rich) ? (section.menu ?? []) : [];
    if (section.sender) {
      // 一条条挨着排、不加分隔线：头像和名字已经分得开
      const key = section.sender.avatarKey;
      const indent = key ? { margin: SECTION_INDENT } : {};
      elements.push(
        columnSet(
          [
            ...(key ? [column([avatarImage(key, SECTION_AVATAR)])] : []),
            column([markdown(sectionTitle(section))], { weight: 1 }),
            ...(menu.length ? [column([sectionMenu(menu)])] : []),
          ],
          "8px",
        ),
      );
      if (body.trim()) elements.push(markdown(body, indent));
      if (!dropImages && section.images?.length) {
        elements.push(...imageGroups(section.images, locale, false, indent));
      }
      continue;
    }
    if (index > 0 || hasContentAbove) elements.push({ tag: "hr" });
    elements.push(
      menu.length
        ? columnSet([
            column([markdown(sectionTitle(section))], { weight: 1 }),
            column([sectionMenu(menu)]),
          ])
        : markdown(sectionTitle(section)),
    );
    if (body.trim()) elements.push(markdown(body));
    if (!dropImages && section.images?.length) {
      elements.push(...imageGroups(section.images, locale));
    }
  }
  return elements;
}

/** 卡片最底下的「还有 N 件等你处理」：分隔线下一行小字，右边一个小按钮（能收回调时） */
function pendingElements(pending: NonNullable<ImRich["pending"]>): Array<Record<string, unknown>> {
  const link = pending.link ? linkMarkdown(pending.link) : undefined;
  const line = notation(
    [grey(escapeCardMarkdown(plainText(pending.text, 120))), link]
      .filter(Boolean)
      .join(grey(" · ")),
  );
  if (!pending.action) return [{ tag: "hr" }, line];
  return [
    { tag: "hr" },
    {
      tag: "column_set",
      flex_mode: "none",
      horizontal_spacing: "8px",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "center",
          elements: [line],
        },
        {
          tag: "column",
          width: "auto",
          vertical_align: "center",
          elements: [button(pending.action.label, pending.action.value, "default").element],
        },
      ],
    },
  ];
}

/** 按钮前的图标：中枢给了就用给的，否则按动作认（「继续问它」） */
const ACTION_ICONS: Record<string, string> = { follow: "reply-cn_outlined" };
const actionIcon = (value: Record<string, string>, explicit?: string) =>
  explicit ?? ACTION_ICONS[value.do ?? ""];

type Action = NonNullable<ImRich["actions"]>[number];

/** 主操作按钮的样式：危险的红色，标了 primary 的（或没标样式的第一个）是实心主按钮，其余普通 */
function actionButton(action: Action, index: number, picker: boolean) {
  const type =
    action.style === "danger"
      ? "danger"
      : action.style === "primary" || (!action.style && index === 0 && !picker)
        ? "primary_filled"
        : "default";
  return button(action.label, action.value, type, actionIcon(action.value, action.icon));
}

/**
 * 不画标题栏的卡片：房间消息（有发送者），和由房间消息合成的合并推送。安静的默认——
 * 颜色只留给要你动手的卡片（提问、放行、失败）
 */
function isBare(rich: ImRich): boolean {
  if (rich.sender) return true;
  return rich.tone === "digest" && Boolean(rich.sections?.some((section) => section.sender));
}

/** 其它房间的卡片在名字（或合并推送的标题）后面挂一个橙色「#房间」 */
const otherRoomTags = (rich: ImRich) =>
  rich.otherRoom ? [{ text: `#${rich.otherRoom.name}`, color: "orange" }] : [];

/** 房间消息的第一行：32px 圆形头像｜加粗名字 + 标签，下一行灰字「build · #11110 · 19:53」 */
function senderRow(rich: ImRich, sender: NonNullable<ImRich["sender"]>): Element {
  const tags = [...(sender.tags ?? []), ...otherRoomTags(rich)];
  const meta =
    rich.source && sender.meta.includes(" › ")
      ? roomLabel(sender.meta)
      : plainText(sender.meta, 80);
  return columnSet(
    [
      ...(sender.avatarKey ? [column([avatarImage(sender.avatarKey, 32)])] : []),
      column(
        [
          markdown(`**${escapeCardMarkdown(plainText(sender.name, 40))}**${tagMarkdown(tags)}`),
          notation(grey(escapeCardMarkdown(meta))),
        ],
        { weight: 1, vertical_spacing: "0px" },
      ),
    ],
    "10px",
  );
}

/** 合并推送的第一行：左边「3 条新消息」，右边灰字「build · 19:30 – 19:36」，下面一条分隔线 */
function digestHeading(rich: ImRich): Element[] {
  const right = headerSubtitle(rich);
  return [
    columnSet([
      column(
        [
          markdown(
            `**${escapeCardMarkdown(plainText(rich.title, 60))}**${tagMarkdown(otherRoomTags(rich))}`,
            { text_size: "heading" },
          ),
        ],
        { weight: 1 },
      ),
      ...(right ? [column([notation(grey(escapeCardMarkdown(right)))])] : []),
    ]),
    { tag: "hr" },
  ];
}

/**
 * 处理完（或已移到下方）的卡片：按钮那行换成分隔线 + 一行带图标的结论（成功绿色打勾，其余灰色），
 * 说明（谁在飞书上点的、谁答了什么、收回的原因）跟在后面；右边「网页查看」
 */
function conclusionRow(
  rich: ImRich,
  locale: ReturnType<typeof imLocaleOf>,
  note: string,
): Element[] {
  const resolved = rich.resolved;
  const label = escapeCardMarkdown(plainText(resolved?.text ?? rich.moved?.text ?? "", 40));
  const text = `${resolved?.ok ? `<font color='green'>${label}</font>` : grey(label)}${
    note ? `\u3000${grey(escapeCardMarkdown(plainText(note, 300)))}` : ""
  }`;
  const left = markdown(
    text,
    resolved
      ? { icon: resolved.ok ? icon("succeed_filled", "green") : icon("done_outlined", "grey") }
      : {},
  );
  const web = rich.link ? webButton(rich.link.url, imText(locale, "im.link.view")) : undefined;
  return [
    { tag: "hr" },
    web ? columnSet([column([left], { weight: 1 }), column([web.element])]) : left,
  ];
}

/**
 * 房间消息卡片的底部：分隔线 + 一行 [灰字「直接打字会发给 rd-claude」][继续问它][网页][…]。
 * 第一个「继续问它」放成文字按钮，其余操作（切到别的房间）和次要操作收进「…」
 * （卡片的 Agent 已经是对话对象时，中枢把「继续问它」放进「…」，灰字写「直接打字就是接着问它」）。
 * 没开卡片回调（没有当前对象、没有按钮）时退回原来的写法：最底下一行网页链接
 */
function bareFooter(rich: ImRich, locale: ReturnType<typeof imLocaleOf>): Element[] {
  const actions = rich.actions ?? [];
  const inline = actions.filter((action) => action.value.do === "follow").slice(0, 1);
  const menu = [
    ...actions
      .filter((action) => !inline.includes(action))
      .map(({ label, value }) => ({ label, value })),
    ...(rich.menu ?? []),
  ];
  const footer = rich.footer
    ? notation(grey(escapeCardMarkdown(plainText(rich.footer, 120))))
    : undefined;
  if (!footer && !inline.length && !menu.length) {
    const link = rich.link ? linkMarkdown(rich.link) : undefined;
    return link ? [notation(link)] : [];
  }
  const digest = !rich.sender;
  const web = rich.link
    ? webButton(rich.link.url, imText(locale, digest ? "im.link.view" : "im.card.web"))
    : undefined;
  return [
    { tag: "hr" },
    columnSet([
      footer ? column([footer], { weight: 1 }) : spacer(),
      ...inline.map((action) =>
        column([
          button(action.label, action.value, "primary_text", actionIcon(action.value, action.icon))
            .element,
        ]),
      ),
      ...(web ? [column([web.element])] : []),
      ...(menu.length ? [column([overflow(menu)])] : []),
    ]),
  ];
}

/**
 * 提醒类卡片（失败、暂停、待批准，带结构化字段的）的操作行：带图标的小按钮靠左，
 * 右边「到网页处理」。估算放不下一行时退回普通的按钮排法（链接回到最底下一行）
 */
function alertActions(rich: ImRich): Element[] | undefined {
  const actions = rich.actions ?? [];
  if (!actions.length) return undefined;
  const inline = actions
    .slice(0, INLINE_ACTIONS_MAX)
    .map((action, index) => actionButton(action, index, false));
  const menu = [...actions.slice(INLINE_ACTIONS_MAX), ...(rich.menu ?? [])];
  const web =
    rich.link && !rich.link.button ? webButton(rich.link.url, rich.link.label) : undefined;
  const width =
    inline.reduce((sum, item) => sum + item.width + 8, 0) +
    (web ? web.width + 8 : 0) +
    (menu.length ? OVERFLOW_WIDTH : 0);
  if (width > ROW_WIDTH) return undefined;
  return [
    columnSet([
      ...inline.map((item) => column([item.element])),
      spacer(),
      ...(web ? [column([web.element])] : []),
      ...(menu.length ? [column([overflow(menu)])] : []),
    ]),
  ];
}

/** 灰底圆角块：上面一行灰色小标签，下面是正文 */
function quoteBlock(quote: NonNullable<ImRich["quote"]>): Element {
  return {
    tag: "interactive_container",
    width: "fill",
    background_style: "grey-50",
    corner_radius: "8px",
    padding: "10px 12px 10px 12px",
    vertical_spacing: "2px",
    // 只是一块圆角底色：不带 behaviors 就点不了（交互容器是飞书里唯一能画圆角底色的容器，官方模板也这样用）
    elements: [
      notation(grey(escapeCardMarkdown(plainText(quote.label, 40)))),
      markdown(escapeCardMarkdown(quote.text)),
    ],
  };
}

/** 结构化字段：两列一行，标签是灰色小字、值在下面（像飞书「告警」模板） */
function fieldRows(fields: NonNullable<ImRich["fields"]>): Element[] {
  const rows: Element[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    rows.push(
      columnSet(
        fields
          .slice(index, index + 2)
          .map((field) =>
            column(
              [
                notation(grey(escapeCardMarkdown(plainText(field.label, 40)))),
                markdown(escapeCardMarkdown(field.value)),
              ],
              { weight: 1, valign: "top", vertical_spacing: "2px" },
            ),
          ),
        "12px",
      ),
    );
  }
  return rows;
}

function build(rich: ImRich, options: BuildOptions): Record<string, unknown> {
  const locale = imLocaleOf(rich.locale);
  const done = settled(rich);
  const bare = isBare(rich);
  const alert = Boolean(rich.quote || rich.fields?.length);
  const question = Boolean(rich.options?.length);
  const base = rich.resolved
    ? rich.resolved.ok
      ? RESOLVED_OK
      : RESOLVED_OTHER
    : rich.moved
      ? { ...MOVED, icon: TONES[rich.tone].icon }
      : TONES[rich.tone];
  // 其他房间的卡片换成橙色，一眼分出不是当前房间；失败（红色）、已处理、已移到下方的颜色不变
  const tone =
    rich.otherRoom && !done && rich.tone !== "danger" ? { ...base, ...OTHER_ROOM } : base;
  const status = rich.resolved?.text ?? rich.moved?.text ?? rich.tag;
  const tags = [...otherRoomTags(rich), ...(status ? [{ text: status, color: tone.tag }] : [])];
  const elements: Array<Record<string, unknown>> = [];
  if (bare) elements.push(...(rich.sender ? [senderRow(rich, rich.sender)] : digestHeading(rich)));
  // 群里推送 @ 发起人：open_id 只含字母数字下划线和连字符，其余字符一律去掉，免得拼出别的标签
  const ats = (rich.atUsers ?? [])
    .filter((user) => user.id.replace(/[^\w-]/g, ""))
    .map(feishuCardAt)
    .join(" ");
  if (ats) elements.push(markdown(ats));
  const body = options.body ?? rich.body;
  if (body?.trim()) {
    // 长正文先放前面一段，其余收进折叠面板，按钮不至于沉到好几屏以下
    const { head, rest } = splitLongBody(body);
    elements.push(markdown(cardBody(rich, head)));
    if (rest) {
      elements.push(
        foldPanel(grey(imText(locale, "im.card.rest", { count: rest.length })), [
          markdown(cardBody(rich, rest)),
        ]),
      );
    }
  }
  // 图片紧跟正文：点了放大，多了其余收进折叠面板
  if (!options.dropImages) {
    elements.push(...imageGroups(rich.images ?? [], locale, rich.imagesExpanded));
  }
  // 任务原文、要做的事放灰底块，原因、谁发的这些放成字段；afterFields 的块排在字段后面
  const quote = rich.quote ? { ...rich.quote, text: options.quote ?? rich.quote.text } : undefined;
  if (quote && !quote.afterFields) elements.push(quoteBlock(quote));
  if (rich.fields?.length) elements.push(...fieldRows(rich.fields));
  if (quote?.afterFields) elements.push(quoteBlock(quote));
  if (rich.steps?.length) {
    elements.push(
      markdown(
        rich.steps
          .map(
            (step) =>
              `${STEP_ICONS[step.state]} **${escapeCardMarkdown(plainText(step.label, 60))}**${
                step.detail ? `\u3000${grey(escapeCardMarkdown(plainText(step.detail, 120)))}` : ""
              }`,
          )
          .join("\n"),
      ),
    );
  }
  if (question) elements.push(...choiceElements(rich));
  elements.push(...sectionElements(rich, options, elements.length > (bare ? 2 : 0)));
  for (const detail of rich.details ?? []) {
    elements.push(
      foldPanel(grey(escapeCardMarkdown(plainText(detail.title, 80))), [
        markdown(escapeCardMarkdown(detail.body)),
      ]),
    );
  }
  // 放不下的图片退回到附件清单里，只列名字
  const listed = [...(rich.attachments ?? []), ...(options.dropImages ? (rich.images ?? []) : [])];
  if (listed.length) {
    // 图片已经放进卡片：剩下的都是文件，标题写「文件」
    const embedded = Boolean(rich.images?.length) && !options.dropImages;
    const title = imText(locale, embedded ? "im.card.files" : "im.card.attachments", {
      count: listed.length,
    });
    const list = listed
      .map(
        (item) =>
          `- ${escapeCardMarkdown(plainText(item.name, 120))}\u3000${grey(escapeCardMarkdown(item.size))}`,
      )
      .join("\n");
    elements.push(
      listed.length > ATTACHMENTS_INLINE
        ? foldPanel(title, [markdown(list)])
        : markdown(`${title}\n${list}`),
    );
  }
  const note = [rich.note, options.cut ? imText(locale, "im.card.cut") : undefined]
    .filter(Boolean)
    .join("\n");
  const noteLine = note ? notation(grey(escapeCardMarkdown(plainText(note, 300)))) : undefined;
  const foot = [
    rich.footer && !done ? grey(escapeCardMarkdown(plainText(rich.footer, 120))) : "",
    rich.link && !(rich.link.button && !done) ? (linkMarkdown(rich.link) ?? "") : "",
  ].filter(Boolean);
  if (done) {
    // 处理完：结论后面跟着说明（谁在飞书上点的、谁答了什么、收回的原因）
    elements.push(...conclusionRow(rich, locale, note));
  } else if (bare) {
    if (noteLine) elements.push(noteLine);
    elements.push(...bareFooter(rich, locale));
  } else if (question) {
    // 提问：选项和「其它答案」下面一行 [灰字作答说明][网页]
    const web = rich.link ? webButton(rich.link.url, imText(locale, "im.card.web")) : undefined;
    if (noteLine && web)
      elements.push(columnSet([column([noteLine], { weight: 1 }), column([web.element])]));
    else if (noteLine) elements.push(noteLine);
    else if (web) elements.push(columnSet([spacer(), column([web.element])]));
  } else {
    const row = alert ? alertActions(rich) : undefined;
    if (row) {
      // 提醒：操作行（右边是网页）在上，灰字说明在最下
      elements.push(...row);
      if (noteLine) elements.push(noteLine);
    } else {
      if (noteLine) elements.push(noteLine);
      const actions = rich.actions ?? [];
      // 选项（房间、对象、档位）全部铺开；主操作最多 3 个，其余和次要操作一起收进「…」
      const inline = rich.picker ? actions : actions.slice(0, INLINE_ACTIONS_MAX);
      const menu = [
        ...(rich.picker ? [] : actions.slice(INLINE_ACTIONS_MAX)),
        ...(rich.menu ?? []),
      ];
      const buttons = inline.map((action, index) =>
        actionButton(action, index, Boolean(rich.picker)),
      );
      if (rich.link?.button) buttons.unshift(linkButton(rich.link));
      if (buttons.length || menu.length) {
        elements.push(...buttonLayout(buttons, menu.length ? overflow(menu) : undefined));
      }
      if (rich.more?.actions.length) elements.push(moreSelect(rich.more));
      if (rich.sessionForm) {
        elements.push({
          tag: "form",
          name: "session_form",
          elements: [
            formRow(
              {
                name: SESSION_TITLE_FIELD,
                placeholder: imText(locale, "im.session.placeholder"),
                maxLength: 80,
              },
              { name: SESSION_SUBMIT, label: imText(locale, "im.session.new") },
            ),
          ],
        });
      }
      // 最底下一行淡字：当前发给谁 · 网页链接
      if (foot.length) elements.push(notation(foot.join(grey(" · "))));
    }
    // 操作行里已经有网页：最底下只剩「当前发给谁」（有的话）
    if (row && rich.footer) {
      elements.push(notation(grey(escapeCardMarkdown(plainText(rich.footer, 120)))));
    }
  }
  // 再往下：还有等你处理的卡片被冲上去了，一行小字加「放到下面」
  if (rich.pending && !done) elements.push(...pendingElements(rich.pending));
  const subtitle = headerSubtitle(rich);
  // 除了标题什么都没有（一句话提示卡片）：不画标题栏，这句话整句当正文。
  // 标题栏只放得下 80 个字，下面再补一句「（无内容）」让人以为丢了东西
  const oneLiner = !bare && !elements.length && Boolean(rich.title.trim());
  if (oneLiner) {
    elements.push(markdown(`${escapeCardMarkdown(rich.title.trim())}${tagMarkdown(tags)}`));
    if (subtitle) elements.push(notation(grey(escapeCardMarkdown(subtitle))));
  }
  return {
    schema: "2.0",
    config: {
      update_multi: true,
      summary: { content: plainText(rich.summary, 100) },
      style: CARD_STYLE,
    },
    ...(bare || oneLiner
      ? {}
      : {
          header: {
            title: { tag: "plain_text", content: plainText(rich.title, 80) },
            ...(subtitle ? { subtitle: { tag: "plain_text", content: subtitle } } : {}),
            template: tone.template,
            icon: { tag: "standard_icon", token: tone.icon },
            ...(tags.length
              ? {
                  text_tag_list: tags.map((item) => ({
                    tag: "text_tag",
                    text: { tag: "plain_text", content: plainText(item.text, 20) },
                    color: item.color,
                  })),
                }
              : {}),
            padding: HEADER_PADDING,
          },
        }),
    body: {
      direction: "vertical",
      padding: BODY_PADDING,
      vertical_spacing: BODY_SPACING,
      elements: elements.length ? elements : [markdown(imText(locale, "im.card.empty"))],
    },
  };
}

const byteSize = (card: unknown) => Buffer.byteLength(JSON.stringify(card));
const fits = (card: unknown) =>
  countCardElements(card) <= ELEMENT_BUDGET && byteSize(card) <= BYTE_BUDGET;

/** 按 UTF-8 字节截短：不切断多字节字符 */
function cutToBytes(text: string, maxBytes: number): string {
  let used = 0;
  let end = 0;
  for (const char of text) {
    used += Buffer.byteLength(char);
    if (used > maxBytes) break;
    end += char.length;
  }
  return end >= text.length ? text : `${text.slice(0, end).trimEnd()}…`;
}

const hasSectionImages = (rich: ImRich) =>
  Boolean(rich.sections?.some((section) => section.images?.length));
/** 卡片里有没有图片（正文后的、合并推送各节的） */
export const richHasImages = (rich: ImRich) =>
  Boolean(rich.images?.length) || hasSectionImages(rich);

/**
 * 渲染成飞书消息卡片（JSON 2.0），并保证不超过飞书的上限：
 * 先去掉合并推送每节的「…」，再把各节的图片改成只列名字、各节合成一段，
 * 最后按超出的字节截短最长的文字并注明；还放不下才把正文后的图片也改成只列名字。
 * imagesDropped：有图片没能放进卡片（只列了名字），调用方应另外发。
 * dropImages 为 true 时一开始就不放图片（带图的卡片被飞书拒了，去掉图片重发）
 */
export function renderFeishuCardInfo(
  rich: ImRich,
  dropImages = false,
): { card: Record<string, unknown>; imagesDropped: boolean } {
  let options: BuildOptions = {
    sectionMenus: true,
    compactSections: false,
    ...(dropImages ? { dropImages: true } : {}),
  };
  const done = (card: Record<string, unknown>) => ({
    card,
    imagesDropped:
      (Boolean(rich.images?.length) && Boolean(options.dropImages)) ||
      (hasSectionImages(rich) &&
        Boolean(options.dropImages || options.dropSectionImages || options.compactSections)),
  });
  let card = build(rich, options);
  if (fits(card)) return done(card);
  options = { ...options, sectionMenus: false };
  card = build(rich, options);
  if (fits(card)) return done(card);
  if (hasSectionImages(rich) && !options.dropImages) {
    options = { ...options, dropSectionImages: true };
    card = build(rich, options);
    if (fits(card)) return done(card);
  }
  if (rich.sections?.length) {
    options = { ...options, compactSections: true };
    card = build(rich, options);
    if (fits(card)) return done(card);
  }
  let body = rich.body ?? "";
  let quote = rich.quote?.text ?? "";
  let sectionBodies = (rich.sections ?? []).map((section) => section.body);
  for (let attempt = 0; attempt < 6 && !fits(card); attempt += 1) {
    const excess = byteSize(card) - BYTE_BUDGET + 512;
    const textBytes =
      Buffer.byteLength(body) +
      Buffer.byteLength(quote) +
      sectionBodies.reduce((sum, item) => sum + Buffer.byteLength(item), 0);
    if (excess <= 0 || !textBytes) break;
    // 按比例从正文、灰底块和各节里扣：转义会让字节变多，所以多扣一点再量
    const keep = Math.max(0, 1 - (excess * 1.2) / textBytes);
    const cut = (text: string) => cutToBytes(text, Math.floor(Buffer.byteLength(text) * keep));
    body = cut(body);
    quote = cut(quote);
    sectionBodies = sectionBodies.map(cut);
    options = {
      ...options,
      ...(rich.body ? { body } : {}),
      ...(rich.quote ? { quote } : {}),
      sectionBodies,
      cut: true,
    };
    card = build(rich, options);
  }
  if (!fits(card) && rich.images?.length && !options.dropImages) {
    options = { ...options, dropImages: true };
    card = build(rich, options);
  }
  return done(card);
}

export function renderFeishuCard(rich: ImRich): Record<string, unknown> {
  return renderFeishuCardInfo(rich).card;
}
