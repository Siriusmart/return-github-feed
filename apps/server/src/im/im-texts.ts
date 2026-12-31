/**
 * 发到飞书 / 微信里给人看的文字：每个 IM 连接按自己的语言（/lang 切换）渲染。
 * 只有界面文字走这里；用户和 Agent 写的正文、房间名、成员名原样转述，不翻译。
 * 占位符写成 {name}，中英两边的占位符必须一致（im-texts.test.ts 会检查）。
 */
import { fillTemplate, serverTextTemplate, type ServerTextEntry } from "@superhive/protocol";

export const IM_LOCALES = ["zh-CN", "en"] as const;
export type ImLocale = (typeof IM_LOCALES)[number];

export function imLocaleOf(value: string | undefined): ImLocale {
  return value === "en" ? "en" : "zh-CN";
}

/** 「en」「English」「英文」→ en，「zh」「中文」→ zh-CN；认不出返回 undefined */
export function parseImLocale(value: string): ImLocale | undefined {
  const normalized = value.trim().toLocaleLowerCase();
  if (["en", "en-us", "english", "英文", "英语"].includes(normalized)) return "en";
  if (["zh", "zh-cn", "cn", "chinese", "中文", "简体中文", "汉语"].includes(normalized)) {
    return "zh-CN";
  }
  return undefined;
}

