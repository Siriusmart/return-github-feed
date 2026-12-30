import type { ImLocale } from "./im-texts.js";
import { zhText, type ImChannel, type ServerText } from "@superhive/protocol";
import type { ImConfig } from "./im-store.js";

/**
 * 能力名（各渠道驱动 capabilities 里的项，也是连接 config 里的标记）。放在这里是为了中枢不用为了几个名字
 * 去加载飞书 SDK；飞书现在扫码会开通哪些能力，见 feishu.ts 的 FEISHU_CAPABILITIES
 */
/** 扫码时订阅了群事件：拉进群自动建房、群改名同步、被移出群自动解绑，能读群成员的名字 */
export const GROUP_EVENTS_CONFIG = "groupEvents";
/** 扫码时申请了卡片回调：卡片上的按钮能点、卡片能原地更新；也可以在后台开通后用 /cards on 声明 */
export const CARD_CALLBACKS_CONFIG = "cardCallbacks";
/**
 * 扫码时申请了「获取群组中所有消息」：绑定的群里没 @ 机器人的消息也收得到，能补群里的历史消息。
 * 这是飞书的敏感权限，扫完还要企业管理员批准才真正生效；没有它时群里只收 @ 机器人的消息
 */
export const GROUP_ALL_MESSAGES_CONFIG = "groupAllMessages";
/**
 * 扫码时申请了「获取群组中用户和机器人发送的消息」：开了同步全部消息的群里，别的机器人（智能体）发的消息也收得到。
 * 只有企业自建应用能申请，也要企业管理员批准；没有它时飞书只推人发的消息，别的机器人发的看不到。
 * Lark 国际版的文档里没有这项权限，Lark 的连接不要求它（见飞书驱动的 capabilitiesFor）
 */
export const GROUP_BOT_MESSAGES_CONFIG = "groupBotMessages";
/**
 * 扫码时申请了机器人菜单：房主和机器人的单聊里有一排机器人菜单按钮（切换房间、选对话对象、更多……）。
 * 飞书的「千人千面菜单」接口，只下发给扫码的那个人；Lark 国际版没有这个接口，Lark 的连接不要求它
 */
export const BOT_MENU_CONFIG = "botMenu";

/** 发送目标以它开头时表示「发到这个人的私聊」，后面跟平台上的用户 ID */
export const USER_TARGET = "user:";