export const imTexts = {
  "im.space.warning": { zh: "附件空间已用八成以上", en: "Attachment storage is at least 80% full" },
  "im.space.full": { zh: "房间附件空间不足", en: "Not enough room for attachments" },
  "im.space.usage": {
    zh: "已用 {used} / {limit}，剩余 {left}。",
    en: "{used} of {limit} used, {left} left.",
  },
  "im.space.hint": {
    zh: "也可在房间设置 → 消息保留 → 管理空间调整上限或开启滚动清理。处理后请重传失败的附件。",
    en: "Set a limit or enable rolling cleanup in Room settings → Message retention → Manage storage. Retry failed uploads after making space.",
  },
  "im.space.expand": { zh: "扩到 {mb} MB", en: "Raise to {mb} MB" },
  "im.space.preview": { zh: "预览清理", en: "Preview cleanup" },
  "im.space.later": { zh: "暂不处理", en: "Not now" },
  "im.space.back": { zh: "取消", en: "Cancel" },
  "im.space.confirm": { zh: "清理 7 天前的附件？", en: "Clear attachments older than 7 days?" },
  "im.space.impact": {
    zh: "将永久移除 {count} 个附件（{size}），产物里也会移除。保留消息正文和 {skipped} 个仍在使用的附件。",
    en: {
      one: "Permanently remove {count} attachment ({size}), including from Artifacts. Keep message text. In use and protected: {skipped}.",
      other:
        "Permanently remove {count} attachments ({size}), including from Artifacts. Keep message text. In use and protected: {skipped}.",
    },
  },
  "im.space.delete": { zh: "永久清理附件", en: "Delete permanently" },
  "im.space.empty": {
    zh: "没有可清理的 7 天前附件",
    en: "No eligible attachments older than 7 days",
  },
  "im.space.stale": {
    zh: "操作已失效，请重新预览或在房间设置里查看。",
    en: "This action is no longer valid. Preview again or check room settings.",
  },
  "im.space.deferred": { zh: "已暂缓本次提醒", en: "Notice dismissed for now" },
  "im.space.expanded": {
    zh: "已扩到 {mb} MB，请重试上传",
    en: "Limit raised to {mb} MB. Retry the upload.",
  },
  "im.space.cleared": {
    zh: "已清理 {count} 个附件，正文保留",
    en: {
      one: "Cleared {count} attachment. Messages kept.",
      other: "Cleared {count} attachments. Messages kept.",
    },
  },
  "im.worktree.ready": {
    zh: "{count} 个任务目录已合入，可安全清理",
    en: {
      one: "{count} merged task directory is ready for safe cleanup",
      other: "{count} merged task directories are ready for safe cleanup",
    },
  },
  "im.worktree.completed": {
    zh: "已清理 {count} 个任务目录",
    en: {
      one: "Cleaned up {count} task directory",
      other: "Cleaned up {count} task directories",
    },
  },
  "im.worktree.safety": {
    zh: "仅清理已登记、已合入、无文件改动且没有任务占用的目录；逐项复核，不强删。",
    en: "Only registered, merged, unchanged and unoccupied checkouts are removed. Each is rechecked; no force deletion.",
  },
  "im.worktree.cleanAll": { zh: "清理这批任务目录", en: "Clean up this batch" },
  "im.worktree.open": { zh: "打开房间管理任务目录", en: "Open room to manage task directories" },
  "im.worktree.queued": {
    zh: "已提交清理请求，逐项复核后会另发结果。",
    en: "Cleanup requested. Results will follow after each checkout is rechecked.",
  },
  "im.worktree.unavailable": {
    zh: "这批清理不可用或无权操作，请在网页的任务目录面板（顶栏分支下拉 →「管理任务目录」）查看。",
    en: 'This cleanup batch is unavailable or not authorized. Check the task directories panel on the web (branch dropdown in the top bar → "Manage task directories").',
  },
  "im.worktree.command": {
    zh: "微信没有卡片按钮；确认清理这批目录请发送 /worktree clean {batch}",
    en: "WeChat has no card buttons. To confirm cleanup of this batch, send /worktree clean {batch}",
  },
  "im.worktree.list": { zh: "清单 · {count} 项", en: "List · {count}" },
  "im.worktree.removed": { zh: "目录已移除", en: "Checkout removed" },
  "im.worktree.retained": {
    zh: "保留，安全检查未通过",
    en: "Retained; safety checks did not pass",
  },
  "im.worktree.audit": {
    zh: "请求清理 {count} 个 worktree",
    en: {
      one: "Requested cleanup of {count} worktree",
      other: "Requested cleanup of {count} worktrees",
    },
  },
  "im.worktree.discardAudit": {
    zh: "丢弃并删除未合入的 worktree {branch}（{count} 个提交）",
    en: {
      one: "Discarded the unmerged worktree {branch} ({count} commit)",
      other: "Discarded the unmerged worktree {branch} ({count} commits)",
    },
  },
  "im.worktree.manualAudit": {
    zh: "删除不是 Hive 建的 worktree：{path}",
    en: "Removed a worktree Hive didn't create: {path}",
  },
  "im.worktree.repairAudit": {
    zh: "修复被换了分支的 worktree：{action}",
    en: "Fixed a worktree whose branch was switched: {action}",
  },
  "im.worktree.autoAudit": {
    zh: "修改 worktree 自动清理：{enabled}",
    en: "Changed automatic worktree cleanup: {enabled}",
  },
  /* ---------- 通用 ---------- */
  "im.sep.list": { zh: "、", en: ", " },
  "im.sep.clause": { zh: "；", en: "; " },
  "im.sep.label": { zh: "：", en: ": " },
  "im.nobody": { zh: "未指定", en: "nobody" },
  "im.status.online": { zh: "空闲", en: "Idle" },
  "im.status.busy": { zh: "忙碌", en: "Busy" },
  "im.status.offline": { zh: "离线", en: "Offline" },
  "im.file.image": { zh: "图片", en: "Image" },
  "im.file.file": { zh: "文件", en: "File" },
  "im.error.code": { zh: "错误 {code}", en: "Error {code}" },
  "im.action.failed": { zh: "操作失败：{error}", en: "Something went wrong: {error}" },
  "im.button.menu": { zh: "菜单", en: "Menu" },
  /* ---------- 机器人菜单：单聊输入框左边那个菜单里的按钮 ---------- */
  "im.botMenu.more": { zh: "更多", en: "More" },
  "im.botMenu.pending": { zh: "待处理", en: "Pending" },
  "im.botMenu.allRooms": { zh: "查看全部房间", en: "View all rooms" },
  "im.botMenu.allAgents": { zh: "查看全部成员", en: "View all agents" },
  "im.botMenu.noTarget": { zh: "不指定对象", en: "No preference" },
  "im.botMenu.stale": {
    zh: "这个选项已失效，请重新打开菜单再选。",
    en: "This option has expired. Reopen the menu and choose again.",
  },
  "im.button.switchAgent": { zh: "切换对象", en: "Switch agent" },
  "im.session.title": { zh: "切换会话", en: "Switch session" },
  "im.session.list": { zh: "本房间的会话", en: "Sessions in this room" },
  "im.session.main": { zh: "主对话", en: "Main chat" },
  "im.session.new": { zh: "新建子会话", en: "New session" },
  "im.session.placeholder": { zh: "输入子会话名称", en: "Enter a session name" },
  "im.session.current": { zh: "当前发到 {room}", en: "Sending to {room}" },
  "im.session.goto": { zh: "切到此会话", en: "Switch to this session" },
  "im.session.missing": {
    zh: "会话已归档或删除，请在「切换会话」里重新选择。",
    en: "This session was archived or deleted. Choose another in Switch session.",
  },
  "im.session.invalid": {
    zh: "找不到唯一的会话，请在「切换会话」里选择。",
    en: "No unique match. Choose a session in Switch session.",
  },
  "im.session.changed": {
    zh: "发送前会话或对话对象已切换，这条没发出。请确认后重发。",
    en: "Your session or agent changed before sending. Check the destination and send again.",
  },
  "im.session.ambiguous": {
    zh: "有其他会话的提问在等你回答。请点对应卡片的选项，或引用那条提问作答。",
    en: "A question is waiting in another session. Tap an option on its card or reply to that question.",
  },
  "im.session.notSent": {
    zh: "消息没发出，请查看私聊里的提示。",
    en: "Message not sent. Check the notice in your direct chat.",
  },
  "im.session.forwardFailed": {
    zh: "没能读取转发的聊天记录，记录和留言都没发出。请重新转发。",
    en: "Could not read the forwarded conversation. Neither the conversation nor your comment was sent. Please forward it again.",
  },
  "im.session.invalidRecipient": {
    zh: "找不到你点名的成员，请确认名字后重新引用。",
    en: "Could not find the mentioned member. Check the name and reply again.",
  },
  "im.session.noRecipient": {
    zh: "原消息没有交给任何 Agent。请重新引用，并在消息里写明 @谁。",
    en: "No agent received the original message. Reply again and mention the agent to ask.",
  },
  "im.session.selectAgent": {
    zh: "已选好房间，请在选人卡片上选择 Agent 后发送。",
    en: "Room selected. Choose an agent on the next card to send the message.",
  },
  "im.session.uploading": {
    zh: "正在处理附件，完成后会更新这张卡片。",
    en: "Processing attachments. This card will update when done.",
  },
  "im.session.digest": {
    zh: "这张卡片有多位发言人。请在对应的回复旁点「继续问它」，或引用时写明要问的 Agent。",
    en: "There are several senders on this card. Tap “Ask it more” beside a reply or mention the agent when replying.",
  },
  "im.session.quote": {
    zh: "无法确定原会话，这条没发出。请等原消息发出后再引用，或选好会话重新发送。",
    en: "The original session is unclear. Wait for the original message to send before replying, or choose a session and resend.",
  },
  "im.session.note": {
    zh: "选好后暂停自动分房。引用回复仅发到原会话。",
    en: "Choosing a session pauses auto routing. Each reply goes to its original session.",
  },
  "im.session.help": {
    zh: "- 发「切换会话」选择或新建子会话。每个房间记住上次选择，选定后暂停自动分房。",
    en: "- Send /session to choose or create a session. Each room remembers its selection and pauses auto routing.",
  },
  "im.session.textHint": {
    zh: "回编号切换，发 /session new 名称 新建子会话。",
    en: "Reply with a number to switch or send /session new <name> to create a session.",
  },
  "im.session.next": { zh: "下一页", en: "Next page" },
  "im.session.prev": { zh: "上一页", en: "Previous page" },
  "im.session.more": { zh: "更多会话", en: "More sessions" },
  "im.button.switchRoom": { zh: "切换房间", en: "Switch room" },
  "im.button.pickAgent": { zh: "选对话对象", en: "Pick agent" },
  "im.button.who": { zh: "谁在忙", en: "Who's busy" },
  "im.button.level": { zh: "推送档位", en: "Notifications" },
  "im.button.help": { zh: "使用说明", en: "Help" },
  "im.button.follow": { zh: "继续问它", en: "Ask it more" },
  "im.button.stop": { zh: "停止", en: "Stop" },
  "im.button.retry": { zh: "重试", en: "Retry" },
  "im.button.dismiss": { zh: "忽略", en: "Dismiss" },
  "im.button.approve": { zh: "批准", en: "Approve" },
  "im.button.continue": { zh: "继续", en: "Continue" },
  "im.button.allow": { zh: "允许", en: "Allow" },
  "im.button.deny": { zh: "拒绝", en: "Deny" },
  "im.button.submit": { zh: "提交", en: "Submit" },
  "im.button.otherLanguage": { zh: "Switch to English", en: "切换到中文" },
  "im.link.view": { zh: "网页查看", en: "View on web" },
  "im.link.viewAll": { zh: "在网页查看", en: "View on web" },
  "im.link.open": { zh: "打开网页", en: "Open web app" },
  "im.link.handle": { zh: "到网页处理", en: "Open on web" },
  /** 卡片底部、提问作答说明右边那个去网页的小按钮 */
  "im.card.web": { zh: "网页", en: "Web" },
  "im.card.otherAnswer": { zh: "其它答案", en: "Other answer" },
  "im.card.attachments": { zh: "**附件 {count} 个**", en: "**Attachments: {count}**" },
  "im.card.files": { zh: "**文件 {count} 个**", en: "**Files: {count}**" },
  "im.card.moreImages": {
    zh: "还有 {count} 张图",
    en: { one: "{count} more image", other: "{count} more images" },
  },
  "im.card.imagesGone": {
    zh: "这张卡片的图片翻不了了，到网页查看",
    en: "Can't page through this card's images anymore. View them on the web",
  },
  "im.card.empty": { zh: "（无内容）", en: "(empty)" },
  "im.card.rest": {
    zh: "其余 {count} 字",
    en: { one: "{count} more character", other: "{count} more characters" },
  },
  "im.card.cut": {
    zh: "内容太长，卡片里只放得下前面一部分，全文到网页看",
    en: "Too long for one card, so only the first part is shown. See the full text on the web",
  },

  /* ---------- 新连接的名字 ---------- */
  "im.feishu.appName": { zh: "SuperHive 助手", en: "SuperHive Assistant" },
  "im.feishu.appDesc": {
    zh: "把飞书消息转进 SuperHive 房间",
    en: "Brings your Feishu messages into SuperHive rooms",
  },
  "im.feishu.label": { zh: "飞书机器人", en: "Feishu bot" },
  "im.wechat.label": { zh: "个人微信", en: "Personal WeChat" },

  /* ---------- 用法 ---------- */
  "im.help.text": {
    zh: [
      "SuperHive 用法：",
      "· 直接发文字、图片或文件：以你的身份发进当前房间；要让 Agent 干活，在消息里 @ 它，如「@rd-claude 看下测试为什么挂了」",
      "· Agent 向你提问时，点卡片上的选项，或回复这条提问打字（选项字母也行，多选用逗号隔开，如 A,C）",
      "· /to 选对话对象：选好后直接打字就发给它；也可以 /to codex。临时找别人写 @简写，如 @codex",
      "· 回复某个 Agent 的卡片，就是接着跟它说",
      "· 开头写 #房间 或 @Agent，这一条就发到那里，不用先切房间；引用回复哪条推送，就发到那条所在的房间。自动分房间开着时，之后 15 分钟内没写去处的消息也会去那里",
      "· /auto 自动分房间：没写去处的消息按最近在聊的房间和内容分过去（默认开），/auto off 关闭",
      "· /room 切换默认房间：直接发的消息进这个房间（点卡片或回编号），/room 房间ID 直接切；其他房间的推送照样收得到",
      "· /who 看房间里的 Agent 谁在忙",
      "· /level 查看推送档位，/level mine|im|agents|all 切换",
      "· /scope 接收范围：/scope all 收所有房间（默认，其他房间的卡片标成橙色），/scope current 只收默认房间",
      "· /lang en 把机器人切成英文（/lang zh 切回中文）",
      "· /web 获取在手机或其他电脑上打开网页的登录链接",
      "· /status 查看连接状态",
      "· 发「待处理」：还在等你回答、放行、决定的卡片被后面的消息冲上去了，重新放到最下面（卡片底部的「放到下面」也一样）",
      "· /cards on 在飞书后台开通卡片回调后打开卡片按钮（重新扫码会自动开通）",
      "· 机器人菜单：飞书开发者后台 → 机器人 → 自定义菜单，菜单项选「推送事件」，事件 key 填 to、room、who、level、help、pending",
    ].join("\n"),
    en: [
      "Using SuperHive:",
      '· Send text, images or files and they go into the current room as you. To get an agent working, @ it in your message, e.g. "@rd-claude why is this test failing?"',
      "· When an agent asks you something, tap an option on the card, or reply to the question (option letters work too; separate several with commas, e.g. A,C)",
      "· /to picks who you're talking to, so you can just type after that. /to codex works too. To reach someone else once, use a short @, e.g. @codex",
      "· Reply to an agent's card to keep talking to it",
      "· Start with #room or @agent to send just that message there, without switching rooms. Replying to any push sends your message to that push's room. With auto routing on, messages that don't name a room in the next 15 minutes go there too",
      "· /auto routes messages that don't name a room to the room you've been talking to, or by content (on by default); /auto off turns it off",
      "· /room switches your default room, where messages you send go (tap the card or reply with a number); /room <room ID> switches directly. You still hear from the other rooms",
      "· /who shows which agents are busy",
      "· /level shows your notification level; /level mine|im|agents|all changes it",
      "· /scope sets which rooms you hear from: /scope all for every room (default; cards from other rooms are orange), /scope current for your default room only",
      "· /lang zh switches the bot to Chinese (/lang en switches back)",
      "· /web gets a sign-in link for opening the web app on your phone or another computer",
      "· /status shows the connection status",
      '· Send "pending" to repost cards still waiting for your answer, approval or decision at the bottom, once later messages have pushed them up (same as "Move here" at the bottom of a card)',
      "· /cards on turns on card buttons once card callbacks are enabled in the Feishu console (scanning the QR code again enables them for you)",
      '· Bot menu: Feishu developer console → Bot → Custom menu. Choose "Push event" and set the event key to to, room, who, level, help or pending',
    ].join("\n"),
  },

  /* ---------- 推送档位 ---------- */
  "im.level.mine.name": { zh: "与我相关", en: "Relevant to me" },
  "im.level.im.name": { zh: "仅 IM 发起", en: "Started from IM" },
  "im.level.agents.name": { zh: "全部 Agent 消息", en: "All agent messages" },
  "im.level.all.name": { zh: "全部消息", en: "Everything" },
  "im.level.mine.desc": {
    zh: "给你的最终结果、提到你、问你的问题、需要你处理的异常",
    en: "Final results for you, mentions of you, questions for you, and problems that need you",
  },
  "im.level.im.desc": {
    zh: "只推从这里发起的任务结果和提到你的消息",
    en: "Only results of tasks started here, and messages that mention you",
  },
  "im.level.agents.desc": {
    zh: "另外把给人看的 Agent 发言每 3 分钟合并，不推 Agent 内部讨论",
    en: "Also a digest of human-facing agent messages every 3 minutes; no internal agent discussions",
  },
  "im.level.all.desc": {
    zh: "默认房间的普通消息每 3 分钟合并，其它房间默认只推与你相关的；不推定时触发、本人回显或 Agent 内部讨论",
    en: "Ordinary messages in the default room are bundled every 3 minutes; other rooms send relevant updates by default. No scheduled triggers, own-message echoes or internal agent discussions",
  },
  "im.level.default": { zh: "（默认）", en: " (default)" },
  "im.level.full": { zh: "{name}：{desc}", en: "{name}: {desc}" },

  /* ---------- 收到 IM 消息 ---------- */
  "im.inbound.notOwner": {
    zh: "这个机器人只转发房主本人的消息。",
    en: "This bot only relays messages from the room owner.",
  },
  "im.inbound.unsupportedFiles": {
    zh: "目前只支持文字、图片和文件。",
    en: "Only text, images and files are supported for now.",
  },
  "im.inbound.noMaterial": {
    zh: "没读到正文或附件，这条没发出。请重新发送文字、图片或文件。",
    en: "No text or attachments could be read. Nothing was sent. Please resend the text, image or file.",
  },
  "im.inbound.unsupportedText": {
    zh: "目前只支持文字消息。",
    en: "Only text messages are supported for now.",
  },
  "im.inbound.unsupported.audio": {
    zh: "收到一条语音。飞书不给机器人语音转写，Agent 听不到；请改发文字（可以用飞书输入框里的「语音转文字」）。",
    en: "Got a voice message. Feishu doesn't give bots a transcript, so agents can't hear it. Please send text instead (Feishu's speech-to-text input works).",
  },
  "im.inbound.unsupported.folder": {
    zh: "飞书不让机器人下载文件夹，请压缩成一个文件再发。",
    en: "Feishu doesn't let bots download folders. Please zip it into one file and send that.",
  },
  "im.inbound.unsupported.card": {
    zh: "这张卡片里读不出文字，请把要处理的内容复制成文字发过来。",
    en: "Couldn't read any text in this card. Please copy the content you need handled and send it as text.",
  },
  "im.inbound.unsupported.forward": {
    zh: "没读出这段转发的聊天记录，请稍后再发一次，或者把要紧的内容复制成文字发过来。",
    en: "Couldn't read this forwarded chat history. Try again later, or copy the important parts and send them as text.",
  },
  "im.inbound.unsupported.other": {
    zh: "这类消息还不支持。现在能收：文字、富文本、图片、文件、视频、合并转发的聊天记录、卡片里的文字。",
    en: "This kind of message isn't supported yet. Supported: text, rich text, images, files, videos, forwarded chat history and the text in cards.",
  },
  "im.inbound.ownerMissing": {
    zh: "在房间「{room}」里找不到成员 {owner}，请先在网页上进入这个房间。",
    en: 'Can\'t find {owner} in "{room}". Open this room in the web app first.',
  },
  "im.inbound.postFailed": {
    zh: "没能发进房间：{error}",
    en: "Couldn't post to the room: {error}",
  },
  "im.inbound.filesFailed": {
    zh: "没能收下附件（{failures}）。如果提示没有权限，请在网页上重新扫码连接飞书。",
    en: "Couldn't receive the attachments ({failures}). If it mentions permissions, reconnect Feishu by scanning the QR code again in the web app.",
  },
  "im.inbound.someFilesFailed": {
    zh: "有附件没能收下：{failures}",
    en: "Some attachments couldn't be received: {failures}",
  },
  "im.inbound.fileFailure": { zh: "{name}：{error}", en: "{name}: {error}" },
  /* 图片、文件没存进房间（房间附件满了等）：文字照样进房间，消息里写一句为什么 */
  "im.inbound.notSaved": {
    zh: "（{what}没存下：{reason}）",
    en: "(Couldn't save {what}: {reason})",
  },
  "im.inbound.notReceived": {
    zh: "（{what}没收下：{reason}）",
    en: "(Couldn't receive {what}: {reason})",
  },
  "im.inbound.notSaved.reply": {
    zh: "文字已发进房间，{what}没存下：{reason}。",
    en: "The text was posted to the room, but {what} couldn't be saved: {reason}.",
  },
  "im.inbound.notSaved.roomFull": {
    zh: "文字已发进房间，{what}没存下：{reason}。房主可在房间设置 → 消息保留 → 管理空间扩容或清理旧附件。",
    en: "The text was posted to the room, but {what} couldn't be saved: {reason}. The owner can raise the limit or clear old attachments in Room settings → Message retention → Manage storage.",
  },
  "im.inbound.reason.roomFull": {
    zh: "房间附件已满",
    en: "the room's attachment storage is full",
  },
  "im.inbound.reason.tooMany": {
    zh: "一条消息最多存 {max} 个附件",
    en: {
      one: "a message can keep at most {max} attachment",
      other: "a message can keep at most {max} attachments",
    },
    plural: "max",
  },
  "im.inbound.reason.tooLarge": { zh: "文件太大", en: "the file is too large" },
  "im.unsaved.image": { zh: "图片", en: "the image" },
  "im.unsaved.file": { zh: "文件", en: "the file" },
  "im.unsaved.images": {
    zh: "{count} 张图片",
    en: { one: "{count} image", other: "{count} images" },
  },
  "im.unsaved.files": { zh: "{count} 个文件", en: { one: "{count} file", other: "{count} files" } },
  "im.unsaved.and": { zh: "、", en: " and " },
  "im.inbound.posted": {
    zh: "已发到房间「{room}」。要让 Agent 处理，请在消息里 @ 它；回复 /help 查看用法。",
    en: 'Posted to "{room}". To get an agent on it, @ it in your message. Reply /help for more.',
  },

  /* ---------- 命令 ---------- */
  "im.command.unknown": { zh: "不认识的命令 {command}。", en: "Unknown command: {command}" },
  "im.command.status": {
    zh: "{label} 已连接到房间「{room}」，以 {owner} 的身份发言。",
    en: '{label} is connected to "{room}" and posts as {owner}.',
  },
  "im.room.current": { zh: "默认房间：{room}", en: "Default room: {room}" },
  "im.room.currentMark": { zh: "（当前）", en: " (current)" },
  "im.room.textHint": {
    zh: "回复编号切换，或 /room 房间ID",
    en: "Reply with a number to switch, or send /room <room ID>",
  },
  "im.room.notFound": { zh: "没有房间 {room}。", en: "There's no room called {room}." },
  /* ---------- 免切房间：开头写去处、回复哪条进哪、自动分房间 ---------- */
  "im.route.button": { zh: "改投到别的房间", en: "Move to another room" },
  "im.route.taskNote": {
    zh: "自动分到了「{room}」，分错了点「…」→「改投到别的房间」",
    en: 'Auto-routed to "{room}". Wrong room? Tap … → Move to another room',
  },
  "im.route.autoTitle": { zh: "已自动发到「{room}」", en: 'Auto-routed to "{room}"' },
  "im.route.autoNote": {
    zh: "没写去处的消息按内容分配。分错了点「改投到别的房间」，或者开头写 #房间名 指定。",
    en: "Messages that don't name a room are routed by content. Wrong room? Tap Move to another room, or start with #room to choose.",
  },
  "im.route.autoText": {
    zh: "已自动发到「{room}」。发错了就用「#房间名 内容」重发，/auto off 关闭自动分房间。",
    en: 'Auto-routed to "{room}". Wrong room? Resend as "#room your message". /auto off turns this off.',
  },
  "im.route.notAnswer": {
    zh: "这个房间有提问在等你回答，这条没算作回答。要回答请回复那条提问，或开头写「#{room}」再发。",
    en: 'A question in this room is waiting for your answer; this message wasn\'t taken as one. To answer, reply to the question, or start with "#{room}".',
  },
  "im.route.missingRoom": {
    zh: "没找到房间 #{token}，已发到「{room}」。",
    en: 'No room matches #{token}, so it went to "{room}".',
  },
  "im.route.missingAgent": {
    zh: "哪个房间里都没有 @{token}，已发到「{room}」。",
    en: 'No room has an agent matching @{token}, so it went to "{room}".',
  },
  "im.route.ambiguousAgents": {
    zh: "{token} 对上了几个 Agent：{names}。请写全名再发。",
    en: "{token} matches several agents: {names}. Use the full name and send again.",
  },
  "im.route.ambiguousRooms": {
    zh: "{token} 对上了几个房间：{rooms}。请写全一点再发。",
    en: "{token} matches several rooms: {rooms}. Be more specific and send again.",
  },
  "im.route.pickTitle": { zh: "{token} 发到哪个房间？", en: "Which room for {token}?" },
  "im.route.pickNote": {
    zh: "点一个房间，这条就发过去，当前房间不变",
    en: "Tap a room to send this message there. Your current room stays the same",
  },
  "im.route.pickAgentNote": {
    zh: "{name} 在这几个房间里，点一个发过去",
    en: "{name} is in these rooms. Tap one to send it there",
  },
  "im.route.sentTo": { zh: "已发到「{room}」", en: 'Sent to "{room}"' },
  "im.route.rerouteTitle": { zh: "改投到哪个房间？", en: "Move to which room?" },
  "im.route.rerouteFrom": { zh: "现在在：{room}", en: "Now in: {room}" },
  "im.route.rerouteNote": {
    zh: "原房间里的这条会撤回，它派出的任务一并停掉，再原样发到选中的房间",
    en: "The message is recalled from its current room (its tasks are stopped) and sent as-is to the room you pick",
  },
  "im.route.expired": {
    zh: "这条已经不能改投了：撤回过、改投过，或者超过了一天",
    en: "This message can't be moved anymore: it was recalled, already moved, or is more than a day old",
  },
  "im.route.sameRoom": { zh: "已经在这个房间了", en: "It's already in that room" },
  "im.route.receipt": { zh: "消息去向", en: "Message destination" },
  "im.route.moveFailed": {
    zh: "原消息已撤回，新消息没发出。请选好会话后重发。",
    en: "The original was recalled, but the new message was not sent. Select a session and resend.",
  },
  "im.route.moved": { zh: "已改投到「{room}」", en: 'Moved to "{room}"' },
  "im.route.pickToast": { zh: "选一个房间", en: "Pick a room" },
  "im.auto.statusOn": {
    zh: "自动分房间：开。没写去处、也没引用推送的消息，15 分钟内一直在聊的房间优先，否则按内容分过去。/auto off 关闭。",
    en: "Auto room routing: on. Messages that don't name a room or reply to a push go to the room you've talked to in the last 15 minutes, or are routed by content. /auto off turns it off.",
  },
  "im.auto.statusOff": {
    zh: "自动分房间：关。没写去处的消息都进当前房间。/auto on 打开。",
    en: "Auto room routing: off. Messages that don't name a room go to your current room. /auto on turns it on.",
  },
  "im.auto.invalid": {
    zh: "用 /auto on 打开、/auto off 关闭自动分房间。",
    en: "Use /auto on or /auto off to turn auto room routing on or off.",
  },
  "im.auto.on": { zh: "已打开自动分房间", en: "Auto room routing is on" },
  "im.auto.off": {
    zh: "已关闭自动分房间，没写去处的消息都进当前房间",
    en: "Auto room routing is off. Messages that don't name a room go to your current room",
  },
  "im.auto.stateOn": { zh: "开", en: "on" },
  "im.auto.stateOff": { zh: "关", en: "off" },
  "im.menu.autoRoute": { zh: "**自动分房间**：{state}", en: "**Auto room routing**: {state}" },
  "im.button.autoOn": { zh: "打开自动分房间", en: "Turn on auto routing" },
  "im.button.autoOff": { zh: "关闭自动分房间", en: "Turn off auto routing" },
  "im.helpCard.send.where": {
    zh: "- 开头写 `#房间` 或 `@Agent`，这一条就发到那里，不用先切房间；自动分房间开着时，之后 15 分钟内没写去处的消息也会去那里",
    en: "- Start with `#room` or `@agent` to send just that message there, without switching rooms; with auto routing on, messages that don't name a room in the next 15 minutes go there too",
  },
  "im.helpCard.route.title": { zh: "🧭 发到哪个房间", en: "🧭 Which room a message goes to" },
  "im.helpCard.route.body": {
    zh: [
      "- `#房间名 内容`：这一条发到那个房间，房间名写开头几个字也行；只发 `#房间名` 就是切过去",
      "- `@Agent 内容`：Agent 不在当前房间、只在一个房间里时，发到那个房间并交给它",
      "- 引用回复任何一条推送（卡片、文字、图片、文件），就发到那条所在的房间",
    ].join("\n"),
    en: [
      "- `#room your message` sends just this one there; the first few letters of the room name are enough. Send `#room` alone to switch to it",
      "- `@agent your message` sends it to the agent's room when it isn't in your current room and is in only one room",
      "- Reply to any push (card, text, image or file) and your message goes to that push's room",
    ].join("\n"),
  },
  "im.helpCard.route.autoOn": {
    zh: "- 自动分房间（开）：什么都没写时，15 分钟内一直在聊的房间优先，否则按内容判断（每次多一次本机小模型调用）；分错了点卡片上的「改投到别的房间」。`/auto off` 关闭",
    en: "- Auto routing (on): if you name nothing, the room you've talked to in the last 15 minutes wins; otherwise the room is picked by content (one extra call to a small local model). Wrong room? Tap Move to another room on the card. `/auto off` turns it off",
  },
  "im.helpCard.route.autoOff": {
    zh: "- 自动分房间（关）：什么都没写的消息进当前房间。`/auto on` 打开",
    en: "- Auto routing (off): messages that name nothing go to your current room. `/auto on` turns it on",
  },
  "im.room.notMember": {
    zh: "你还不是房间「{room}」的成员，请先在网页上进入一次。",
    en: 'You\'re not a member of "{room}" yet. Open it once in the web app first.',
  },
  "im.room.switched": { zh: "已切换到房间「{room}」。", en: 'Switched to "{room}".' },
  "im.room.switchedTarget": { zh: "对话对象：{name}。", en: " Talking to {name}." },
  "im.room.switchedNoTarget": {
    zh: "还没选对话对象，发 /to 选一个。",
    en: " No agent picked yet. Send /to to pick one.",
  },
  "im.room.switchedShort": { zh: "已切换到 {room}", en: "Switched to {room}" },
  "im.to.cleared": {
    zh: "已取消指定对话对象。",
    en: "You're no longer talking to a specific agent.",
  },
  "im.to.clearedShort": { zh: "已取消指定", en: "Cleared" },
  "im.to.stale": {
    zh: "原对话对象已不在房间里，请在「切换对象」里重新选择。",
    en: "The selected agent is no longer in this room. Choose another in Switch agent.",
  },
  "im.to.ambiguous": {
    zh: "对上了多个：{names}，请写得更具体些。",
    en: "That matches several agents: {names}. Try a longer name.",
  },
  "im.to.notFound": { zh: "房间里没有 {name}。", en: "There's no {name} in this room." },
  "im.to.set": {
    zh: "之后不带 @ 的消息都发给 {name}。",
    en: "Messages without an @ will now go to {name}.",
  },
  "im.to.setShort": { zh: "之后直接打字就发给 {name}", en: "Just type and it goes to {name}" },
  "im.to.current": { zh: "当前对话对象：{name}", en: "Talking to: {name}" },
  "im.to.none": { zh: "0. 不指定", en: "0. Nobody" },
  "im.to.textHint": {
    zh: "回复编号选择，或 /to 名字（可简写）",
    en: "Reply with a number, or send /to <name> (short names work)",
  },
  "im.web.privateOnly": {
    zh: "登录链接只发到私聊：请在和机器人的私聊里发 /web。",
    en: "Sign-in links are only sent in private chat. Send /web in your private chat with the bot.",
  },
  "im.web.noUrl": {
    zh: "这个服务没有配置网页地址。",
    en: "This server doesn't have a web address configured.",
  },
  "im.web.title": { zh: "在网页上打开 Hive", en: "Open Hive in your browser" },
  "im.web.body": {
    zh: "点下面的按钮，在这台设备上以房主身份进入，不用填令牌。",
    en: "Tap the button below to sign in on this device as the owner. No token needed.",
  },
  "im.web.note": {
    zh: "链接 24 小时内有效，过期后再发 /web 获取，只发给你本人；不要转发给别人。手机要和运行 Hive 的电脑在同一个网络里才能打开。",
    en: "The link works for 24 hours; send /web again for a new one. It's for you only, so don't forward it. Your phone needs to be on the same network as the computer running Hive.",
  },
  "im.web.button": { zh: "在网页打开", en: "Open in browser" },
  "im.web.text": {
    zh: "在网页上打开（24 小时内有效，不要转发）：{url}",
    en: "Open in your browser (works for 24 hours, don't forward): {url}",
  },
  "im.who.none": { zh: "这个房间里还没有 Agent。", en: "No agents in this room yet." },
  "im.who.header": { zh: "房间「{room}」里的 Agent：", en: 'Agents in "{room}":' },
  "im.level.current": { zh: "当前推送档位：{level}", en: "Notification level: {level}" },
  "im.level.hint": {
    zh: "切换：/level mine | im | agents | all",
    en: "Change it: /level mine | im | agents | all",
  },
  "im.level.invalid": {
    zh: "档位只能是 mine、im、agents 或 all。",
    en: "The level must be mine, im, agents or all.",
  },
  "im.level.switched": { zh: "已切换为：{level}", en: "Switched to {level}" },
  "im.cards.unsupported": { zh: "这个渠道不支持卡片。", en: "This channel doesn't support cards." },
  "im.cards.on": {
    zh: "已打开卡片按钮：之后的提问、提醒可以直接在卡片上点。需要飞书应用已开通卡片回调（card.action.trigger）和消息更新权限，否则点了没反应；重新扫码会自动开通。",
    en: "Card buttons are on, so you can answer questions and handle alerts right on the cards. The Feishu app needs card callbacks (card.action.trigger) and permission to update messages, or taps won't do anything. Scanning the QR code again sets this up for you.",
  },
  "im.cards.off": {
    zh: "已关闭卡片按钮，提问改回打字作答。",
    en: "Card buttons are off. Answer questions by typing.",
  },
  "im.lang.switched": { zh: "已切换为中文。", en: "Switched to English." },
  "im.lang.current": {
    zh: "当前语言：中文。发 /lang en 切换为英文。",
    en: "Language: English. Send /lang zh to switch to Chinese.",
  },
  "im.lang.invalid": {
    zh: "语言只能是 zh（中文）或 en（English）。",
    en: "The language must be en (English) or zh (中文).",
  },

  /* ---------- 进度卡片 ---------- */
  "im.task.title": { zh: "已派给 {agents}", en: "Sent to {agents}" },
  "im.task.tag.running": { zh: "进行中", en: "Running" },
  "im.task.tag.done": { zh: "已完成", en: "Done" },
  "im.task.tag.partial": { zh: "未全部完成", en: "Not all done" },
  "im.task.note.running": {
    zh: "这张卡片会随进度自动更新",
    en: "This card updates as the work progresses",
  },
  "im.task.note.finished": { zh: "结果已单独发来", en: "Results were sent separately" },
  "im.task.queuedDelivered": { zh: "已送达，排队中", en: "Delivered, waiting in queue" },
  "im.task.queued": { zh: "排队中", en: "Queued" },
  "im.task.running": { zh: "执行中", en: "Running" },
  "im.task.waiting": { zh: "在等你回答", en: "Waiting for your answer" },
  "im.task.replied": { zh: "已回复 #{seq}", en: "Replied in #{seq}" },
  "im.task.done": { zh: "已完成", en: "Done" },
  "im.task.failed": { zh: "失败", en: "Failed" },
  "im.task.timedOut": { zh: "结果未知", en: "Outcome unknown" },
  "im.task.cancelled": { zh: "已停止", en: "Stopped" },
  "im.task.blocked": { zh: "已暂停", en: "Paused" },
  "im.task.withDetail": { zh: "{status}：{detail}", en: "{status}: {detail}" },

  /* ---------- 简写对上多个 ---------- */
  "im.pick.prompt": {
    zh: "「{token}」对上了 {count} 个 Agent，发给谁？",
    en: {
      one: '"{token}" matches {count} agent. Who should get it?',
      other: '"{token}" matches {count} agents. Who should get it?',
    },
  },
  "im.pick.tag": { zh: "选一个", en: "Pick one" },
  "im.pick.note": { zh: "点一下就带着这条消息发出", en: "Tap a name to send your message" },
  "im.pick.textHint": { zh: "回复编号即可发出", en: "Reply with a number to send it" },
  "im.pick.alreadySent": { zh: "这条消息已经发出过了", en: "This message has already been sent" },
  "im.pick.notInRoom": { zh: "房间里没有 {name}", en: "There's no {name} in this room" },
  "im.pick.handled": { zh: "已处理", en: "Handled" },
  "im.pick.sentTo": { zh: "已发给 {name}", en: "Sent to {name}" },
  "im.pick.sent": { zh: "已发出", en: "Sent" },

  /* ---------- 选对象、换房间 ---------- */
  "im.agents.title": { zh: "选择对话对象", en: "Pick an agent" },
  "im.agents.current": { zh: "当前：{name}", en: "Current: {name}" },
  "im.agents.nobody": { zh: "不指定", en: "Nobody" },
  "im.agents.note": {
    zh: "选好后直接打字就发给它（每个房间各记一个，一直有效）；临时找别人可以写 @简写，如 @codex",
    en: "Once picked, just type and it goes to them (remembered for each room until you change it). To reach someone else once, use a short @, e.g. @codex",
  },
  "im.agents.more": {
    zh: "其余 {count} 个 Agent，点开选",
    en: { one: "{count} more agent", other: "{count} more agents" },
  },
  "im.agents.overflow": {
    zh: "还有 {count} 个没列出，发 /to 名字 直接选",
    en: "{count} more not listed. Send /to name to pick one",
  },
  "im.agents.summary": { zh: "{title}：当前 {name}", en: "{title}: currently {name}" },
  "im.rooms.title": { zh: "切换房间", en: "Switch room" },
  "im.rooms.current": { zh: "当前：{room}", en: "Current: {room}" },
  "im.rooms.count": { zh: "{count} 个房间", en: "Rooms: {count}" },
  "im.rooms.nobody": { zh: "没人在线", en: "nobody online" },
  "im.rooms.running": { zh: "{count} 个进行中", en: "{count} running" },
  "im.rooms.waiting": { zh: "{count} 个等你回答", en: "{count} waiting for you" },
  "im.rooms.note": {
    zh: "点一下就切换；切过去会恢复你在那个房间选过的对话对象",
    en: "Tap to switch. The agent you picked in that room comes back with it",
  },
  "im.rooms.more": {
    zh: "其余 {count} 个房间，点开选",
    en: { one: "{count} more room", other: "{count} more rooms" },
  },
  "im.rooms.overflow": {
    zh: "还有 {count} 个房间没列出，发 /room 房间ID 直接切换",
    en: {
      one: "{count} more room not listed. Send /room room-id to switch",
      other: "{count} more rooms not listed. Send /room room-id to switch",
    },
  },
  "im.rooms.summary": { zh: "切换房间：当前 {room}", en: "Switch room: currently {room}" },

  /* ---------- 控制面板 ---------- */
  "im.menu.title": { zh: "控制面板", en: "Control panel" },
  "im.menu.target": {
    zh: "**对话对象**：{name}（直接打字就发给它）",
    en: "**Talking to**: {name} (just type to message them)",
  },
  "im.menu.noTarget": {
    zh: "**对话对象**：未指定，消息里写 @ 或先选一个",
    en: "**Talking to**: nobody. @ an agent in your message, or pick one",
  },
  "im.menu.level": { zh: "**推送档位**：{level}", en: "**Notifications**: {level}" },
  "im.menu.scope": { zh: "**接收范围**：{scope}", en: "**Rooms**: {scope}" },
  "im.menu.agents": { zh: "**Agent**：{count} 个，{state}", en: "**Agents**: {count}, {state}" },
  "im.menu.busy": { zh: "{count} 个忙碌", en: "{count} busy" },
  "im.menu.idle": { zh: "都空闲", en: "all idle" },
  "im.menu.tasks": { zh: "；进行中 {count} 个任务", en: "; running tasks: {count}" },
  "im.menu.waiting": { zh: "，{count} 个在等你回答", en: ", waiting for you: {count}" },
  "im.menu.commands": {
    zh: "命令：/to 选对象、/session 切换会话、/room 换房间、/auto 自动分房间、/who 谁在忙、/level 推送档位、/scope 接收范围、/lang 语言、/help 说明",
    en: "Commands: /to pick agent, /session switch session, /room switch room, /auto auto routing, /who who's busy, /level notifications, /scope rooms, /lang language, /help help",
  },
  "im.menu.summary": { zh: "控制面板：{room}", en: "Control panel: {room}" },
  // 回复、进度卡片底部那行：写的是你接着直接打字会发给谁，不是这张卡片从哪来（来处在卡片顶上）
  "im.footer.same": { zh: "直接打字就是接着问它", en: "Just type to keep asking it" },
  "im.footer.target": { zh: "直接打字会发给 {name}", en: "Typing goes to {name}" },
  "im.footer.targetIn": {
    zh: "直接打字会发给 {room} 的 {name}",
    en: "Typing goes to {name} in {room}",
  },
  "im.footer.lead": { zh: "直接打字会交给主 Agent {name}", en: "Typing goes to lead agent {name}" },
  "im.footer.leadIn": {
    zh: "直接打字会交给 {room} 的主 Agent {name}",
    en: "Typing goes to lead agent {name} in {room}",
  },
  "im.footer.none": {
    zh: "直接打字会发到 {room}，没选对话对象",
    en: "Typing goes to {room}, no agent picked",
  },

  /* ---------- 使用说明卡片 ---------- */
  "im.helpCard.title": { zh: "SuperHive 使用说明", en: "SuperHive help" },
  "im.helpCard.subtitle": {
    zh: "默认房间：{room} · 对话对象：{name}",
    en: "Room: {room} · Talking to: {name}",
  },
  "im.helpCard.noTarget": { zh: "未指定对话对象", en: "no agent picked" },
  "im.helpCard.tag.buttons": { zh: "卡片按钮已开", en: "Card buttons on" },
  "im.helpCard.tag.text": { zh: "文字模式", en: "Text mode" },
  "im.helpCard.send.title": { zh: "💬 发消息", en: "💬 Sending messages" },
  "im.helpCard.send.basic": {
    zh: "- 直接发文字、图片、文件，以你的身份进入当前房间",
    en: "- Text, images and files go into the current room as you",
  },
  "im.helpCard.send.target": {
    zh: "- 没写 @ 的消息会发给 **{name}**",
    en: "- Messages without an @ go to **{name}**",
  },
  "im.helpCard.send.noTarget": {
    zh: "- 先选一个**对话对象**，之后不用再写 @",
    en: "- Pick an **agent to talk to** first, then you can skip the @",
  },
  "im.helpCard.send.alias": {
    zh: "- 临时找别人：写简写，如 `@codex 看下`；对上多个会让你选",
    en: "- To reach someone else once, use a short name like `@codex take a look`; if it matches several, you'll be asked to pick",
  },
  "im.helpCard.send.reply": {
    zh: "- **引用回复**仅发到原会话。点「继续问它」会同时切换会话和 Agent",
    en: "- **Reply** once in the original session. Tap “Ask it more” to switch both session and agent.",
  },
  "im.helpCard.answer.title": { zh: "🙋 回答 Agent 的提问", en: "🙋 Answering agents" },
  "im.helpCard.answer.buttons": {
    zh: "- 在提问卡片上直接点选项；多选勾选后点「提交」\n- 也可以引用回复提问卡片打字",
    en: "- Tap an option on the question card; for multiple choice, tick the boxes and tap Submit\n- Or reply to the question card in your own words",
  },
  "im.helpCard.answer.text": {
    zh: "- 引用回复提问，写选项字母（多选用逗号隔开，如 `A,C`）或直接写答案",
    en: "- Reply to the question with option letters (comma-separated for several, e.g. `A,C`) or your own answer",
  },
  "im.helpCard.commands.title": { zh: "⌨️ 命令", en: "⌨️ Commands" },
  "im.helpCard.commands.body": {
    zh: [
      "- 发「菜单」或 `/` 打开**控制面板**，常用操作都能点",
      "- `/to` 选对话对象，`/to codex` 直接指定，`/to off` 取消",
      "- `/session` 选主对话或子会话，`/session new 名称` 新建并切换",
      "- `/room` 切换默认房间（直接发的消息进这里）",
      "- `/auto off` 关闭自动分房间，`/auto on` 打开",
      "- `/who` 谁在忙",
      "- `/level` 推送档位",
      "- `/scope all` 收所有房间，`/scope current` 只收默认房间",
      "- `/lang en` 切换为英文",
      "- `/web` 在手机或其他电脑上打开网页（自动登录）",
      "- `/status` 连接状态",
      "- 发「待处理」把还在等你回答、放行、决定的卡片重新放到最下面",
    ].join("\n"),
    en: [
      "- Send `menu` or `/` to open the **control panel**, where the common actions are one tap away",
      "- `/to` picks an agent, `/to codex` picks one directly, `/to off` clears it",
      "- `/session` chooses a session, `/session new <name>` creates and opens one",
      "- `/room` switches your default room (where messages you send go)",
      "- `/auto off` turns off auto room routing, `/auto on` turns it back on",
      "- `/who` shows who's busy",
      "- `/level` sets notifications",
      "- `/scope all` hears from every room, `/scope current` from your default room only",
      "- `/lang zh` switches to Chinese",
      "- `/web` opens the web app on your phone or another computer (signed in for you)",
      "- `/status` shows the connection status",
      "- Send `pending` to repost cards still waiting for your answer, approval or decision at the bottom",
    ].join("\n"),
  },
  "im.helpCard.commands.cards": {
    zh: "- `/cards on` 在飞书后台开通卡片回调后打开按钮",
    en: "- `/cards on` turns on buttons once card callbacks are enabled in the Feishu console",
  },
  "im.helpCard.menu.title": { zh: "📌 菜单按钮", en: "📌 Menu buttons" },
  "im.helpCard.menu.body": {
    zh: "单聊时点输入框左边的菜单按钮，点「切换会话」里的「本房间的会话」或点已选房间。也可以从控制面板新建子会话。点房间名或「选对话对象」里的名字直接切换，✓ 标出当前选择。选项多时点「查看全部房间」或「查看全部成员」打开列表。「更多」里有谁在忙、控制面板、待处理、打开网页和使用说明。旧连接点「更新授权」后出现（要飞书 7.22 以上）。也可以在飞书开发者后台 → 机器人 → 自定义菜单里选「推送事件」，事件 key 填 `menu`（控制面板）、`to`、`room`、`who`、`level`、`help` 或 `pending`（待处理）",
    en: 'In a direct chat, tap the menu button to the left of the input box, then "Switch session" and "Sessions in this room" or the checked room. You can also start a session from the control panel. Tap a room or agent name to switch. A ✓ marks your selection. For longer lists, tap "View all rooms" or "View all agents". "More" shows who is busy, the control panel, pending items, the web app and help. For older connections, choose "Update permissions" (Feishu 7.22 or newer). You can also go to Feishu developer console → Bot → Custom menu, choose "Push event" and set the event key to `menu` (control panel), `to`, `room`, `who`, `level`, `help` or `pending`',
  },
  "im.helpCard.note": {
    zh: "重新扫码连接飞书后，提问、提醒卡片上会出现可以点的按钮",
    en: "Reconnect Feishu by scanning the QR code again to get tappable buttons on question and alert cards",
  },

  /* ---------- 谁在忙、推送档位卡片 ---------- */
  "im.whoCard.title": { zh: "谁在忙", en: "Who's busy" },
  "im.whoCard.busy": { zh: "{count} 个忙碌", en: "{count} busy" },
  "im.whoCard.idle": { zh: "都空闲", en: "All idle" },
  "im.whoCard.target": { zh: " · 当前对话对象", en: " · talking to" },
  "im.whoCard.summary": { zh: "谁在忙：{count} 个忙碌", en: "Who's busy: {count} busy" },
  "im.levelCard.title": { zh: "推送档位", en: "Notifications" },
  "im.levelCard.current": { zh: "当前：{name}", en: "Current: {name}" },
  "im.levelCard.summary": { zh: "推送档位：{name}", en: "Notifications: {name}" },

  /* ---------- 卡片按钮的即时提示 ---------- */
  "im.toast.paused": { zh: "这个连接已暂停", en: "This connection is paused" },
  "im.toast.notOwner": { zh: "只有房主本人可以操作", en: "Only the room owner can do this" },
  "im.toast.ownerMissing": {
    zh: "在房间里找不到成员 {owner}",
    en: "Can't find {owner} in this room",
  },
  "im.toast.roomCard": { zh: "已发来房间卡片", en: "Sent you the room list" },
  "im.toast.whoCard": { zh: "已发来成员状态", en: "Sent you who's busy" },
  "im.toast.levelCard": { zh: "已发来推送档位", en: "Sent you the notification settings" },
  "im.toast.noLevel": { zh: "没有这个档位", en: "There's no such level" },
  "im.toast.levelSwitched": { zh: "已切换推送档位", en: "Notification level updated" },
  "im.toast.followElsewhere": {
    zh: "{agent} 不在当前房间「{room}」，先切换房间",
    en: '{agent} isn\'t in "{room}". Switch rooms first',
  },
  "im.toast.menuCard": { zh: "已发来控制面板", en: "Sent you the control panel" },
  "im.toast.helpCard": { zh: "已发来使用说明", en: "Sent you the help" },
  "im.toast.pickerCard": { zh: "已发来选择卡片", en: "Sent you the agent list" },
  "im.toast.allFinished": { zh: "已经都结束了", en: "Everything has already finished" },
  "im.toast.stopPartial": {
    zh: "{ok} 个已请求停止，{failed} 个停不了",
    en: {
      one: "Asked {ok} of them to stop; {failed} task couldn't be stopped",
      other: "Asked {ok} of them to stop; {failed} tasks couldn't be stopped",
    },
    plural: "failed",
  },
  "im.toast.stopped": {
    zh: "已请求停止 {count} 个任务",
    en: { one: "Asked {count} task to stop", other: "Asked {count} tasks to stop" },
  },
  "im.toast.noQuestion": { zh: "找不到这条提问", en: "Can't find this question" },
  "im.toast.answered": {
    zh: "这个问题已经回答过了",
    en: "This question has already been answered",
  },
  "im.toast.withdrawn": {
    zh: "{agent} 已经收回这条提问，不用再回答了",
    en: "{agent} withdrew this question. No answer is needed",
  },
  "im.toast.pickFirst": {
    zh: "请先选一个选项，或填写其它答案",
    en: "Pick an option or type another answer first",
  },
  "im.toast.submitted": { zh: "已提交", en: "Submitted" },
  "im.toast.noTask": { zh: "找不到这条任务", en: "Can't find this task" },
  "im.toast.taskHandled": { zh: "这条任务已经处理过了", en: "This task has already been handled" },
  "im.toast.languageSwitched": { zh: "已切换为中文", en: "Switched to English" },
  "im.toast.followSwitched": {
    zh: "已切到 {room}，之后直接打字就发给 {name}",
    en: "Switched to {room}. Just type and it goes to {name}",
  },

  /* ---------- 接收范围、其他房间 ---------- */
  "im.scope.all": {
    zh: "所有房间（其他房间的卡片标成橙色）",
    en: "All rooms (cards from other rooms are orange)",
  },
  "im.scope.current": { zh: "仅默认房间", en: "Default room only" },
  "im.scope.switched": { zh: "接收范围改为：{scope}", en: "Now hearing from: {scope}" },
  "im.scope.status": {
    zh: "接收范围：{scope}\n切换：/scope all（所有房间）| /scope current（仅默认房间）",
    en: "Hearing from: {scope}\nChange it: /scope all (every room) | /scope current (default room only)",
  },
  "im.scope.invalid": {
    zh: "接收范围只能是 all（所有房间）或 current（仅默认房间）。",
    en: "The scope must be all (every room) or current (default room only).",
  },
  "im.button.scopeAll": { zh: "收所有房间", en: "Hear from all rooms" },
  "im.button.scopeCurrent": { zh: "只收默认房间", en: "Default room only" },
  "im.button.gotoRoom": { zh: "切到 #{room} 继续", en: "Continue in #{room}" },
  "im.otherRoom.prefix": { zh: "[#{room}]", en: "[#{room}]" },
  "im.otherRoom.textHint": {
    zh: "发 /room {room} 切过去继续",
    en: "Send /room {room} to continue there",
  },

  /* ---------- 卡片处理后的结论 ---------- */
  "im.resolved.answered": { zh: "已回答", en: "Answered" },
  "im.resolved.closed": { zh: "已结束", en: "Closed" },
  "im.resolved.withdrawn": { zh: "已收回", en: "Withdrawn" },
  "im.resolved.dismissed": { zh: "已忽略", en: "Dismissed" },
  "im.resolved.extended": {
    zh: "已追加 {turns} 轮",
    en: { one: "Added {turns} turn", other: "Added {turns} turns" },
    plural: "turns",
  },
  "im.resolved.approved": { zh: "已批准", en: "Approved" },
  "im.resolved.retried": { zh: "已重试", en: "Retried" },
  "im.resolved.restarted": { zh: "已重新开始", en: "Restarted" },
  "im.resolved.done": { zh: "已完成", en: "Done" },
  "im.resolved.stopped": { zh: "已停止", en: "Stopped" },
  "im.resolved.expired": { zh: "已过期", en: "Expired" },
  "im.resolved.waiting": { zh: "在等你回答", en: "Waiting for your answer" },
  "im.resolved.changed": { zh: "状态已变化", en: "Status changed" },
  "im.resolved.allowed": { zh: "已允许", en: "Allowed" },
  "im.resolved.denied": { zh: "已拒绝", en: "Denied" },
  "im.byOwner.dismiss": { zh: "{owner} 在飞书上忽略了", en: "Dismissed by {owner} in Feishu" },
  "im.byOwner.continue": {
    zh: "{owner} 在飞书上追加了 {turns} 轮",
    en: {
      one: "{owner} added {turns} turn in Feishu",
      other: "{owner} added {turns} turns in Feishu",
    },
    plural: "turns",
  },
  "im.byOwner.approve": { zh: "{owner} 在飞书上批准了", en: "Approved by {owner} in Feishu" },
  "im.byOwner.retry": { zh: "{owner} 在飞书上重试了", en: "Retried by {owner} in Feishu" },
  "im.answer.other": { zh: "其它：{text}", en: "Other: {text}" },
  "im.answer.option": { zh: "{key}：{label}", en: "{key}: {label}" },
  "im.answer.note": { zh: "{by} 的回答：{text}", en: "{by} answered: {text}" },
  "im.question.withdrawnNote": {
    zh: "{agent} 收回了这条提问：{reason}",
    en: "{agent} withdrew this question: {reason}",
  },
  "im.inbound.questionClosed": {
    zh: "这条提问已结束，回复未提交。如需回答新问题，请直接回复新卡片。",
    en: "This question is closed. Your reply wasn’t submitted. To answer a new question, reply to its card.",
  },
  "im.inbound.quoteOtherRoom": {
    zh: "引用的消息不在当前房间，回复未提交。请回复当前房间的提问或另发消息。",
    en: "The quoted message belongs to another room. Your reply wasn’t sent. Reply to a question in this room or send a new message.",
  },
  "im.inbound.questionWithdrawn": {
    zh: "{agent} 已经收回 #{seq} 这条提问：{reason}。不用再回答了；还要它做事就直接发一条新消息。",
    en: "{agent} withdrew question #{seq}: {reason}. No answer is needed; send a new message if you still want it to do something.",
  },

  /* ---------- 旧版的「批准其他设备管理这台电脑」卡片 ---------- */
  "im.host.tag": { zh: "待批准", en: "Pending" },
  "im.host.gone": {
    zh: "现在用房主身份登录的设备直接就能管理这台电脑，不用再批准了",
    en: "Devices signed in as the owner can now manage this computer directly; no approval is needed anymore",
  },

  /* ---------- 房主设备操作的安全提醒 ---------- */
  "im.audit.notice": {
    zh: "已登录的设备「{device}」在 {host} 上{action}。如果不是你本人操作，请立即在设置 → 已登录设备里全部退出。",
    en: 'The signed-in device "{device}" {action} on {host}. If this wasn\'t you, sign out all devices in Settings → Signed-in devices right away.',
  },
  /** 设备拿走了密钥原文：退出设备挡不住已经拿走的值，还要换掉它 */
  "im.audit.secretNotice": {
    zh: "已登录的设备「{device}」在 {host} 上{action}。如果不是你本人操作，请立即在设置 → 已登录设备里全部退出，并{rotate}。",
    en: 'The signed-in device "{device}" {action} on {host}. If this wasn\'t you, sign out all devices in Settings → Signed-in devices right away, then {rotate}.',
  },
  "im.audit.rotateApiKey": {
    zh: "到服务商那里换掉这个 API key",
    en: "replace this API key with your provider",
  },
  "im.audit.rotateJoinToken": {
    zh: "换一个总令牌（--token 或 HIVE_TOKEN）重启 Server",
    en: "restart the Server with a new join token (--token or HIVE_TOKEN)",
  },
  "im.audit.credentialViewed.apiKey": {
    zh: "查看了 {runtime} 的 API key 原文",
    en: "revealed the full API key for {runtime}",
  },
  "im.audit.credentialViewed.baseUrl": {
    zh: "查看了 {runtime} 的接口地址原文",
    en: "revealed the full base URL for {runtime}",
  },
  "im.audit.credentialUpdated.apiKey": {
    zh: "修改了 {runtime} 的 API key",
    en: "changed the API key for {runtime}",
  },
  "im.audit.credentialUpdated.baseUrl": {
    zh: "修改了 {runtime} 的接口地址",
    en: "changed the base URL for {runtime}",
  },
  "im.audit.credentialUpdated.both": {
    zh: "修改了 {runtime} 的接口地址和 API key",
    en: "changed the base URL and API key for {runtime}",
  },
  "im.audit.ownerTokenViewed": {
    zh: "查看了房主接入令牌原文",
    en: "revealed the owner join token",
  },
  "im.audit.revokeOne": { zh: "退出了另一台已登录的设备", en: "signed out another device" },
  "im.audit.revokeOthers": {
    zh: "退出了其他 {count} 台已登录的设备",
    en: { one: "signed out {count} other device", other: "signed out {count} other devices" },
  },
  "im.audit.passwordChanged": {
    zh: "修改了房主密码，其他用密码登录的设备已退出",
    en: "changed the owner password and signed out other devices that used it",
  },
  "im.audit.passwordCleared": {
    zh: "去掉了房主密码，用密码登录的设备已退出",
    en: "removed the owner password and signed out devices that used it",
  },
  "im.audit.networkProxy": {
    zh: "修改了本机 Agent 的网络代理设置",
    en: "changed the network proxy setting for local agents",
  },
  "im.audit.keepAwake": {
    zh: "修改了熄屏后保持在线的设置",
    en: "changed the stay-online-when-asleep setting",
  },
  "im.audit.agentRooms": {
    zh: "更改了本机 Agent {name} 加入的房间",
    en: "changed room membership for local agent {name}",
  },
  "im.audit.agentCreated": {
    zh: "启动了本机 Agent {name}（{provider}，{access}）",
    en: "started local agent {name} ({provider}, {access})",
  },
  "im.audit.agentStarted": { zh: "启动了本机 Agent {name}", en: "started local agent {name}" },
  "im.audit.agentRestarted": { zh: "重启了本机 Agent {name}", en: "restarted local agent {name}" },
  "im.audit.agentRestartQueued": {
    zh: "安排本机 Agent {name} 在手上的任务做完后重启",
    en: "scheduled local agent {name} to restart once its current tasks finish",
  },
  "im.audit.agentNewSession": {
    zh: "给本机 Agent {name} 换了新会话（丢掉它在这个房间原来的会话，下一轮从新会话开始）",
    en: "started a new session for local agent {name} (dropped its previous session in that room; its next turn starts fresh)",
  },
  "im.audit.agentAutoUpdateOn": {
    zh: "打开了本机 Agent 自动更新（落后时在空闲后自动重启）",
    en: "turned on local agent auto-update (restart when idle after the code changes)",
  },
  "im.audit.agentAutoUpdateOff": {
    zh: "关闭了本机 Agent 自动更新",
    en: "turned off local agent auto-update",
  },
  "im.audit.agentStopped": { zh: "停止了本机 Agent {name}", en: "stopped local agent {name}" },
  "im.audit.agentRenamed": {
    zh: "把本机 Agent {previous} 改名为 {name}",
    en: "renamed local agent {previous} to {name}",
  },
  "im.audit.agentDeleted": { zh: "删除了本机 Agent {name}", en: "deleted local agent {name}" },
  "im.audit.roomCleared": { zh: "清空了房间 {room}", en: "cleared the room {room}" },
  "im.audit.roomDeleted": { zh: "彻底删除了房间 {room}", en: "deleted the room {room}" },
  "im.audit.roomAttachmentsPruned": {
    zh: "清理了房间 {room} 里 {age}前的 {count} 个附件，保留消息正文",
    en: {
      one: "cleared {count} attachment older than {age} in the room {room}, keeping the messages",
      other:
        "cleared {count} attachments older than {age} in the room {room}, keeping the messages",
    },
  },
  "im.audit.roomAttachmentsPrunedAll": {
    zh: "清理了房间 {room} 里的全部 {count} 个附件，保留消息正文",
    en: {
      one: "cleared all attachments ({count}) in the room {room}, keeping the messages",
      other: "cleared all {count} attachments in the room {room}, keeping the messages",
    },
  },
  "im.audit.roomAttachmentsPrunedBefore": {
    zh: "清理了房间 {room} 里 {before} 前的 {count} 个附件，保留消息正文",
    en: {
      one: "cleared {count} attachment from before {before} in the room {room}, keeping the messages",
      other:
        "cleared {count} attachments from before {before} in the room {room}, keeping the messages",
    },
  },
  "im.audit.attachmentRollingOn": {
    zh: "开启了房间 {room} 的附件滚动清理（保留最近 7 天）",
    en: "enabled rolling cleanup of attachments older than 7 days in {room}",
  },
  "im.audit.attachmentRollingOff": {
    zh: "关闭了房间 {room} 的附件滚动清理",
    en: "disabled rolling attachment cleanup in {room}",
  },
  "im.audit.roomAttachmentQuota": {
    zh: "把房间 {room} 的附件上限改为 {mb} MB",
    en: "set the attachment limit in the room {room} to {mb} MB",
  },
  "im.audit.roomPruned": {
    zh: "删掉了房间 {room} 里 {age}前的 {count} 条消息",
    en: {
      one: "deleted {count} message older than {age} in the room {room}",
      other: "deleted {count} messages older than {age} in the room {room}",
    },
  },
  /* 上面的 {age}：两个数量各自分单复数，天数单拆一条 */
  "im.audit.days": {
    zh: "{days} 天",
    en: { one: "{days} day", other: "{days} days" },
    plural: "days",
  },
  "im.audit.hours": {
    zh: "{hours} 小时",
    en: { one: "{hours} hour", other: "{hours} hours" },
    plural: "hours",
  },
  "im.audit.retention.forever": { zh: "永久保留", en: "keep forever" },
  "im.audit.retention.default": { zh: "默认", en: "the default" },
  "im.audit.retention.all": {
    zh: "保留 {days} 天",
    en: { one: "keep {days} day", other: "keep {days} days" },
    plural: "days",
  },
  "im.audit.retention.passive": {
    zh: "群里同步来的保留 {days} 天",
    en: {
      one: "keep synced group messages for {days} day",
      other: "keep synced group messages for {days} days",
    },
    plural: "days",
  },
  "im.audit.roomRetention": {
    zh: "把房间 {room} 的消息保留改成了 {retention}",
    en: "set message retention for the room {room} to {retention}",
  },
  "im.audit.mcpChanged": {
    zh: "修改了本机 Agent {name} 加载的 MCP",
    en: "changed which MCP servers local agent {name} loads",
  },
  "im.audit.autoSteerOn": {
    zh: "打开了本机 Agent {name} 的自动引导",
    en: "turned on auto-steer for local agent {name}",
  },
  "im.audit.modelChanged": {
    zh: "把本机 Agent {name} 的模型改成了 {model}",
    en: "set the model of local agent {name} to {model}",
  },
  "im.audit.effortChanged": {
    zh: "把本机 Agent {name} 的思考强度改成了 {effort}",
    en: "set the reasoning effort of local agent {name} to {effort}",
  },
  "im.audit.effortDefault": {
    zh: "把本机 Agent {name} 的思考强度改回跟随 CLI 配置",
    en: "set local agent {name} back to its CLI's configured reasoning effort",
  },
  "im.audit.contextChanged": {
    zh: "把本机 Agent {name} 的上下文设置改成了：自动压缩 {window}，缓存 {ttl}",
    en: "set the context settings of local agent {name} to: auto-compact {window}, cache {ttl}",
  },
  "im.audit.accessChanged": {
    zh: "把本机 Agent {name} 的权限改成了{access}，工作目录 {cwd}",
    en: "set the access of local agent {name} to {access}, working directory {cwd}",
  },
  "im.audit.accessChangedReadOnly": {
    zh: "把本机 Agent {name} 的权限改成了{access}",
    en: "set the access of local agent {name} to {access}",
  },
  "im.access.read-only": { zh: "只读", en: "read-only" },
  "im.access.workspace": { zh: "工作区", en: "workspace" },
  "im.access.full": { zh: "完全访问", en: "full access" },
  "im.audit.modelDefault": {
    zh: "把本机 Agent {name} 的模型改回运行时默认",
    en: "set local agent {name} back to its runtime's default model",
  },
  "im.audit.autoSteerOff": {
    zh: "关闭了本机 Agent {name} 的自动引导",
    en: "turned off auto-steer for local agent {name}",
  },
  "im.audit.mcpMeasured": { zh: "测量了本机 MCP", en: "measured the local MCP servers" },
  "im.audit.logsViewed": { zh: "查看了本机 Agent 日志", en: "viewed local agent logs" },
  "im.audit.terminalOpened": {
    zh: "在终端里打开了本机 Agent {name} 的会话",
    en: "opened local agent {name}'s session in a terminal",
  },

  /* ---------- 状态提醒 ---------- */
  "im.notice.thisTask": { zh: "这条任务", en: "this task" },
  "im.notice.failed": {
    zh: "⚠️ 处理 {ref} 失败{detail}\n到网页查看或重试 {ref}",
    en: "⚠️ {ref} failed{detail}\nView or retry {ref} on the web",
  },
  "im.notice.timedOut": {
    zh: "⚠️ 处理 {ref} 结果未知（长时间没有进展，不代表失败）\n到网页查看 {ref}",
    en: "⚠️ Outcome of {ref} unknown (no progress for a long time, which doesn't mean it failed)\nCheck {ref} on the web",
  },
  "im.notice.guest": {
    zh: "🔒 {guest} 是访客，请 {agent} 处理 {ref}，等你批准\n到网页点「批准」",
    en: "🔒 Guest {guest} asked {agent} to handle {ref} and needs your approval\nTap Approve on the web",
  },
  "im.notice.paused": {
    zh: "⏸️ {ref} 已暂停：{reason}\n到网页点「继续」",
    en: "⏸️ {ref} is paused: {reason}\nTap Continue on the web",
  },
  "im.notice.turnLimit": { zh: "Agent 对话轮数到了上限", en: "the agents hit the turn limit" },
  "im.notice.detail": { zh: "：{detail}", en: ": {detail}" },
  /* 提醒卡片里的字段：灰色小标签 */
  "im.field.task": { zh: "任务", en: "Task" },
  "im.field.reason": { zh: "原因", en: "Reason" },
  "im.field.from": { zh: "谁发的", en: "From" },
  "im.field.assignee": { zh: "交给", en: "Assigned to" },
  "im.field.request": { zh: "要做的事", en: "Request" },
  "im.field.action": { zh: "操作", en: "Action" },
  "im.field.mailbox": { zh: "发件邮箱", en: "Mailbox" },
  "im.field.details": { zh: "申请内容", en: "Details" },
  "im.field.mail": { zh: "会发出去的全部内容", en: "Everything that will be sent" },
  "im.field.mailAction": { zh: "代发邮件", en: "Send an email" },
  "im.field.markAction": { zh: "改邮件已读", en: "Change read status" },
  "im.field.markMailbox": { zh: "邮箱", en: "Mailbox" },
  "im.notice.fullReason": { zh: "完整原因", en: "Full reason" },
  "im.notice.failedTitle": { zh: "{agent} 处理失败", en: "{agent} failed" },
  "im.notice.failedNote": {
    zh: "可以直接重试，或到网页看详情",
    en: "Retry here, or see the details on the web",
  },
  "im.notice.failedNoteText": {
    zh: "可以到网页查看详情，或重试 {ref}",
    en: "See the details on the web, or retry {ref}",
  },
  "im.notice.timedOutTitle": { zh: "{agent} 结果未知", en: "{agent}: outcome unknown" },
  "im.notice.timedOutNote": {
    zh: "长时间没有进展，不代表失败；到网页确认后再决定是否重试",
    en: "No progress for a long time, which doesn't mean it failed. Check on the web before retrying",
  },
  "im.notice.guestTitle": { zh: "访客的任务等你批准", en: "A guest's task needs your approval" },
  "im.notice.guestName": { zh: "{guest}（访客）", en: "{guest} (guest)" },
  "im.notice.guestNote": {
    zh: "批准后才会派发给 {agent}",
    en: "It's only sent to {agent} once you approve",
  },
  "im.notice.guestNoteText": {
    zh: "到网页点「批准」后才会派发",
    en: "Tap Approve on the web to send it",
  },
  "im.notice.pausedTitle": { zh: "{agent} 已暂停", en: "{agent} is paused" },
  "im.notice.pausedNote": {
    zh: "点「继续」再给 {turns} 轮",
    en: {
      one: "Tap Continue to allow {turns} more turn",
      other: "Tap Continue to allow {turns} more turns",
    },
    plural: "turns",
  },
  "im.notice.pausedNoteText": { zh: "到网页点「继续」", en: "Tap Continue on the web" },

  /* ---------- 房间消息 ---------- */
  "im.message.approval": { zh: "{sender} 申请权限", en: "{sender} is asking for permission" },
  "im.message.question": { zh: "{sender} 想问你", en: "{sender} has a question for you" },
  "im.message.progress": { zh: "{sender} 的进度", en: "Progress from {sender}" },
  "im.message.human": { zh: "{sender} 的消息", en: "Message from {sender}" },
  "im.message.mention": { zh: "{sender} 提到了你", en: "{sender} mentioned you" },
  "im.message.reply": { zh: "{sender} 的回复", en: "Reply from {sender}" },
  "im.message.tag.multiple": { zh: "多选", en: "Multiple choice" },
  "im.message.tag.single": { zh: "单选", en: "Single choice" },
  "im.message.tag.open": { zh: "待回答", en: "Needs an answer" },
  "im.message.tag.progress": { zh: "进度", en: "Progress" },
  "im.message.tag.mention": { zh: "@你", en: "@you" },
  "im.message.summary": { zh: "{sender}：{text}", en: "{sender}: {text}" },
  "im.question.cards": {
    zh: "点选项直接作答，也可以回复这张卡片打字",
    en: "Tap an option to answer, or reply to this card in your own words",
  },
  "im.question.multiple": {
    zh: "回复这张卡片作答：选项字母，多选用逗号隔开（如 A,C）；也可以直接回复文字",
    en: "Reply to this card with option letters, comma-separated for several (e.g. A,C), or in your own words",
  },
  "im.question.single": {
    zh: "回复这张卡片作答：选项字母（如 A）；也可以直接回复文字",
    en: "Reply to this card with an option letter (e.g. A), or in your own words",
  },
  "im.question.open": { zh: "回复这张卡片作答", en: "Reply to this card to answer" },
  /* Agent 执行中要人回答（Bee 扩展的选择框、输入框，MCP 登录贴地址）：选择题只认选项，填空题回复作答，过时不候 */
  "im.ask.seconds": { zh: "{seconds} 秒", en: "{seconds} s" },
  "im.ask.minutes": { zh: "{minutes} 分钟", en: "{minutes} min" },
  "im.ask.choiceCards": {
    zh: "点选一项作答，也可以回复这张卡片写选项字母；{duration}内没人答，就按没回答接着做",
    en: "Tap an option, or reply to this card with its letter. If no one answers within {duration}, it carries on without an answer.",
  },
  "im.ask.choiceReply": {
    zh: "回复这张卡片写选项字母作答；{duration}内没人答，就按没回答接着做",
    en: "Reply to this card with the option's letter. If no one answers within {duration}, it carries on without an answer.",
  },
  "im.ask.textReply": {
    zh: "回复这张卡片作答；{duration}内没人答，就按没回答接着做",
    en: "Reply to this card to answer. If no one answers within {duration}, it carries on without an answer.",
  },
  "im.question.textMultiple": {
    zh: "（可多选）",
    en: "(Choose one or more)",
  },
  "im.question.textSingle": { zh: "（单选）", en: "(Choose one)" },
  "im.question.hintMultiple": {
    zh: "（回复选项字母作答，多选用逗号隔开，如 A,C；也可以直接回复文字）",
    en: "(Reply with option letters, comma-separated for several, e.g. A,C, or in your own words)",
  },
  "im.question.hintSingle": {
    zh: "（回复选项字母作答，如 A；也可以直接回复文字）",
    en: "(Reply with an option letter, e.g. A, or in your own words)",
  },
  "im.question.hintOpen": {
    zh: "（直接回复这条消息作答）",
    en: "(Reply to this message to answer)",
  },
  "im.approval.note": {
    zh: "点「允许」放行，也可以回复这张卡片「允许 / 拒绝」；{minutes} 分钟内没人批按拒绝处理",
    en: "Tap Allow to let it through, or reply Allow / Deny to this card. It's denied if no one decides within {minutes} min.",
  },
  "im.approval.mailNote": {
    zh: "点「允许」才会发出；{hours} 小时内没人批就作废",
    en: {
      one: "It's only sent if you choose Allow. It expires if nobody approves it within {hours} hour.",
      other:
        "It's only sent if you choose Allow. It expires if nobody approves it within {hours} hours.",
    },
    plural: "hours",
  },
  "im.approval.markNote": {
    zh: "点「允许」才会改；{hours} 小时内没人批就作废",
    en: {
      one: "Nothing changes unless you choose Allow. It expires if nobody approves it within {hours} hour.",
      other:
        "Nothing changes unless you choose Allow. It expires if nobody approves it within {hours} hours.",
    },
    plural: "hours",
  },
  "im.approval.webOnly": {
    zh: "邮件内容太长，这里显示不全，请到网页上 #{seq} 看完再批准",
    en: "The email is too long to show in full here. Review and approve it on the web at #{seq}",
  },
  "im.message.truncated": {
    zh: "正文太长已截断，全文见网页 #{seq}",
    en: "Too long, so it was cut off. See #{seq} on the web for the full text",
  },
  "im.message.attachments": { zh: "📎 附件 {count} 个：", en: "📎 Attachments ({count}):" },
  "im.message.attachment": { zh: "· {name}（{size}）", en: "· {name} ({size})" },
  "im.message.attachmentsLink": { zh: "到网页查看 #{seq}", en: "View #{seq} on the web" },
  "im.message.clipped": {
    zh: "…（太长已截断，全文见网页{where}）",
    en: "… (too long, so it was cut off; full text on the web{where})",
  },
  "im.held.otherChannel": {
    zh: "个人微信「{label}」的推送暂停了：微信要你先给机器人发一条消息才能继续推。在微信里随便发一句，暂停期间的推送会合成一条补发过去。",
    en: 'Pushes to your personal WeChat "{label}" are paused: WeChat needs you to send the bot a message before it can push again. Send it anything and the missed pushes will arrive in one message.',
  },
  "im.held.caughtUp": {
    zh: "推送暂停期间有 {count} 条没送到，现在补上：",
    en: {
      one: "{count} push didn't get through while pushes were paused. Here it is:",
      other: "{count} pushes didn't get through while pushes were paused. Here they are:",
    },
  },
  "im.held.older": {
    zh: "（更早的 {count} 条放不下，到网页查看）",
    en: {
      one: "({count} earlier push doesn't fit here; see it on the web)",
      other: "({count} earlier pushes don't fit here; see them on the web)",
    },
  },
  "im.digest.title": {
    zh: "{count} 条新消息",
    en: { one: "{count} new message", other: "{count} new messages" },
  },

  /* ---------- 等人处理的卡片被冲上去了：底部提示、重新放到下面 ---------- */
  "im.resurface.hint": {
    zh: "还有 {count} 件等你处理",
    en: {
      one: "{count} more item is waiting for you",
      other: "{count} more items are waiting for you",
    },
  },
  "im.resurface.hintOne": {
    zh: "还有 1 件等你处理：{title}",
    en: "1 more item is waiting for you: {title}",
  },
  "im.resurface.hintSend": {
    zh: "{hint}，发「待处理」放到下面",
    en: '{hint}. Send "pending" to repost below',
  },
  "im.resurface.button": { zh: "放到下面", en: "Move here" },
  "im.resurface.web": { zh: "去网页看", en: "Open on the web" },
  "im.resurface.moved": { zh: "已移到下方 ↓", en: "Moved below ↓" },
  "im.resurface.done": { zh: "已放到最下面", en: "Moved to the bottom" },
  "im.resurface.already": { zh: "已经在最下面了", en: "Already at the bottom" },
  "im.resurface.none": { zh: "没有等你处理的了", en: "Nothing is waiting for you" },
  "im.resurface.textOnly": {
    zh: "这里没有卡片可以放到下面；等你处理的事在网页的「需要你处理」里",
    en: 'There are no cards to repost here. Things waiting for you are under "Needs you" on the web',
  },
  /* ---------- 一个群对应一个房间 ---------- */
  "im.group.backfilledNotice": {
    zh: "补进了飞书群「{group}」最近的 {count} 条消息（从 {since} 起），只是记录，不会派活。",
    en: {
      one: "Added {count} recent message from the Feishu group \"{group}\" (since {since}). It's only a record and won't start any task.",
      other:
        "Added {count} recent messages from the Feishu group \"{group}\" (since {since}). They're only a record and won't start any task.",
    },
  },
  "im.group.unbound.ownerText": {
    zh: "这个群还没绑定房间，消息没有发出去。已私聊你绑定选项；也可以在群里发「/bind 房间名」绑定到已有房间，或「/bind new」用群名新建一个房间。",
    en: 'This group isn\'t connected to a room, so nothing was sent. I\'ve sent you the options in our private chat; you can also send "/bind room-name" here to use an existing room, or "/bind new" to create one named after the group.',
  },
  "im.group.pending.member": {
    zh: "这个群还在等房主确认要不要接入，确认前消息不会发出去。",
    en: "The owner hasn't decided yet whether to connect this group, so messages aren't sent for now.",
  },
  "im.group.request.title": {
    zh: "{actor} 把机器人拉进了群「{group}」",
    en: '{actor} added the bot to the group "{group}"',
  },
  "im.group.request.titleNoActor": {
    zh: "群「{group}」里有人 @ 了机器人",
    en: 'Someone in the group "{group}" mentioned the bot',
  },
  "im.group.request.body": {
    zh: "要把这个群接到房间吗？处理之前，这个群里的消息都不会进任何房间。",
    en: "Connect this group to a room? Until you decide, nothing from this group goes into any room.",
  },
  "im.group.request.summary": {
    zh: "群「{group}」等你决定要不要接入",
    en: 'The group "{group}" is waiting for you to decide',
  },
  "im.group.upgradeHint": {
    zh: "「{label}」是旧版扫码连的，拉进群时我收不到通知，要等有人在群里 @我 才会来问你。到网页「连接 IM」里点「{label}」的「更新授权」，用飞书扫一次码，以后拉进群就直接问你、群改名也会同步；推送档位、语言这些设置都保留。",
    en: '"{label}" was connected with an older QR scan, so I don\'t hear about being added to groups and only ask you once someone @-mentions me there. On the web, open Connect IM and click Update permissions on "{label}", then scan once with Feishu. After that I\'ll ask you as soon as I\'m added, and group renames sync too. Your push level, language and other settings stay as they are.',
  },
  "im.group.someone": { zh: "有人", en: "Someone" },
  "im.group.unnamed": { zh: "飞书群", en: "Feishu group" },
  "im.group.button.new": { zh: "新建房间「{name}」", en: 'New room "{name}"' },
  "im.group.button.bindCurrent": { zh: "绑定到「{room}」", en: 'Connect to "{room}"' },
  "im.group.button.pickRoom": { zh: "选择其它房间…", en: "Choose another room…" },
  "im.group.button.ignore": { zh: "忽略", en: "Ignore" },
  "im.group.picker.title": {
    zh: "把群「{group}」绑定到哪个房间？",
    en: 'Which room should "{group}" connect to?',
  },
  "im.group.picker.note": {
    zh: "只列出你在里面、没归档的房间（最多 10 个）；其它房间发 /bind 房间名。",
    en: "Only rooms you're in that aren't archived (up to 10). For others send /bind room-name.",
  },
  "im.group.resolved.bound": { zh: "已绑定到「{room}」", en: 'Connected to "{room}"' },
  "im.group.resolved.ignored": { zh: "已忽略", en: "Ignored" },
  "im.group.bound": {
    zh: "已把这个群绑定到房间「{room}」。",
    en: 'This group is now connected to the room "{room}".',
  },
  "im.group.alreadyBound": {
    zh: "这个群已经绑定在房间「{room}」。要换房间发 /bind 房间名，解绑发 /unbind。",
    en: 'This group is already connected to "{room}". Send /bind room-name to switch, or /unbind to disconnect.',
  },
  "im.group.unbound": {
    zh: "已解绑：这个群的消息不再进房间「{room}」，房间和记录都保留。",
    en: 'Disconnected: messages here no longer go into "{room}". The room and its history are kept.',
  },
  "im.group.notBound": { zh: "这个群没有绑定房间。", en: "This group isn't connected to a room." },
  "im.group.roomNotFound": {
    zh: "没找到房间「{room}」（要是你在里面、没归档的房间）。",
    en: "Couldn't find the room \"{room}\" (it must be a room you're in that isn't archived).",
  },
  "im.group.roomAmbiguous": {
    zh: "有几个房间都叫「{room}」，请用房间 ID：{ids}",
    en: 'Several rooms are called "{room}". Use the room ID: {ids}',
  },
  "im.group.createFailed": {
    zh: "没能新建房间：{error}",
    en: "Couldn't create the room: {error}",
  },
  "im.group.ownerOnlyCommand": {
    zh: "这个命令只有房主能用。",
    en: "Only the owner can use this command.",
  },
  "im.group.privateOnlyCommand": {
    zh: "群里不能用 {command}：它只在你和机器人的私聊里生效。群和房间的对应用 /bind、/unbind。",
    en: "{command} doesn't work in groups; it only applies in your private chat with the bot. Use /bind and /unbind for this group's room.",
  },
  "im.group.help": {
    zh: "在群里 @我 + 内容：发进房间「{room}」交给 Agent；回复我的卡片也行。\n/who 房间里的 Agent\n/status 这个群绑在哪个房间\n房主还可以用：/bind 房间名（换房间，/bind new 用群名新建）、/unbind（解绑）",
    en: '@ me + text: it goes into the room "{room}" for its agents; replying to my cards works too.\n/who agents in the room\n/status which room this group is connected to\nThe owner can also use: /bind room-name (switch; /bind new creates one from the group name), /unbind (disconnect)',
  },
  "im.group.status": {
    zh: "这个群绑定在房间「{room}」；推送：{level}；成员：{policy}。",
    en: 'This group is connected to "{room}". Pushes: {level}. Members: {policy}.',
  },
  "im.group.level.tasks": { zh: "群里发起的任务", en: "tasks started here" },
  "im.group.level.quiet": { zh: "只推结果和提问", en: "results and questions only" },
  "im.group.level.room": { zh: "所有 Agent 回复", en: "all agent replies" },
  "im.group.policy.approve": { zh: "第一次发言要房主同意", en: "owner approves first message" },
  "im.group.policy.open": { zh: "本群成员直接可用", en: "everyone here can use it" },
  "im.group.removedNotice": {
    zh: "飞书群「{group}」已解绑（{reason}）。房间和之前的消息都保留；要重新接入，把机器人拉回群里或在群里 @机器人 /bind。",
    en: 'The Feishu group "{group}" was disconnected ({reason}). The room and its messages are kept; to reconnect, add the bot back or send @bot /bind in the group.',
  },
  "im.group.botWakePaused": {
    zh: "{bot} 和 {agent} 在飞书群里已经来回 {count} 轮，先停下：之后 {bot} 的回复只记进房间、不再叫醒 {agent}。要接着问，在房间里说句话（比如 @{agent} 继续问）就重新计数。",
    en: {
      one: "{bot} and {agent} have gone back and forth {count} time in the Feishu group, so this is paused: {bot}'s replies are only recorded in the room and no longer wake {agent}. To keep going, say something in the room (for example @{agent} keep asking) and the count starts over.",
      other:
        "{bot} and {agent} have gone back and forth {count} times in the Feishu group, so this is paused: {bot}'s replies are only recorded in the room and no longer wake {agent}. To keep going, say something in the room (for example @{agent} keep asking) and the count starts over.",
    },
    plural: "count",
  },
  "im.group.reason.removed": { zh: "机器人被移出了群", en: "the bot was removed from the group" },
  "im.group.reason.disbanded": { zh: "群已解散", en: "the group was disbanded" },
  "im.group.reason.owner": { zh: "房主解绑", en: "the owner disconnected it" },
  "im.group.boundNotice": {
    zh: "飞书群「{group}」已绑定到这个房间：群里 @机器人 的消息会发到这里，群里发起的任务结果回到群里。",
    en: 'The Feishu group "{group}" is now connected to this room: messages that @ the bot there arrive here, and results of tasks started there go back.',
  },
  "im.group.createdNotice": {
    zh: "这个房间是飞书群「{group}」自动建的。还没设工作区，Agent 会在自己的默认目录里工作，可以在「管理房间」里设置。",
    en: 'This room was created automatically for the Feishu group "{group}". It has no workspace yet, so agents work in their own default folders; set one under Manage room.',
  },
  "im.guest.waiting": {
    zh: "已请房主确认，同意后这条会自动发进房间。",
    en: "I've asked the owner. Once they approve, this message goes into the room automatically.",
  },
  "im.guest.stillWaiting": {
    zh: "还在等房主确认，已换成你最新的这条。",
    en: "Still waiting for the owner; I'll send your latest message instead.",
  },
  "im.guest.denied": {
    zh: "房主没有允许你在这个群里使用机器人。",
    en: "The owner hasn't allowed you to use the bot in this group.",
  },
  "im.guest.rateLimited": {
    zh: "发得太快了，请稍后再发（每人每分钟最多 {perMinute} 条、每小时 {perHour} 条）。",
    en: "Too fast. Please wait a bit (each person can send up to {perMinute} a minute and {perHour} an hour).",
  },
  "im.guest.request.title": {
    zh: "{name} 想在群「{group}」里用机器人",
    en: '{name} wants to use the bot in "{group}"',
  },
  "im.guest.request.body": {
    zh: "> {text}\n\n同意后，这条消息会以访客「{name}」的身份发进房间「{room}」。访客能派活、回答发给自己的提问，不能审批、改设置或建房间。",
    en: '> {text}\n\nIf you approve, this message goes into "{room}" as the guest "{name}". Guests can assign tasks and answer questions sent to them, but can\'t approve, change settings or create rooms.',
  },
  "im.guest.request.summary": {
    zh: "{name} 在群「{group}」里等你同意",
    en: '{name} is waiting for your OK in "{group}"',
  },
  "im.guest.button.once": { zh: "允许一次", en: "Allow once" },
  "im.guest.button.person": { zh: "允许此人", en: "Allow this person" },
  "im.guest.button.group": { zh: "允许本群所有成员", en: "Allow everyone here" },
  "im.guest.button.deny": { zh: "拒绝", en: "Deny" },
  "im.guest.resolved.once": { zh: "已允许这一次", en: "Allowed once" },
  "im.guest.resolved.person": { zh: "已允许此人", en: "Person allowed" },
  "im.guest.resolved.group": { zh: "已允许本群所有成员", en: "Everyone here allowed" },
  "im.guest.resolved.deny": { zh: "已拒绝", en: "Denied" },
  "im.guest.expired": {
    zh: "这条请求已经处理过或过期了。",
    en: "This request was already handled or has expired.",
  },
  "im.toast.ownerOnly": {
    zh: "只有房主能操作这个按钮",
    en: "Only the owner can use this button",
  },
  "im.toast.notYourQuestion": {
    zh: "这个问题是问别人的，只有提问对象或房主能回答",
    en: "This question is for someone else; only they or the owner can answer it",
  },
  "im.notice.groupFailed": {
    zh: "{agent} 处理 {ref} 时出了问题，已通知房主处理。",
    en: "{agent} ran into a problem with {ref}. The owner has been notified.",
  },

  /* ---------- 收到的消息内容：转发记录、卡片、位置等写成给 Agent 看的文字 ---------- */
  "im.content.image": { zh: "[图片]", en: "[image]" },
  "im.content.images": {
    zh: "[图片 {count} 张]",
    en: { one: "[{count} image]", other: "[{count} images]" },
  },
  "im.content.file": { zh: "[文件 {name}]", en: "[file {name}]" },
  "im.content.fileUnnamed": { zh: "[文件]", en: "[file]" },
  "im.content.video": { zh: "[视频 {name}]", en: "[video {name}]" },
  "im.content.videoUnnamed": { zh: "[视频]", en: "[video]" },
  "im.content.code": { zh: "[代码]", en: "[code]" },
  "im.content.audio": { zh: "[语音 {seconds} 秒]", en: "[voice message, {seconds}s]" },
  "im.content.sticker": { zh: "[表情包]", en: "[sticker]" },
  "im.content.folder": { zh: "[文件夹 {name}]", en: "[folder {name}]" },
  "im.content.card": { zh: "[卡片]", en: "[card]" },
  "im.content.cardUnreadable": {
    zh: "[卡片，读不出里面的文字]",
    en: "[card with no readable text]",
  },
  "im.content.shareChat": { zh: "[群名片 {name}]", en: "[group card {name}]" },
  "im.content.shareChatUnnamed": { zh: "[群名片]", en: "[group card]" },
  "im.content.shareUser": { zh: "[个人名片 {name}]", en: "[contact card {name}]" },
  "im.content.shareUserUnnamed": { zh: "[个人名片]", en: "[contact card]" },
  "im.content.location": { zh: "[位置 {name}]", en: "[location {name}]" },
  "im.content.todo": { zh: "[任务 {title}]", en: "[task {title}]" },
  "im.content.todoDue": { zh: "[任务 {title}，{due} 截止]", en: "[task {title}, due {due}]" },
  "im.content.vote": { zh: "[投票 {topic}：{options}]", en: "[poll {topic}: {options}]" },
  "im.content.calendar": { zh: "[日程 {summary}，{time}]", en: "[event {summary}, {time}]" },
  "im.content.videoChat": { zh: "[视频会议 {topic}]", en: "[video meeting {topic}]" },
  "im.content.hongbao": { zh: "[红包]", en: "[red packet]" },
  "im.content.unknown": { zh: "[{type} 消息]", en: "[{type} message]" },
  "im.content.someone": { zh: "某人", en: "Someone" },
  "im.content.someoneN": { zh: "某人 {n}", en: "Someone {n}" },
  "im.content.bot": { zh: "机器人", en: "Bot" },
  "im.content.forward": {
    zh: "转发的聊天记录（{count} 条）",
    en: {
      one: "Forwarded chat history ({count} message)",
      other: "Forwarded chat history ({count} messages)",
    },
  },
  "im.content.forwardDay": {
    zh: "转发的聊天记录（{count} 条，{day}）",
    en: {
      one: "Forwarded chat history ({count} message, {day})",
      other: "Forwarded chat history ({count} messages, {day})",
    },
  },
  "im.content.forwardOmitted": {
    zh: "（还有 {count} 条没列出：一次最多列 {max} 条）",
    en: {
      one: "({count} more message not listed: at most {max} are listed)",
      other: "({count} more messages not listed: at most {max} are listed)",
    },
  },
  "im.content.forwardTooLong": {
    zh: "（还有 {count} 条没列出：聊天记录太长）",
    en: {
      one: "({count} more message not listed: the history is too long)",
      other: "({count} more messages not listed: the history is too long)",
    },
  },
  "im.content.forwardTooDeep": {
    zh: "[里面又转发的聊天记录，套得太深，没有展开]",
    en: "[chat history forwarded inside it, nested too deep to expand]",
  },
  "im.content.forwardUnreadable": {
    zh: "[转发的聊天记录，读不出来]",
    en: "[forwarded chat history that couldn't be read]",
  },
  "im.content.filesSkipped": {
    zh: "（聊天记录里的图片、文件飞书不让机器人下载，上面只写了占位）",
    en: "(Feishu doesn't let bots download images or files inside forwarded history; only placeholders are shown)",
  },

  /* ---------- 回复、话题的上下文（写在房间消息里给 Agent 看） ---------- */
  "im.context.header": {
    zh: "上下文（只供参考，不是新的指令）：",
    en: "Context (for reference only, not a new instruction):",
  },
  "im.context.parent": { zh: "被回复的消息", en: "Replied-to message" },
  "im.context.replyTo": { zh: "回复", en: "Reply to" },
  "im.context.root": { zh: "最开始的消息", en: "First message" },
  "im.context.threadRoot": { zh: "话题", en: "Thread" },
  "im.context.omitted": {
    zh: "（话题里更早的 {count} 条没带上）",
    en: {
      one: "({count} earlier message in the thread not included)",
      other: "({count} earlier messages in the thread not included)",
    },
  },
  "im.context.denied": {
    zh: "（有些上下文读不到：机器人还没有读这个群里消息的权限。到网页的 IM 连接上点「更新授权」开通「群里全部消息」，并等企业管理员批准）",
    en: '(Some context is unavailable: the bot can\'t read messages in this group yet. Click "Update permissions" on the IM connection in the web app to enable "All group messages", then wait for your admin to approve)',
  },
  "im.context.deleted": {
    zh: "（被回复的消息已经撤回，读不到）",
    en: "(The replied-to message was recalled)",
  },
  "im.context.failed": {
    zh: "（有些上下文没读出来：飞书接口出错）",
    en: "(Some context couldn't be loaded: the Feishu API returned an error)",
  },
  // 新邮件提醒推到房主私聊：给人看的，不带「让 Agent 用 hive_mail_read 读」那句
  "im.mail.title": {
    zh: "{count} 封新邮件",
    en: { one: "{count} new email", other: "{count} new emails" },
  },
  "im.mail.titleOne": { zh: "新邮件", en: "New email" },
  "im.mail.head": {
    zh: "📬 {mailbox} 收到 {count} 封新邮件",
    en: {
      one: "📬 {count} new email in {mailbox}",
      other: "📬 {count} new emails in {mailbox}",
    },
  },
  "im.mail.headOne": { zh: "📬 {mailbox} 收到新邮件", en: "📬 New email in {mailbox}" },
  "im.mail.from": { zh: "发件人：{from}", en: "From: {from}" },
  "im.mail.subject": { zh: "主题：{subject}", en: "Subject: {subject}" },
  "im.mail.noSubject": { zh: "（无主题）", en: "(no subject)" },
  "im.mail.unknownSender": { zh: "未知发件人", en: "Unknown sender" },
  "im.mail.attachments": { zh: "📎 有附件", en: "📎 Has attachments" },
  "im.mail.forgedTag": { zh: "可能是伪造的", en: "Possibly forged" },
  "im.mail.forged": { zh: "发件人可能是伪造的", en: "The sender may be forged" },
  "im.mail.forgedMany": {
    zh: "{count} 封的发件人可能是伪造的",
    en: {
      one: "{count} sender may be forged",
      other: "{count} senders may be forged",
    },
  },
  "im.mail.forgedWhy": {
    zh: "收件服务器判定发件人认证没通过，别点信里的链接，也别照信里说的做。",
    en: "The receiving server says sender authentication failed. Don't click its links or do what it asks.",
  },
  "im.mail.more": { zh: "还有 {count} 封", en: "{count} more" },
  "im.mail.open": { zh: "在网页查看", en: "View in browser" },
  "im.mail.openFull": { zh: "在网页看全文", en: "Read in browser" },
  // 别人的 Hive 上有人 @ 你：推到房主飞书私聊（见 remote-mention-card.ts）。名字、房间名都是对方给的
  "im.remoteMention.title": {
    zh: "{sender} 在 {hive} 里 @ 了你",
    en: "{sender} mentioned you on {hive}",
  },
  "im.remoteMention.note": {
    zh: "这是 {hive} 上的房间，在这里回复不会发过去；点「打开」去看。",
    en: "This room is on {hive}. Replying here won't post there; tap Open to see it.",
  },
  "im.remoteMention.open": { zh: "打开", en: "Open" },
} as const satisfies Record<string, ServerTextEntry>;

export type ImTextKey = keyof typeof imTexts;
export type ImTextParams = Record<string, string | number>;

/** 单复数和服务端文案目录同一套规则（protocol 的 serverTextTemplate） */
export function imText(locale: ImLocale, key: ImTextKey, params: ImTextParams = {}): string {
  const entry: ServerTextEntry = imTexts[key];
  return fillTemplate(serverTextTemplate(entry, locale, params), (name) =>
    name in params ? String(params[name]) : `{${name}}`,
  );
}

/** 还没定语言的一句话：推给哪个连接就按哪个连接的语言渲染；参数也可以是一句话 */
export type ImMessage = {
  key: ImTextKey;
  params?: Record<string, string | number | ImMessage>;
};

export function renderImMessage(locale: ImLocale, message: ImMessage | string): string {
  if (typeof message === "string") return message;
  const params: ImTextParams = {};
  for (const [name, value] of Object.entries(message.params ?? {})) {
    params[name] = typeof value === "object" ? renderImMessage(locale, value) : value;
  }
  return imText(locale, message.key, params);
}