/** IM 平台推来的一条消息，已归一成纯文本 */
export type ImInbound = {
  /** 平台给的消息 ID，用于去重和回复引用 */
  externalId: string;
  /** 飞书私聊转发记录附了留言：外层使用留言 ID，转发记录本身也能被引用。 */
  mergedForwardId?: string;
  chatId: string;
  chatType: "p2p" | "group";
  senderId: string;
  text: string;
  /** 这条消息引用回复了哪条 IM 消息（飞书的 parent_id） */
  replyToExternalId?: string;
  /** 回复链 / 话题最开始那条（飞书的 root_id） */
  rootExternalId?: string;
  /** 消息在话题里（飞书的 thread_id） */
  threadId?: string;
  /** 随消息发来的图片、文件（需要再下载） */
  files?: ImInboundFile[];
  /** 私聊输入只有排版生成的占位，不能借用引用里的文字、附件或附言。 */
  placeholderOnly?: boolean;
  /** 没有能交给 Agent 的内容（语音、表情包、读不出字的卡片等）；unsupportedKind 说明是哪一类 */
  unsupported?: boolean;
  /** 不支持的是哪一类：回复时说清楚，不笼统说「只支持文字」。不填就是笼统的「不支持」 */
  unsupportedKind?: ImUnsupportedKind;
  /**
   * 读出来的上下文：被回复的那条、话题最开始那条、话题里最近几条。只作参考，由中枢按预算写进房间消息，
   * 标明不是新指令（渠道在中枢 contextWanted 要时才读）
   */
  context?: ImContext;
  /** 群消息里 @ 了机器人（只有 @ 机器人或回复机器人的群消息才派活，其余的只记进房间） */
  mentionsBot?: boolean;
  /** @ 到的人在平台上的 ID（不含机器人）：认出群消息有没有 @ 房主（正文里写的是对方在平台上的名字） */
  mentionedIds?: string[];
  /** @ 了群里别的机器人（智能体）：冲着它提的问，和它的回答一样照常显示、不当群闲聊 */
  mentionsOtherBot?: boolean;
  /**
   * 这条 @ 到的人和别的机器人（不含这个机器人自己）：平台 ID、平台上的名字、是不是机器人。
   * 中枢记下群里的名字对应谁，Agent 在群里写 @名字 时换成真提及（群成员接口不返回机器人，只能从这里认）
   */
  mentioned?: Array<{ id: string; name: string; bot?: boolean }>;
  /**
   * 发消息的是机器人 / 应用（不是人），包括这个机器人自己。别的机器人的群消息默认只按同步记进房间、
   * 不派活；只有房间里的 Agent 刚在群里 @ 过它、它回复或 @ 这个机器人时才唤醒那个 Agent（有次数上限），
   * 免得两个机器人互相 @ 来回刷
   */
  fromBot?: boolean;
  /** 这个机器人自己发的（Hive 推出去的卡片、回复）：已经在房间里了，不再记一遍（fromBot 也为 true） */
  fromSelf?: boolean;
  /** 平台上给的发送人名字：别的机器人查不到群成员名字（群成员接口不返回机器人），靠它起名 */
  senderName?: string;
  /** 补历史时拿到的消息：在平台上原本的发送时间（ISO） */
  sentAt?: string;
};

/** 读群里的历史消息被平台拒绝：没有权限（飞书敏感权限还没批）或机器人不在群里 */
export class ImHistoryDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImHistoryDeniedError";
  }
}

/** 群本身的变化：机器人被拉进 / 移出群、群解散、群改名 */
export type ImGroupEvent = {
  kind: "bot_added" | "bot_removed" | "disbanded" | "renamed";
  chatId: string;
  /** 操作人在平台上的 ID（拉机器人进群的人） */
  operatorId?: string;
  /** 群名（改名时是新名字） */
  name?: string;
};

export type ImInboundFile = {
  key: string;
  kind: "image" | "file";
  name?: string;
  /** 文件所在的那条消息（被回复的消息、转发记录里的子消息）；不填就是这条消息本身 */
  messageId?: string;
};

/**
 * 收不了的消息是哪一类。audio：语音（平台不给转写）；sticker：表情包（直接忽略）；folder：文件夹（平台不让下载）；
 * card：读不出字的卡片；forward：读不出来的转发聊天记录；other：其它新类型
 */
export type ImUnsupportedKind = "audio" | "sticker" | "folder" | "card" | "forward" | "other";

/** 上下文里的一条消息 */
export type ImContextItem = {
  externalId: string;
  /** parent：被回复的那条；root：回复链 / 话题最开始那条；thread：话题里的其它回复 */
  relation: "parent" | "root" | "thread";
  /** 发送人的显示名；认不出来时是「某人」，不露出平台 ID */
  sender: string;
  /** 平台上的发送人 ID（中枢用来认出房主、访客；不写进房间） */
  senderId?: string;
  /** 这个机器人自己发的（推送的卡片、回复） */
  fromSelf?: boolean;
  /** 原本的发送时间（ISO） */
  sentAt?: string;
  /** 归一成文字的内容；图片、文件写成占位 */
  text: string;
  /** 只取得占位说明，未读到可用的原文或附件。 */
  unavailable?: boolean;
  /** 内容本身就是要处理的材料（被回复的是一段转发的聊天记录）：字数预算放宽 */
  long?: boolean;
};

export type ImContext = {
  items: ImContextItem[];
  /** 平台明确返回了另一聊天的外层原件，整条引用失效。 */
  foreignChat?: boolean;
  /** 话题里更早的、超出条数或字数预算没带上的条数 */
  omitted?: number;
  /** 有一部分读不到的原因：denied 没权限（飞书「获取群组中所有消息」没开通或还没批）、deleted 撤回了、failed 其它失败 */
  unavailable?: "denied" | "deleted" | "failed";
};

/** 中枢要哪些上下文：渠道按它去读（读得到多少给多少） */
export type ImContextRequest = {
  /** 读被回复的那条 */
  parent?: boolean;
  /** 读回复链 / 话题最开始那条 */
  root?: boolean;
  /** 带上话题里最近几条（不含根消息和这条本身）；0 或不填不读 */
  thread?: number;
  /** 被回复那条里的图片、文件也一起下载（「@机器人 看看这张图」） */
  files?: boolean;
};

/** 人在卡片上点了按钮或提交了表单 */
export type ImAction = {
  /** 被点的那张卡片在平台上的消息 ID */
  externalId: string;
  chatId: string;
  operatorId: string;
  /** 按钮上带的值（我们自己写进卡片的） */
  value: Record<string, string>;
  /** 表单提交时各字段的值 */
  form?: Record<string, unknown>;
};

/** 点击后的即时反馈：弹一句提示，并可把卡片原地换成新内容 */
export type ImActionResult = {
  toast?: { type: "success" | "info" | "warning" | "error"; text: string };
  rich?: ImRich;
};

/**
 * 机器人菜单的一项：点击上报 command（命令名或动态选择标识，不带斜杠），或者点开一组子按钮（children）。
 * 菜单最多两层，子按钮下面不能再分；每层几项由渠道按平台的上限校验（飞书驱动里是 FEISHU_MENU_ITEMS、FEISHU_MENU_CHILDREN）。
 * name 是按连接语言写的默认名字；i18nName 是各语言的名字，平台按用户客户端的语言挑，挑不到用 name
 */
export type ImBotMenuItem = {
  name: string;
  i18nName: Record<string, string>;
  command?: string;
  children?: ImBotMenuItem[];
};

/** 等待同一私聊队列中先到的输入时，只接受它首次成功入库后填入的引用。 */
export type ImQuoteStamp = string | null | { readonly posted: string | null };

/** 去处未定时核对选房指令，确定后按完整正文核对目标房间里被点名的成员。 */
export type ImMentionCheck = (target?: { roomId: string; text: string }) => boolean;

export type ImTransportEvents = {
  /** 私聊补全转发内容期间如果用户已切换会话，不能把旧输入送到新会话。 */
  sessionVersion?(): number;
  /** 私聊在等前一条消息或补全前记录已认出的原件。只在本次处理期间传递，不发给平台。 */
  quoteStamp?(externalId: string, chatId?: string): ImQuoteStamp | undefined;
  /** 补读期间保留正文或附言点名时的成员身份，只在内存中核对。 */
  watchMentions?(message: ImInbound, pendingCard?: boolean): ImMentionCheck | undefined;
  onMessage(
    message: ImInbound,
    sessionVersion?: number,
    quote?: ImQuoteStamp,
    checkMentions?: ImMentionCheck,
  ): void;
  /**
   * 这条消息（回复了别的消息、或在话题里）要读哪些上下文；返回 undefined 不读。
   * 渠道在交出消息前同步问一次，读完连同 context 一起交出（同一会话按到达顺序）
   */
  contextWanted?(message: ImInbound): ImContextRequest | undefined;
  /** 平台上的用户 ID 对应的名字（房主、记过名字的群成员）：渠道自己查不到名字时问一下 */
  nameOf?(userId: string): string | undefined;
  /** 卡片交互回调；平台要求几秒内应答，处理必须是同步的轻量操作 */
  onAction?(action: ImAction): ImActionResult | undefined;
  /** 群事件（需要扫码时订阅了群事件） */
  onGroupEvent?(event: ImGroupEvent): void;
  /** detail 给结构化文案时网页按语言显示；平台原样返回的错误照旧是字符串 */
  onStatus(status: "connected" | "error", detail?: string | ServerText): void;
};

/**
 * 放进卡片的一张图：key 是平台上的图片 key；name、size 在放不下、退回只列名字时用；
 * attachmentId 是房间附件的 ID（中枢据此知道哪些已经放进卡片、不用另外发）；
 * width、height 是原图像素（附件里有才带），只有 1 张时据此决定竖图显示多大
 */
export type ImRichImage = {
  key: string;
  name: string;
  size: string;
  attachmentId: string;
  width?: number;
  height?: number;
};

/** 收进「…」或下拉框的一项：选中等于点了 value 相同的按钮 */
export type ImRichMenuItem = { label: string; value: Record<string, string> };

/**
 * 发这条消息的人或 Agent：卡片第一行是头像 + 名字（+ 标签），下面一行灰字 meta。
 * avatar 是头像图的标识（Agent 的 avatar / provider，认不出的 "agent"，人类 "human"），发送前由中枢
 * 把这张图传到平台、填上 avatarKey；没有 avatarKey（传不上去）就不放头像，不影响发卡片
 */
export type ImRichSender = {
  name: string;
  avatar?: string;
  avatarKey?: string;
  /** 灰字一行：「build · #11110 · 19:53」 */
  meta: string;
  /** 时间（合并推送顶上写「19:30 – 19:36」用） */
  time?: string;
  /** 名字后面的小标签：进度、@你、其它房间 */
  tags?: Array<{ text: string; color: string }>;
};

/**
 * 与平台无关的富消息：飞书渲染成消息卡片，不支持的渠道照旧发纯文本。
 * 正文是 Markdown（房间消息原样），其余字段都是纯文本。
 */
export type ImRich = {
  /** 卡片标题，例如「rd-claude 的回复」（有 sender 的卡片不画标题栏，标题只用在纯文字、会话预览这些地方） */
  title: string;
  /** 来自哪个房间：副标题最前面标出（「build · #11088 · 19:12」），没有副标题时副标题就是房间名 */
  room?: string;
  /** 一行上下文：消息序号、时间 */
  subtitle?: string;
  /**
   * 房间消息（Agent 回复、进度、@你、人的消息）：卡片不画标题栏，第一行是发送者，
   * 底部一行是「当前发给谁」和「继续问它」「网页」「…」
   */
  sender?: ImRichSender;
  /**
   * 灰底圆角块：上面一行灰色小标签，下面是 Markdown 正文（任务原文、要做的事、申请内容）。
   * 默认排在 fields 前面（任务 → 原因）；afterFields 时排在后面（谁发的、交给谁 → 要做的事）
   */
  quote?: { label: string; text: string; afterFields?: boolean };
  /** 结构化字段：两列一行，标签是灰色小字、值在下面（原因、谁发的、交给谁、操作、收件人） */
  fields?: Array<{ label: string; value: string }>;
  /** 决定标题栏颜色与图标 */
  tone: "reply" | "mention" | "question" | "warning" | "danger" | "approval" | "digest";
  /** 标题右侧的状态标签 */
  tag?: string;
  /** Markdown 正文 */
  body?: string;
  /** 提问的选项（字母 + 文字），在卡片里单独列出 */
  options?: Array<{ key: string; label: string }>;
  /** 灰色小字说明，例如怎么作答、正文被截断 */
  note?: string;
  /** 卡片里只列名字的附件（文件、没放进卡片的图片）；放进卡片的图片在 images 里 */
  attachments?: Array<{ name: string; size: string }>;
  /**
   * 直接放进卡片的图片（发送前由中枢上传到平台、拿到 key），跟在正文后面，点了能放大。
   * 按九宫格直接显示，第 10 张收进「还有 1 张图」折叠面板，展开收起不经过服务
   */
  images?: ImRichImage[];
  /** 「还有 N 张图」一开始就展开：只在旧卡片点了翻页按钮、换成折叠面板排法时设 */
  imagesExpanded?: boolean;
  /**
   * 合并推送每条一节、使用说明每个话题一节。fold：收进折叠面板（默认收起）；
   * menu：这一节右侧自己的「…」（比如合并推送里每条回复的「继续问它」）；
   * images：这一条的图片，跟在这一节正文后面（多了同样收进折叠面板）
   */
  sections?: Array<{
    title: string;
    subtitle?: string;
    /** 合并推送里这一条是谁发的：这一节开头是小头像 + 名字 + 灰字序号时间（meta），不再写「xx 的回复」 */
    sender?: ImRichSender;
    body: string;
    fold?: boolean;
    menu?: ImRichMenuItem[];
    images?: ImRichImage[];
  }>;
  /** 长详情：收进折叠面板（默认收起），标题一行写清里面是什么 */
  details?: Array<{ title: string; body: string }>;
  /**
   * 网页入口：默认是底部那行淡字里的文字链接；button 为 true 时（这张卡片就是为了打开网页）
   * 渲染成主按钮
   */
  link?: { label: string; url: string; button?: boolean };
  /**
   * 可点的操作按钮（重试、批准、忽略…）；value 原样回传。默认是主操作：紧凑按钮横排，
   * 最多放 3 个，再多的收进「…」。picker 为 true 时是一组选项（房间、对象、档位），全部铺开
   */
  actions?: Array<{
    label: string;
    value: Record<string, string>;
    style?: "primary" | "default" | "danger";
    /** 按钮前的图标（飞书 standard_icon 的 token，只用官方常用表里的精确值） */
    icon?: string;
  }>;
  /** actions 是一组选项：都是小按钮、自动换行，不收进「…」 */
  picker?: boolean;
  /** 仅供服务端核对改投时的收件人，不随每个下拉选项发送到飞书。 */
  rerouteRecipients?: Record<string, { recipient: string; mentions?: string }>;
  /** 私聊的会话选择卡片末尾可以新建子会话。创建时从原卡片查房间，表单只带标题。 */
  sessionForm?: { roomId: string };
  /** 房间消息、任务卡和提醒的原始会话。仅在房主私聊出站时显示会话名。 */
  source?: { roomId: string; sessionId: string };
  /** 次要操作：收进按钮行末尾的「…」（飞书 overflow），点一项等于点了那个按钮 */
  menu?: ImRichMenuItem[];
  /**
   * 选项太多时其余的收进一个下拉框（飞书是 select_static）：选中一项等于点了那个按钮。
   * 由生成卡片的一方决定哪些放按钮、哪些放下拉，见 splitPicker
   */
  more?: {
    placeholder: string;
    actions: ImRichMenuItem[];
  };
  /**
   * 提问可以直接在卡片上作答：单选每项一行可点的框，多选是勾选框加提交，都能另填「其它」。
   * other=false 的单选题不能另填（Agent 执行中的选择题只认选项）
   */
  choice?: { multiple: boolean; other?: boolean };
  /** 已经处理完：显示结论、去掉所有按钮 */
  resolved?: { text: string; ok: boolean };
  /**
   * 被冲上去后已经重新发到下面：标题栏变灰、标签写这句（「已移到下方 ↓」），去掉按钮；
   * 不算处理完，之后答了、批了照样改成结论（resolved 优先）
   */
  moved?: { text: string };
  /**
   * 底部一行提示：这个会话里还有等你处理的卡片被后面的消息冲上去了。action 是「放到下面」按钮
   * （要能收卡片回调）；link 是去网页看（剩得多时）。只加在发到房主私聊的卡片上
   */
  pending?: {
    text: string;
    action?: { label: string; value: Record<string, string> };
    link?: { label: string; url: string };
  };
  /** 已选中的选项（作答后高亮） */
  selected?: string[];
  /**
   * 底部那行淡字：你接着直接打字会发给谁（不是这张卡片从哪来），网页链接跟在它后面；处理完的卡片不显示。
   * 带 footerOf 的由中枢在每次发出、更新卡片前按连接当时的房间和对话对象重写
   */
  footer?: string;
  /**
   * 这张卡片自己的房间、会话和 Agent，用来写底部那行：Agent 就是当前对话对象、又在同一会话时写「直接打字就是接着问它」，
   * 「继续问它」收进「…」；别的情况写明发给谁，卡片不在默认房间时带上房间名。
   * 合并推送、派给几个 Agent 的任务卡片不写 agent（几个房间混在一起的合并推送 roomId 也不写）
   */
  footerOf?: { roomId?: string; sessionId?: string; agent?: string };
  /** 卡片正文最前面 @ 的人（群里推送 @ 发起人）；id 是平台上的用户 ID */
  atUsers?: Array<{ id: string; name: string }>;
  /**
   * 正文（含合并推送的各段）里要变成真提及的 @名字：token 是 @ 后面那段原文，渲染卡片时换成平台的提及写法；
   * 其余的 @ 推送前已经换成全角 ＠。群里推送时由中枢按房主、群里的访客认出来
   */
  mentions?: Array<{ id: string; name: string; token: string }>;
  /** 任务进度：每个 Agent 一行 */
  steps?: Array<{
    label: string;
    state: "queued" | "running" | "waiting" | "done" | "failed";
    detail?: string;
  }>;
  /** 会话列表里的一行预览 */
  summary: string;
  /** 不在连接的当前房间：卡片标上「#房间名」、换成橙色 */
  otherRoom?: { id: string; name: string };
  /** 卡片里固定的字（提交按钮、附件标题）用的语言；发送前由中枢按连接的语言填上 */
  locale?: ImLocale;
};

/** 一条已建立的 IM 连接：收消息、发文字 */
export interface ImTransport {
  start(events: ImTransportEvents): Promise<void>;
  /** 返回平台给新消息的 ID（拿不到时为 undefined） */
  sendText(chatId: string, text: string, replyToExternalId?: string): Promise<string | undefined>;
  /** 原地更新一张已发出的卡片（尽力而为，失败不影响业务） */
  updateRich?(externalId: string, rich: ImRich): Promise<void>;
  /** 给一条消息加表情回应，返回回应 ID（用于之后撤掉） */
  react?(externalId: string, emoji: string): Promise<string | undefined>;
  unreact?(externalId: string, reactionId: string): Promise<void>;
  /** 上传一张图片，返回平台上的图片 key（放进卡片用）；上传失败抛错 */
  uploadImage?(file: { name: string; mime: string; data: Buffer }): Promise<string>;
  /** 发图片或文件 */
  sendFile?(
    chatId: string,
    file: { name: string; mime: string; kind: "image" | "file"; data: Buffer },
    replyToExternalId?: string,
  ): Promise<string | undefined>;
  /** 会话是私聊还是群（拿不到时为 undefined）：本地没记下时用来判断能不能发房主专用的按钮 */
  chatType?(chatId: string): Promise<"p2p" | "group" | undefined>;
  /** 群名（拿不到时为 undefined） */
  chatName?(chatId: string): Promise<string | undefined>;
  /** 群成员在平台上的显示名（拿不到时为 undefined） */
  memberName?(chatId: string, userId: string): Promise<string | undefined>;
  /** 下载入站消息里的图片或文件 */
  download?(externalId: string, file: ImInboundFile): Promise<{ name: string; data: Buffer }>;
  /**
   * 群里 sinceMs 之后的历史消息，按时间从早到晚，最多 limit 条（取最新的那些）。
   * 没权限时抛 ImHistoryDeniedError
   */
  groupHistory?(chatId: string, sinceMs: number, limit: number): Promise<ImInbound[]>;
  /**
   * 连接 config 里记着开通了（"1"）、平台上还没批下来的能力（敏感权限等企业管理员审批）。
   * 查不了时返回 undefined，中枢沿用上次的结果
   */
  pendingCapabilities?(): Promise<string[] | undefined>;
  /**
   * 把那排机器人菜单按钮下发给房主（飞书默认收在单聊输入框左边的菜单里，点开才出来），只给 ownerActorId 这个人看；
   * 点了按钮平台推菜单事件，渠道把它变成 ownerActorId 发来的一条 /命令。连上和菜单变化时整份覆盖。没权限、平台不支持时抛错
   */
  setBotMenu?(ownerActorId: string, items: ImBotMenuItem[]): Promise<void>;
  /** 收回下发给 ownerActorId 的那排机器人菜单按钮（连接删掉时调，见 setBotMenu）；失败抛错，由中枢记日志 */
  deleteBotMenu?(ownerActorId: string): Promise<void>;
  /**
   * 支持富消息的渠道实现；发送失败时应自行退回纯文本 fallback。
   * 卡片里的图片放不下、或带图的卡片被拒后去掉图片重发、或退回了纯文本时调 onImagesDropped，
   * 由中枢把这些图片另外发
   */
  sendRich?(
    chatId: string,
    rich: ImRich,
    fallback: string,
    replyToExternalId?: string,
    hooks?: { onImagesDropped?(): void },
  ): Promise<string | undefined>;
  close(): Promise<void>;
}

/** 渠道 SDK 私有状态的加密存取（个人微信 SDK 把登录令牌、轮询游标存在这里） */
export type ImKeyValue = {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key?: string): void;
};

export type ImLoginCallbacks = {
  signal: AbortSignal;
  onQr(url: string, expiresInSeconds?: number): void;
  onScanned(): void;
  /** 平台要求输入手机上显示的配对码 */
  requestCode(isRetry: boolean): Promise<string>;
  /** 扫码登录期间的临时 SDK 状态；成功后整体迁到正式连接下 */
  kv: ImKeyValue;
  /** 新连接的语言：新建的飞书应用名、连接的显示名按它写 */
  locale?: ImLocale;
  /** 更新授权：给这个已有连接的应用补开新功能（飞书按 appId 走「更新应用」，确认页只列新增的权限） */
  upgrade?: { config: ImConfig };
};

export type ImLoginResult = {
  /** 扫码人在平台上的 ID：只有这个人的消息以房主身份进房间 */
  ownerActorId: string;
  label: string;
  config: ImConfig;
  secret: string;
  /** config 里唯一标识这个机器人 / 账号的字段：同一身份只保留一条连接 */
  identityKey: string;
};

export interface ImChannelDriver {
  readonly channel: ImChannel;
  /** 单条消息的最大字数，超出时截断并附网页链接 */
  readonly maxTextLength: number;
  /** 支持富消息（卡片）时正文的最大字数；不填表示只发纯文本 */
  readonly richTextLength?: number;
  /**
   * 现在扫码会开通的能力：扫码成功的连接在 config 里每项记为 "1"。旧连接 config 里没有的
   * 就是还没开通的，网页提示「更新授权」；"0" 是房主自己关掉的（如 /cards off），不算缺
   */
  readonly capabilities?: readonly string[];
  /** 这个连接适用的能力（比如 Lark 没有某项权限）；不填就是 capabilities 全部 */
  capabilitiesFor?(config: ImConfig): readonly string[];
  login(callbacks: ImLoginCallbacks): Promise<ImLoginResult>;
  /** locale：连接现在的语言（/lang 随时会改），渠道把转发记录、卡片这类内容写成文字时用 */
  createTransport(input: {
    config: ImConfig;
    secret: string;
    kv: ImKeyValue;
    locale?: () => ImLocale;
  }): ImTransport;
}

/** 带结构化文案的错误：message 是中文（日志、旧客户端），text 给网页按语言显示 */
export class ImTextError extends Error {
  constructor(readonly text: ServerText) {
    super(zhText(text));
    this.name = "ImTextError";
  }
}
