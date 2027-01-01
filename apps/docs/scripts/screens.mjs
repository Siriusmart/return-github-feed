#!/usr/bin/env node
// 重截文档里的界面配图（public/media/screens/*.{light,dark}.png）：一条命令起演示 Server、截图、压缩。
//
//   pnpm --filter @superhive/docs screens                    # 全部重截
//   pnpm --filter @superhive/docs screens --only overview,progress
//   pnpm --filter @superhive/docs screens --locale en        # 英文界面，存成 *.en.{light,dark}.png
//
// 演示 Server（screens/demo-server.mjs）在临时目录里起：独立 HOME、独立数据库、演示仓库，只监听 127.0.0.1，
// 不连 IM、不拉起真实 Agent、不联网；截完关掉并删除临时目录。截图用独立的无头 Chrome（仓库根
// scripts/screenshot.mjs 的同一套），按 2 倍像素截，再转成 8 位调色板 PNG。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { HELPERS, findChrome, initialStorage, launchChrome } from "../../../scripts/screenshot.mjs";
import { hasPlaywrightFirefox, launchFirefox } from "./screens/firefox-driver.mjs";
import { ASSET_SIZE, checkoutHtml, orderHtml } from "./screens/demo-assets.mjs";
import { EXACT, TEXT } from "./screens/demo-text.en.mjs";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const OUT_DIR = path.resolve(import.meta.dirname, "../public/media/screens");
export const SCALE = 2;
/** 演示 Server 和截图用的 Chrome 用同一个时区：演示数据里「昨天 16:20」这类按天定的时间两边对得上 */
export const TIME_ZONE = process.env.TZ || "Asia/Shanghai";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 两张接入图共用同一视口和新建示例，等到演示网关就绪再选择模型。
const launchFrame = { room: "web", width: 1280, height: 955 };
const claudeLaunch = [
  `__shot.click(".sidebar-agent-entry")`,
  `__shot.click("[role=dialog] [role=radio]", (el) => /Claude Code/.test(el.textContent))`,
  `__shot.click("[role=dialog] button", (el) => /^(下一步|Next)/.test(el.textContent.trim()))`,
  `__shot.find(".launch-fields .agent-settings-field [role=combobox]:enabled", (el) => /公司网关|Company gateway/.test(el.textContent))`,
  `__shot.setInput(".launch-fields input", "Alex-claude")`,
  // 文件夹卡片里的路径不经过 tildeHome，改用显示用的 ~ 写法。
  `__shot.click(".folder-field-type")`,
  `__shot.setInput(".folder-field input", "~/work/web")`,
  `__shot.click(".folder-field-type")`,
];

/**
 * 每张图：打开哪个房间、视口多大、先做什么、截哪一块。
 * prepare / clip 是在页面里执行的脚本；clip 返回 CSS 像素的矩形，pad 往外留白。
 * 消息在 .message-list 的 shadow DOM 里，用 __shot.deep 找。
 */
export const SHOTS = [
  {
    name: "overview",
    room: "web",
    // 合入可清理的提示条要等任务目录状态算完
    prepare: [`__shot.find(".worktree-batch")`],
  },
  {
    // 首页首屏的大图：和 overview 同一个房间，但按桌面端打开，底部开着终端面板。
    // 首页在大屏上会换成可以点的演示（home/hero-demo.ts），这张图是首屏先显示的画面、手机上的展示和搜索引擎看到的图
    name: "studio",
    room: "web",
    desktop: true,
    terminal: { height: 196 },
    prepare: [
      `__shot.find(".worktree-batch")`,
      `__shot.find(".session-branch")`,
      `__shot.click(".terminal-toggle")`,
      `__shot.find(".xterm-rows")`,
      // 以问题开头对齐，英文选项换行时也能看到整张待答卡片；终端留足两行测试输出。
      `__shot.scrollTo((el) => el.matches(".awaiting"), 6)`,
    ],
  },
  {
    // 客户端顶栏「终端」：在房间工作区目录打开一个 shell，默认在对话下方。只截对话这一栏，看得清标签和输出
    name: "terminal",
    room: "web",
    desktop: true,
    height: 1072,
    terminal: { height: 250 },
    prepare: [
      `__shot.find(".worktree-batch")`,
      `__shot.click(".terminal-toggle")`,
      `__shot.find(".xterm-rows")`,
      `__shot.scrollTo((el) => el.matches(".awaiting"), 16)`,
    ],
    clip: `__shot.union([".chat-header", ".terminal-panel"])`,
  },
  {
    name: "sidebar",
    room: "web",
    height: 974,
    clip: `__shot.rect(".rooms-panel")`,
  },
  {
    // 绑了飞书群的房间：侧栏「飞书」组里的房间，群里的闲聊折成一行，群里别的机器人标「机器人」，
    // 群里 @claude 问的那句派了活、回复推回群里；消息跨前天、昨天、今天
    name: "im-group",
    room: "checkout-group",
  },
  {
    name: "mention",
    // 没有聊天记录的房间：弹窗背后是空白，不压在消息上
    room: "api",
    // 视口高一些：空房间居中的「开始第一条消息」离输入框远，不进截图
    height: 1400,
    prepare: [
      `__shot.focus(".rich-composer-content")`,
      { type: "@" },
      `__shot.find(".mention-menu, [role=listbox]")`,
    ],
    clip: `__shot.union([".composer", ".mention-menu, [role=listbox]"], { x: 12, y: 12 })`,
  },
  {
    // 执行中的卡片和输入框正上方的小胶囊：消息流在最底下，卡片就挨着胶囊
    name: "running",
    room: "web",
    // 从 codex 那条的状态条截到胶囊下沿。留白收窄：状态条上面 8px 是触发消息的气泡，胶囊下面 8px 是输入框，
    // 左边 10px 是侧栏的分隔线，都不带进来
    clip: `__shot.union([".invocation-chip.running", "article.thinking-card", ".composer .typing"], { x: 8, y: 6 })`,
  },
  {
    name: "ask",
    room: "web",
    // 和 running 对齐，左右各留 8px，避免带进侧栏的边。
    clip: `__shot.rect("article.message.question", { x: 8, y: 12 }, true)`,
  },
  {
    name: "decide",
    room: "infra",
    // 左右留 10px：再宽就带进侧栏的边
    clip: `__shot.rect("article.message:has(.invocation-chip.failed)", { x: 10, y: 12 }, true)`,
  },
  {
    name: "progress",
    room: "web",
    // 摘要页底部固定了待办和白板入口，留足高度显示「最新结果」。
    height: 1120,
    prepare: [`__shot.click("#side-tab-whiteboard")`],
    clip: `__shot.until(".members-panel", ".progress-footer")`,
  },
  {
    name: "worktrees",
    room: "web",
    // 顶栏「⎇ 分支」下拉底部「管理任务目录」打开的大面板，默认是右侧抽屉
    prepare: [
      `__shot.click(".worktree-switcher-toggle")`,
      `__shot.click(".worktree-switcher-manage")`,
      `__shot.find(".worktree-sheet .worktree-entry")`,
    ],
    clip: `__shot.until(".worktree-sheet", ".worktree-panel > .worktree-toolbar", 24)`,
  },
  {
    name: "incidents",
    room: "web",
    // 左侧「故障」入口打开的弹出面板：升级给人的排在最前（入口在最后一行最左边，图标是警示三角，
    // data-entry 是脚本和测试找它用的：有待处理时按钮里还带着角标数字，不能按文字找）
    prepare: [
      `__shot.click('[data-entry="incidents"]')`,
      `__shot.find(".incidents-dialog li.incident")`,
      // 弹窗圆角外露出的是遮罩底色，不是背后成员栏里的半个数字
      `__shot.isolate(".app-dialog-layer:has(.incidents-dialog)")`,
    ],
    // 面板比内容高：截到最后一个折叠分组下面
    clip: `__shot.until(".incidents-dialog", ".incidents-dialog-body > :last-child", 20)`,
  },
  {
    name: "preview-dock",
    room: "design",
    // 点开 claude 交付的 Markdown，再点「在右侧栏打开」：预览停在对话旁边，输入框照常能用
    prepare: [
      `__shot.click(".message-file")`,
      `__shot.click('.file-preview-size:is([aria-label="在右侧栏打开"], [aria-label="Open in side panel"])')`,
      `__shot.find(".file-preview .doc-markdown h1")`,
    ],
  },
  {
    name: "onboard",
    room: "web",
    // 弹窗最高 880px，放不下四组：截图时视口加高、弹窗放开到视口高，一屏看到内置、第三方 CLI（含跑不起来的）、
    // 版本太旧、未安装四组
    height: 1500,
    prepare: [
      `__shot.click(".sidebar-agent-entry")`,
      `__shot.find(".agent-dialog-layer [role=dialog]").then((el) => { el.style.maxHeight = "calc(100dvh - 48px)"; })`,
      `__shot.isolate(".agent-dialog-layer")`,
    ],
    clip: `__shot.rect("[role=dialog]")`,
  },
  {
    // 接入第 2 步，展开当前成员的权限菜单。
    name: "agent-access",
    ...launchFrame,
    prepare: [
      ...claudeLaunch,
      `__shot.isolate(".agent-dialog-layer")`,
      `__shot.click(".launch-access [role=combobox]")`,
      `__shot.find(".select-panel [role=option]")`,
    ],
    clip: `__shot.launchDialog(["[role=dialog]", ".select-panel"])`,
  },
  {
    // 第一位使用工作区和 Sonnet，第二位改用官方订阅后模型自动恢复为默认。
    name: "agent-launch",
    ...launchFrame,
    prepare: [
      ...claudeLaunch,
      `__shot.click(".launch-access [role=combobox]")`,
      `__shot.click(".select-panel [role=option]", (el) => /^(工作区|Workspace)/.test(el.textContent.trim()))`,
      `__shot.click(".launch-fields .launch-field [role=combobox]:enabled", (el) => /^(模型|Model)$/.test(el.closest(".launch-field")?.querySelector("span")?.textContent?.trim() ?? ""))`,
      `__shot.click(".select-panel [role=option]", (el) => /^Sonnet/.test(el.textContent.trim()))`,
      `__shot.click(".launch-add")`,
      `__shot.click(".launch-row:not([hidden]) .agent-settings-field [role=combobox]:enabled")`,
      `__shot.click(".select-panel [role=option]:not([aria-disabled=true])", (el) => /^(官方订阅|Official subscription)/.test(el.textContent.trim()))`,
      `__shot.click(".launch-row:not([hidden]) .launch-access [role=combobox]:enabled")`,
      `__shot.click(".select-panel [role=option]", (el) => /^(只读|Read-only)/.test(el.textContent.trim()))`,
      `__shot.click(".launch-compare")`,
      `__shot.find(".launch-overview")`,
      `__shot.isolate(".agent-dialog-layer")`,
    ],
    clip: `__shot.launchDialog(["[role=dialog]"])`,
  },
  {
    // 邀请成员面板：最上面「对方进来后可以」的四个开关（直接干活、执行过程、看工作区文件、再邀请别人）和有效期，
    // 下面「邀请链接」一行，还没生成链接（演示 Server 不开附近的人，没有「邀请附近的人」那块）
    name: "invite",
    room: "api",
    prepare: [
      `__shot.click(".member-invite-action", (el) => /邀请成员|Invite members/.test(el.textContent))`,
      `__shot.find(".invite-members-dialog")`,
      `__shot.find(".invite-members-dialog .invite-perm-switch")`,
      `__shot.isolate(".room-dialog-layer:has(.invite-members-dialog)")`,
    ],
    clip: `__shot.until(".invite-members-dialog", ".invite-link", 20)`,
  },
  {
    name: "clis",
    room: "web",
    // 设置弹窗最高 720px，放不下十几个 CLI：截图时视口加高、弹窗放开到视口高，一屏看到全部（含版本太旧、没装的）
    height: 2050,
    prepare: [
      `__shot.click(".sidebar-settings")`,
      `__shot.click('[aria-controls="settings-panel-runtimes"]')`,
      `document.querySelector(".settings-dialog").style.height = "calc(100dvh - 48px)"`,
      `__shot.find("#settings-panel-runtimes .agent-cli-path")`,
      // 背后的页面藏起来：弹窗圆角外不露出成员栏的数字
      `__shot.isolate(".settings-dialog-layer")`,
    ],
    // 截到最后一个 CLI 下面，去掉弹窗底部的空白
    clip: `__shot.until("[role=dialog]", "#settings-panel-runtimes .settings-group:has(.agent-cli)", 24)`,
  },
  {
    // 主 Agent 用 hive_invoke 把回归测试派给 claude-3：派活卡片、claude-3 交回、回执、claude 汇总交付
    name: "delegation",
    room: "web",
    // 英文比中文长，一屏要放下从需求到交付的六条消息
    height: 1500,
    prepare: [`__shot.scrollTo((el) => el === __shot.articles()[0], 110)`],
    clip: `__shot.between(
      (el) => el === __shot.articles()[0],
      (el) => el.textContent.includes("feat/claude-login-rate-limit"),
      { x: 0, y: 12 },
    )`,
  },
  {
    // 顶栏「代码」：codex 任务线相对 main 的改动，打开 price.ts 的 diff
    name: "code",
    room: "web",
    // 面板默认铺满窗口：视口矮一些，图里不留大片空白
    height: 620,
    prepare: [
      `__shot.click(".workspace-toggle")`,
      `__shot.click(".workspace-panel [role=row], .workspace-panel li, .workspace-panel button", (el) => /price\\.ts/.test(el.textContent))`,
      `__shot.find(".workspace-panel .diff-line, .workspace-panel [class*=diff]")`,
    ],
    clip: `__shot.rect(".workspace-panel")`,
  },
  {
    // 「代码」里的「最近提交」：点开 codex 的复现测试提交，看它改了什么
    name: "commits",
    room: "web",
    height: 640,
    prepare: [
      `__shot.click(".workspace-toggle")`,
      `__shot.click("#workspace-tab-commits")`,
      `__shot.click(".workspace-commit", (el) => /test: /.test(el.textContent))`,
      `__shot.click(".workspace-panel button, .workspace-panel [role=row]", (el) => /price\\.test\\.ts/.test(el.textContent) && !el.closest(".workspace-commits"))`,
      `__shot.find(".workspace-panel .diff-line, .workspace-panel [class*=diff]")`,
    ],
    clip: `__shot.rect(".workspace-panel")`,
  },
  {
    // 顶栏「产物」：房间里交付过的图片和文件
    name: "artifacts",
    room: "web",
    height: 600,
    prepare: [
      `__shot.click(".artifacts-toggle")`,
      `__shot.find(".artifacts-sheet .artifact-tile")`,
    ],
    clip: `__shot.rect(".artifacts-sheet")`,
  },
  {
    // 产物里点开一张图：右侧是大图和详情
    name: "artifact-image",
    room: "web",
    height: 720,
    prepare: [
      `__shot.click(".artifacts-toggle")`,
      `__shot.click(".artifacts-sheet .artifact-tile")`,
      `__shot.find(".artifacts-sheet .artifact-detail img")`,
    ],
    clip: `__shot.rect(".artifacts-sheet")`,
  },
  {
    // 消息菜单和引用卡片：#design 里荣顶引用 claude 的交付接着问（上面那条带引用卡片），在 claude 的回复上右键
    name: "message-menu",
    room: "design",
    prepare: [
      // 在气泡右边、消息顶上打开：菜单不盖住回复的字，也落不到状态栏上。菜单一滚动就关：英文图换完字后
      // 消息列表还会再贴底滚一下，把刚打开的菜单关掉，所以打开后等一会儿，关了就再开一次
      `(async () => {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const el = await __shot.find("article.message", (el) => /运费为 0 时|zero shipping is also/.test(el.textContent));
          const r = el.getBoundingClientRect();
          const bubble = el.querySelector(".message-body")?.getBoundingClientRect() ?? r;
          // 菜单约 200 × 235：右边留在对话这一栏里（不压到成员栏），下边留在状态栏上面
          const column = document.querySelector(".message-list")?.getBoundingClientRect() ?? r;
          const x = Math.min(bubble.right + 16, column.right - 220);
          const y = Math.min(r.top + 4, innerHeight - 30 - 240);
          el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, composed: true, cancelable: true, button: 2, clientX: x, clientY: y }));
          await new Promise((resolve) => setTimeout(resolve, 600));
          if (__shot.deep(".context-menu")) return;
        }
        throw new Error("消息菜单没打开");
      })()`,
    ],
    clip: `__shot.union(["article.message:has(.message-quote-head)", ".context-menu"], { x: 12, y: 12 })`,
  },
  {
    // 设置「聊天与输入」：发送快捷键、草稿、时间格式（12 / 24 小时）和「自动显示邮件里的图片」
    name: "settings-chat",
    room: "web",
    prepare: [
      `__shot.click(".sidebar-settings")`,
      `__shot.click('[aria-controls="settings-panel-chat"]')`,
      `__shot.find("#settings-panel-chat")`,
      `__shot.isolate(".settings-dialog-layer")`,
    ],
    // 截到「聊天与输入」最后一项下面，去掉弹窗底部的空白
    clip: `__shot.until("[role=dialog]", "#settings-panel-chat", 24)`,
  },
  {
    // 左下角「反馈问题 / 建议功能」：诊断按块附上，展开「Agent 运行时」看原文（跑不起来的 CodeBuddy 也在里面）
    name: "feedback",
    room: "web",
    height: 1300,
    prepare: [
      `__shot.click(".sidebar-feedback")`,
      `__shot.find(".feedback-diagnostics .feedback-block")`,
      `__shot.click(".feedback-block button", (el) => /Agent 运行时|Agent runtimes/.test(el.closest(".feedback-block").querySelector(".feedback-check")?.textContent ?? ""))`,
      `__shot.find(".feedback-block pre, .feedback-block code")`,
      // 表单在上面，诊断在下面：滚到诊断那一节，标题栏下面就是「附上诊断信息」
      `__shot.find(".feedback-diagnostics").then((el) => el.scrollIntoView({ block: "start" }))`,
      `__shot.isolate(".app-dialog-layer:has(.feedback-dialog)")`,
    ],
    clip: `__shot.rect("[role=dialog]")`,
  },
  {
    // 手机上打开同一个房间
    name: "mobile",
    room: "web",
    mobile: true,
    width: 390,
    height: 844,
    // 停在 codex 的提问卡片：手机上也能直接点选回答
    prepare: [`__shot.scrollTo((el) => el.matches(".question"), 20)`],
  },
  {
    // 3D 房间全景：昼夜双景展示（10 位多运行时 Agent、两张圆桌讨论 + 四座独立工位、悬浮房间对话与实时跟踪）
    // 1920×1080（16:9）下将左下悬浮对话固定在紧凑宽裕尺寸，完整露出 SuperHive 墙牌、全部 10 位工位与底部发言胶囊
    name: "studio-3d",
    scenario: "3d",
    room: "studio",
    width: 1920,
    height: 1080,
    palette: false,
    storage: {
      "superhive.studio.chat.size": JSON.stringify({ width: 432, height: 372 }),
    },
    prepare: [
      `__shot.click(".room-view-toggle")`,
      `__shot.find('.agent-room[data-scenery="ready"]')`,
      `__shot.find(".office-meeting")`,
      `__shot.find(".studio-chat")`,
      `new Promise((resolve) => setTimeout(resolve, 700))`,
    ],
  },
  {
    // 3D 房间手机端：窄屏自适应布局、清晰工位名牌与底部输入框
    name: "studio-3d-mobile",
    scenario: "3d",
    room: "studio",
    mobile: true,
    width: 390,
    height: 844,
    palette: false,
    prepare: [
      `__shot.click(".room-view-toggle")`,
      `__shot.find('.agent-room[data-scenery="ready"]')`,
      `__shot.find(".office-station")`,
      `new Promise((resolve) => setTimeout(resolve, 600))`,
    ],
  },
  {
    // 状态栏的 IM 项：飞书连接缺一项扫码能力时标「可更新授权」，悬停说明缺了什么、点了去哪。
    // demo 只对这张图打开（演示 Server 的控制口）；要把鼠标停在上面，排在最后，免得留下的鼠标位置带进别的图
    name: "im-upgrade",
    room: "web",
    width: 1640,
    demo: { imUpgrade: true },
    // 只留状态栏：悬停提示浮在侧栏底部的用户卡片上，背后的页面藏起来（提示是之后才挂上的，不受影响）
    prepare: [
      `__shot.isolate(".status-bar")`,
      { hover: ".status-im" },
      `__shot.find("[role=tooltip]")`,
    ],
    // 从状态栏这一组的左边截起（前面是主 Agent、故障），右边到悬停提示，不截半个字
    clip: `(async () => {
      const im = await __shot.find(".status-im");
      const tip = (await __shot.find("[role=tooltip]")).getBoundingClientRect();
      const group = im.parentElement.getBoundingClientRect();
      const item = im.getBoundingClientRect();
      const left = Math.min(group.left, tip.left - 12);
      const right = Math.max(item.right, tip.right) + 16;
      const top = tip.top - 12;
      return { x: left, y: top, width: right - left, height: group.bottom - top };
    })()`,
  },
];

/** 截图页面里的辅助函数：在 shadow DOM 里也能找；量位置前先滚到可见 */
export const SHOT_HELPERS = `${HELPERS}
Object.assign(window.__shot, {
  deep(selector, match) {
    const roots = [document, ...[...document.querySelectorAll("*")].filter((el) => el.shadowRoot).map((el) => el.shadowRoot)];
    for (const root of roots) {
      const found = [...root.querySelectorAll(selector)].filter((el) => !match || match(el));
      if (found.length) return found[found.length - 1];
    }
  },
  async find(selector, match) {
    const deadline = Date.now() + 15000;
    for (;;) {
      const found = this.deep(selector, match);
      if (found) return found;
      if (Date.now() > deadline) throw new Error("没找到元素：" + selector);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  },
  /** 只留下这个元素：它和祖先的兄弟节点都藏起来。弹窗圆角外露出的是遮罩底色，不是背后页面里的半个字 */
  async isolate(selector) {
    for (let node = await this.find(selector); node.parentElement; node = node.parentElement)
      for (const sibling of node.parentElement.children)
        if (sibling !== node) sibling.style.visibility = "hidden";
  },
  async focus(selector) {
    (await this.find(selector)).focus();
  },
  async scrollIntoView(selector) {
    (await this.find(selector)).scrollIntoView({ block: "start" });
  },
  async rect(selector, pad = { x: 0, y: 0 }, scroll = false) {
    const el = await this.find(selector);
    if (scroll) el.scrollIntoView({ block: "center" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const r = el.getBoundingClientRect();
    return { x: r.left - pad.x, y: r.top - pad.y, width: r.width + pad.x * 2, height: r.height + pad.y * 2 };
  },
  async union(selectors, pad = { x: 0, y: 0 }) {
    const rects = await Promise.all(selectors.map(async (selector) => (await this.find(selector)).getBoundingClientRect()));
    const left = Math.min(...rects.map((r) => r.left)) - pad.x;
    const top = Math.min(...rects.map((r) => r.top)) - pad.y;
    const right = Math.max(...rects.map((r) => r.right)) + pad.x;
    const bottom = Math.max(...rects.map((r) => r.bottom)) + pad.y;
    return { x: left, y: top, width: right - left, height: bottom - top };
  },
  /** 接入弹窗居中时边缘可能落在半像素上，四边都向外取整，保留完整的 10px 留白。 */
  async launchDialog(selectors) {
    const r = await this.union(selectors, { x: 10, y: 10 });
    const x = Math.floor(r.x);
    const y = Math.floor(r.y);
    return { x, y, width: Math.ceil(r.x + r.width) - x, height: Math.ceil(r.y + r.height) - y };
  },
  /** 把页面（含 shadow DOM）文字里的演示 HOME 换成 ~；之后新渲染的也换 */
  tildeHome(home) {
    const fix = (root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode())
        if (node.nodeValue.includes(home)) node.nodeValue = node.nodeValue.replaceAll(home, "~");
    };
    const all = () => {
      fix(document.body);
      for (const el of document.querySelectorAll("*")) if (el.shadowRoot) fix(el.shadowRoot);
    };
    all();
    if (!this.homeObserver) {
      this.homeObserver = new MutationObserver(all);
      this.homeObserver.observe(document.body, { subtree: true, childList: true, characterData: true });
    }
  },
  /**
   * 英文截图：把演示数据里的中文换成英文（pairs 已按长度从长到短排好）；之后新渲染的也换。
   * 别的换字（宣传图里换掉房主名）用另一个 key，各自一个观察器
   */
  translate(pairs, exact, key = "textObserver") {
    const fix = (root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const value = node.nodeValue;
        if (!/[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/.test(value)) continue;
        const key = value.trim();
        let next = key in exact ? value.replace(key, exact[key]) : value;
        for (const [from, to] of pairs) if (next.includes(from)) next = next.replaceAll(from, to);
        if (next !== value) node.nodeValue = next;
      }
    };
    const all = () => {
      fix(document.body);
      for (const el of document.querySelectorAll("*")) if (el.shadowRoot) fix(el.shadowRoot);
    };
    all();
    // 输入框里的演示数据（如接入弹窗预填的「荣顶-claude」）不是文字节点，单独换
    for (const el of document.querySelectorAll("input")) {
      let next = el.value;
      for (const [from, to] of pairs) if (next.includes(from)) next = next.replaceAll(from, to);
      if (next !== el.value) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, next);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
    if (!this[key]) {
      this[key] = new MutationObserver(all);
      this[key].observe(document.body, { subtree: true, childList: true, characterData: true });
    }
  },
  /** 截图范围里还剩的中文，方便补 demo-text.en.mjs */
  leftovers(clip) {
    const found = new Set();
    const roots = [document.body, ...[...document.querySelectorAll("*")].filter((el) => el.shadowRoot).map((el) => el.shadowRoot)];
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!/[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/.test(node.nodeValue) || !node.parentElement) continue;
        const r = node.parentElement.getBoundingClientRect();
        if (!r.width || r.right < clip.x || r.left > clip.x + clip.width || r.bottom < clip.y || r.top > clip.y + clip.height) continue;
        found.add(node.nodeValue.trim());
      }
    }
    return [...found];
  },
  /** 消息列表里的全部消息（在 shadow DOM 里），按显示顺序 */
  articles() {
    const roots = [document, ...[...document.querySelectorAll("*")].filter((el) => el.shadowRoot).map((el) => el.shadowRoot)];
    return roots.flatMap((root) => [...root.querySelectorAll("article.message")]);
  },
  /**
   * 消息列表滚到匹配的第一条消息在顶部，再往回留 offset（让开顶部浮着的提示条）；
   * 滚到中间时浮出的「回到最新消息」藏掉
   */
  async scrollTo(match, offset = 0) {
    await this.find("article.message", match);
    const el = this.articles().find(match);
    el.scrollIntoView({ block: "start" });
    for (let node = el; node; node = node.parentNode ?? node.host) {
      if (!(node instanceof Element)) continue;
      const style = getComputedStyle(node);
      if (node.scrollHeight > node.clientHeight + 1 && /(auto|scroll)/.test(style.overflowY)) {
        node.scrollTop -= offset;
        break;
      }
    }
    if (!document.querySelector("#shot-hide-jump")) {
      const style = document.createElement("style");
      style.id = "shot-hide-jump";
      style.textContent = ".jump-to-bottom{display:none!important}";
      document.head.append(style);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  },
  /** 从匹配 first 的第一条消息截到匹配 last 的最后一条消息，左右取消息列表 */
  async between(first, last, pad = { x: 0, y: 0 }) {
    await this.find("article.message", last);
    const items = this.articles();
    const top = items.find(first).getBoundingClientRect();
    const bottom = items.filter(last).at(-1).getBoundingClientRect();
    const list = (await this.find(".message-list")).getBoundingClientRect();
    return {
      x: list.left + pad.x,
      y: top.top - pad.y,
      width: list.width - pad.x * 2,
      height: bottom.bottom - top.top + pad.y * 2,
    };
  },
  /** 给输入框填值，React 也能收到（直接改 value 会被重新渲染冲掉） */
  async setInput(selector, value) {
    const el = await this.find(selector);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.blur();
  },
  /** 画面里（含 shadow DOM、输入框、终端）还有没有本机路径或用户名 */
  leaks(words) {
    const found = [];
    const roots = [document.body, ...[...document.querySelectorAll("*")].filter((el) => el.shadowRoot).map((el) => el.shadowRoot)];
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode())
        for (const word of words) if (node.nodeValue.includes(word)) found.push(node.nodeValue.trim().slice(0, 120));
      for (const el of root.querySelectorAll("input, textarea"))
        for (const word of words) if (el.value.includes(word)) found.push("输入框：" + el.value.slice(0, 120));
    }
    const rows = document.querySelector(".xterm-rows");
    for (const word of words) if (rows?.textContent.includes(word)) found.push("终端：" + word);
    return found;
  },
  /** 取 container 的左右和上沿，下沿截到 last 元素下方 pad 处（去掉底部空白） */
  async until(container, last, pad = 0) {
    const c = (await this.find(container)).getBoundingClientRect();
    const l = (await this.find(last)).getBoundingClientRect();
    return { x: c.left, y: c.top, width: c.width, height: Math.min(c.bottom, l.bottom + pad) - c.top };
  },
  /** 从 start 元素上方 gap 处截到 container 底部，宽度取 container */
  async from(start, container, gap = 0) {
    const s = (await this.find(start)).getBoundingClientRect();
    const c = (await this.find(container)).getBoundingClientRect();
    const top = Math.max(c.top, s.top - gap);
    return { x: c.left, y: top, width: c.width, height: c.bottom - top };
  },
});`;

function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      only: { type: "string" },
      theme: { type: "string", default: "light,dark" },
      "no-build": { type: "boolean", default: false },
      out: { type: "string", default: OUT_DIR },
      keep: { type: "boolean", default: false },
      locale: { type: "string", default: "zh-CN" },
      browser: { type: "string" },
      chrome: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const names = values.only?.split(",").map((name) => name.trim());
  for (const name of names ?? [])
    if (!SHOTS.some((shot) => shot.name === name)) throw new Error(`没有这张图：${name}`);
  if (!["zh-CN", "en"].includes(values.locale))
    throw new Error(`--locale 只能是 zh-CN / en：${values.locale}`);
  if (values.browser && !["firefox", "chrome"].includes(values.browser))
    throw new Error(`--browser 只能是 firefox / chrome：${values.browser}`);
  const themes = values.theme.split(",").map((theme) => theme.trim());
  for (const theme of themes)
    if (!["light", "dark"].includes(theme))
      throw new Error(`--theme 只能是 light / dark：${theme}`);
  const browser =
    values.browser ??
    (values.chrome || process.env.CHROME_PATH
      ? "chrome"
      : process.platform === "darwin" && hasPlaywrightFirefox()
        ? "firefox"
        : "chrome");
  return {
    help: values.help,
    shots: names ? SHOTS.filter((shot) => names.includes(shot.name)) : SHOTS,
    themes,
    build: !values["no-build"],
    out: path.resolve(values.out),
    keep: values.keep,
    browser,
    chrome: values.chrome,
    locale: values.locale,
  };
}

const HELP = `用法：pnpm --filter @superhive/docs screens [选项]

  --only <名字,...>   只截这几张（${SHOTS.map((shot) => shot.name).join("、")}）
  --theme <主题>      light、dark 或 light,dark（默认两套都截）
  --no-build          不重新构建 protocol 与网页，直接用现有的 apps/web/dist
  --out <目录>        输出目录（默认 public/media/screens）
  --keep              保留演示 Server 的临时目录（会打印路径）
  --locale <语言>     zh-CN（默认）或 en：英文界面，演示数据按 screens/demo-text.en.mjs 换成英文，
                      存成 名字.en.主题.png，英文文档页自动换用
  --browser <内核>    firefox（macOS 有 Playwright Firefox 时默认）或 chrome
  --chrome <路径>     Chrome 可执行文件（也可用环境变量 CHROME_PATH）`;

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: "inherit", ...options });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} ${args.join(" ")} 失败`)),
    );
  });
}

/** 起演示 Server：HOME 指向临时目录，等它打印 DEMO_READY；script 换成别的演示场景（宣传截图用 promo/stills-server.mjs） */
export async function startDemo(
  home,
  script = path.join(import.meta.dirname, "screens/demo-server.mjs"),
) {
  const log = path.join(home, "demo-server.log");
  const child = spawn(process.execPath, ["--import", "tsx", script], {
    cwd: path.join(ROOT, "apps/server"),
    env: {
      // 只带运行要用的环境：不把本机的 HIVE_* 配置、令牌带进演示 Server
      PATH: process.env.PATH,
      HOME: home,
      HIVE_DEMO_ROOT: home,
      TZ: TIME_ZONE,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = fs.createWriteStream(log);
  child.stderr.pipe(output);
  // 失败时把日志末尾带进报错：临时目录随后会被删掉
  const tail = () => {
    output.end();
    const text = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
    return text.trim().split("\n").slice(-15).join("\n");
  };
  const ready = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error(`演示 Server 启动超时：\n${tail()}`)), 90_000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      output.write(chunk);
      const line = buffer.split("\n").find((item) => item.startsWith("DEMO_READY "));
      if (!line) return;
      clearTimeout(timer);
      resolve(JSON.parse(line.slice("DEMO_READY ".length)));
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      // 等日志写完再读
      setTimeout(() => reject(new Error(`演示 Server 退出（退出码 ${code}）：\n${tail()}`)), 200);
    });
  });
  const stop = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
      child.once("exit", () => {
        clearTimeout(force);
        resolve();
      });
      child.kill("SIGTERM");
    });
  return { ...ready, stop };
}

/** returnValue=false 时丢掉结果：按值回传 DOM 元素会报「Object reference chain is too long」 */
export async function evaluate(cdp, script, label, returnValue = false) {
  try {
    return await cdp.evaluate(
      returnValue ? `(async () => await (${script}))()` : `(async () => { await (${script}); })()`,
    );
  } catch (error) {
    throw new Error(`${label}：${error.message}`);
  }
}

/**
 * 截图用的假桌面端：网页只有在桌面端里才显示终端入口。这里给一个形状对的 window.superhiveDesktop，
 * 新开终端时回放一段固定输出，不起真的 shell。titlebar === "mac" 时同步打上桌面端自定义标题栏标记
 * （与 apps/desktop/src/titlebar-dom.ts 一致），给左上角 macOS 红黄绿按钮留出真实位置。
 */
const FAKE_DESKTOP = (cwd, titlebar) => {
  const esc = "\\u001b";
  const prompt = `${esc}[1;36mweb${esc}[0m ${esc}[2mon${esc}[0m ${esc}[1;35mmain${esc}[0m\\r\\n${esc}[1;32m❯${esc}[0m `;
  const replay = [
    prompt + "pnpm vitest run src/mobile/checkout\\r\\n\\r\\n",
    ` ${esc}[32m✓${esc}[0m src/mobile/checkout/price.test.ts ${esc}[2m(6 tests)${esc}[0m ${esc}[33m41ms${esc}[0m\\r\\n`,
    ` ${esc}[32m✓${esc}[0m src/mobile/checkout/summary.test.ts ${esc}[2m(4 tests)${esc}[0m ${esc}[33m28ms${esc}[0m\\r\\n\\r\\n`,
    ` ${esc}[2m Test Files${esc}[0m  ${esc}[1;32m2 passed${esc}[0m ${esc}[2m(2)${esc}[0m\\r\\n`,
    ` ${esc}[2m      Tests${esc}[0m  ${esc}[1;32m10 passed${esc}[0m ${esc}[2m(10)${esc}[0m\\r\\n\\r\\n`,
    prompt,
  ].join("");
  const markTitlebar =
    titlebar === "mac"
      ? `const markDesktop = () => {
          const root = document.documentElement;
          if (!root) return false;
          root.dataset.desktop = "mac";
          root.dataset.titlebar = "mac";
          delete root.dataset.fullscreen;
          return true;
        };
        if (!markDesktop()) document.addEventListener("readystatechange", markDesktop, { once: true });`
      : "";
  return `(() => {
    ${markTitlebar}
    const listeners = new Set();
    window.superhiveDesktop = {
      version: 1,
      platform: "darwin",
      terminal: {
        async create() {
          setTimeout(() => listeners.forEach((listener) => listener("demo-1", "${replay}")), 50);
          return { id: "demo-1", shell: "/bin/zsh", cwd: ${JSON.stringify(cwd)} };
        },
        write() {},
        resize() {},
        kill() {},
        onData(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        onExit() { return () => {}; },
        onNewRequest() { return () => {}; },
      },
    };
  })();`;
};

const TEXT_PAIRS = Object.entries(TEXT).sort(([a], [b]) => b.length - a.length);

/**
 * 截一张图存成 file。宣传图（feishu-promo.mjs）也用它截界面，多几项可选的：
 * rename 截前先换掉的文字（{ pairs, exact }，在换英文之前换）、storage 额外写进 localStorage 的、
 * forbid 画面里不许出现的字、marks 在页面里量几个元素的位置（返回相对截图范围的矩形）、
 * palette: false 存全彩 PNG（还要再排版的中间图不压成 256 色）
 */
export async function captureShot(cdp, demo, shot, theme, file, locale) {
  const width = shot.width ?? 1440;
  const height = shot.height ?? 900;
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: SCALE,
    mobile: Boolean(shot.mobile),
  });
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: Boolean(shot.mobile) });
  const url = new URL(demo.url);
  url.hash = demo.localSecret
    ? `${shot.room}?local=${encodeURIComponent(demo.localSecret)}`
    : shot.room;
  const english = locale === "en";
  const storage = {
    ...initialStorage({
      user: demo.owner,
      theme,
      room: shot.room,
      locale,
    }),
    // 右下角「codex 在等你回答」这类提醒会一直留着，盖住成员栏：截图时关掉（侧栏、胶囊上的标记照常显示）
    "superhive.attention-delivery": "off",
    ...shot.storage,
  };
  const rename = shot.rename
    ? `__shot.translate(${JSON.stringify(shot.rename.pairs)}, ${JSON.stringify(shot.rename.exact ?? {})}, "renameObserver")`
    : "";
  const translate = english
    ? `__shot.translate(${JSON.stringify(TEXT_PAIRS)}, ${JSON.stringify(EXACT)})`
    : "";
  const { identifier } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `${SHOT_HELPERS}
      if (location.origin === ${JSON.stringify(url.origin)}) {
        ${shot.desktop ? FAKE_DESKTOP(path.join(demo.home, "work", shot.room), shot.titlebar) : ""}
        ${shot.desktop ? `localStorage.setItem("superhive.terminal-layout", ${JSON.stringify(JSON.stringify({ position: "bottom", maximized: false, height: 200, width: 560, ...shot.terminal }))});` : `localStorage.removeItem("superhive.terminal-layout");`}
        // 输入框草稿按房间存在 localStorage：上一张图（如浅色版）敲的「@」会留到下一张，再敲就成了「@@」
        for (const key of Object.keys(localStorage)) if (key.startsWith("superhive.draft.")) localStorage.removeItem(key);
        // 点过「在右侧栏打开」会记住：浅色版点过后，深色版一打开就已经停在右侧栏，找不到那个按钮
        localStorage.removeItem("superhive.preview-docked");
        // 「代码」面板记住上次看的那份代码：每张图都从默认的那条任务线开始
        localStorage.removeItem("superhive.workspace");
        // 右侧栏按房间记住标签和停靠的预览：截过「进展」后，下一张一打开就停在进展，找不到成员栏里的按钮
        for (const key of Object.keys(localStorage)) if (key.startsWith("superhive.room-side.")) localStorage.removeItem(key);
        localStorage.removeItem("superhive.members-collapsed");
        localStorage.removeItem("superhive.studio.chat.size");
        // 同一个 Chrome 里先截过英文的：中文图不带着上一张的界面语言
        localStorage.removeItem("superhive.locale");
        for (const [key, value] of Object.entries(${JSON.stringify(storage)})) localStorage.setItem(key, value);
      }`,
  });
  // 演示 Server 按这张图切换状态（没写的回到默认），页面加载时读到的就是这张图要的
  if (demo.control)
    await fetch(demo.control, { method: "POST", body: JSON.stringify(shot.demo ?? {}) });
  try {
    await cdp.send("Page.navigate", { url: "about:blank" });
    await cdp.send("Page.navigate", { url: url.href });
    await evaluate(
      cdp,
      `(async () => {
        await __shot.find(".app-shell");
        await __shot.find(".message-list");
        await document.fonts.ready;
      })()`,
      `${shot.name} 页面没加载出来`,
    );
    await sleep(1500);
    // 演示目录显示成 ~（和平时在自己电脑上看到的一样），不露出临时目录
    await evaluate(cdp, `__shot.tildeHome(${JSON.stringify(demo.home)})`, "替换演示目录");
    if (rename) await evaluate(cdp, rename, "换掉演示数据里的字");
    if (english) await evaluate(cdp, translate, "演示数据换成英文");
    for (const [index, step] of (shot.prepare ?? []).entries()) {
      if (typeof step === "string") await evaluate(cdp, step, `${shot.name} 第 ${index + 1} 步`);
      else if (step.hover) {
        // 鼠标停到元素中间：悬停提示要真的鼠标事件才出来
        const r = await evaluate(
          cdp,
          `__shot.rect(${JSON.stringify(step.hover)})`,
          `${shot.name} 量悬停位置`,
          true,
        );
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
        });
      } else await cdp.send("Input.insertText", { text: step.type });
      await sleep(500);
    }
    const clip = shot.clip
      ? await evaluate(cdp, shot.clip, `${shot.name} 量截图范围`, true)
      : { x: 0, y: 0, width, height };
    await evaluate(cdp, `__shot.tildeHome(${JSON.stringify(demo.home)})`, "替换演示目录");
    if (english) {
      await evaluate(cdp, translate, "演示数据换成英文");
      await sleep(300);
      const left = await evaluate(cdp, `__shot.leftovers(${JSON.stringify(clip)})`, "查中文", true);
      if (left.length) console.warn(`[screens] ${shot.name} 还有中文：${JSON.stringify(left)}`);
    }
    const leaks = await evaluate(
      cdp,
      `__shot.leaks(${JSON.stringify([demo.home, "/Users/", "/private/var", "/home/", os.userInfo().username, ...(demo.localSecret ? [demo.localSecret] : []), ...(shot.forbid ?? [])])})`,
      "查本机路径",
      true,
    );
    if (leaks.length)
      throw new Error(`${shot.name} 画面里有本机路径或用户名：\n${leaks.join("\n")}`);
    // 截到整像素，避免 2 倍图边缘出现半像素的模糊
    const rounded = {
      x: Math.max(0, Math.round(clip.x)),
      y: Math.max(0, Math.round(clip.y)),
      width: Math.round(clip.width),
      height: Math.round(clip.height),
      scale: 1,
    };
    const marks = shot.marks
      ? await evaluate(cdp, shot.marks, `${shot.name} 量元素位置`, true)
      : undefined;
    const shotData = await cdp.send("Page.captureScreenshot", { format: "png", clip: rounded });
    await sharp(Buffer.from(shotData.data, "base64"))
      .png(
        shot.palette === false
          ? { compressionLevel: 9 }
          : { palette: true, colors: 256, effort: 10, compressionLevel: 9 },
      )
      .toFile(file);
    console.log(
      `${path.relative(process.cwd(), file)}  ${rounded.width * SCALE}×${rounded.height * SCALE}`,
    );
    const relative = (r) => ({ ...r, x: r.x - rounded.x, y: r.y - rounded.y });
    return {
      clip: rounded,
      marks: marks && Object.fromEntries(Object.entries(marks).map(([k, r]) => [k, relative(r)])),
    };
  } finally {
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }
}

/** 演示用的图片附件：一段 HTML 画成 2 倍像素的 PNG */
export async function renderAsset(cdp, html, file) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    ...ASSET_SIZE,
    deviceScaleFactor: SCALE,
    mobile: false,
  });
  await cdp.send("Page.navigate", {
    url: `data:text/html;base64,${Buffer.from(html).toString("base64")}`,
  });
  await cdp.evaluate(`(async () => {
    while (document.readyState !== "complete") await new Promise((r) => setTimeout(r, 50));
    await document.fonts.ready;
  })()`);
  const shot = await cdp.send("Page.captureScreenshot", {
    format: "png",
    clip: { x: 0, y: 0, ...ASSET_SIZE, scale: 1 },
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
}

async function main() {
  let options;
  try {
    options = parseOptions(process.argv.slice(2));
  } catch (error) {
    console.error(`[screens] ${error.message}\n\n${HELP}`);
    process.exit(1);
  }
  if (options.help) {
    console.log(HELP);
    return;
  }
  if (options.build) {
    for (const pkg of ["@superhive/protocol", "@superhive/web"])
      await run("pnpm", ["--filter", pkg, "build"]);
  }
  if (!fs.existsSync(path.join(ROOT, "apps/web/dist/index.html")))
    throw new Error("没有网页构建产物（apps/web/dist），去掉 --no-build 重新构建");

  // realpath：macOS 的临时目录经 /var → /private/var 软链，HOME 要和真实路径一致，界面上才显示成 ~
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hive-docs-screens-")));
  const home3d = options.shots.some((shot) => shot.scenario === "3d")
    ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hive-docs-3d-")))
    : undefined;
  let demo;
  let demo3d;
  let browserSession;
  try {
    browserSession =
      options.browser === "firefox"
        ? await launchFirefox()
        : await launchChrome(findChrome(options.chrome));
    const { cdp } = browserSession;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: TIME_ZONE });
    if (options.shots.some((shot) => !shot.scenario)) {
      // 演示数据里 codex-4 交回的两张走查截图：按截图语言画好，演示 Server 起来时当附件上传
      await renderAsset(cdp, checkoutHtml(options.locale), path.join(home, "assets/checkout.png"));
      await renderAsset(cdp, orderHtml(options.locale), path.join(home, "assets/order.png"));
      demo = await startDemo(home);
    }
    if (home3d) {
      demo3d = await startDemo(
        home3d,
        path.join(import.meta.dirname, "screens/demo-3d-server.mjs"),
      );
    }
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    fs.mkdirSync(options.out, { recursive: true });
    for (const shot of options.shots) {
      const targetDemo = shot.scenario === "3d" ? demo3d : demo;
      for (const theme of options.themes) {
        const file = path.join(
          options.out,
          `${shot.name}${options.locale === "en" ? ".en" : ""}.${theme}.png`,
        );
        // 二十多张连着截，偶尔有一张页面没加载稳就找元素：同一张重来一次，再失败才算失败
        try {
          await captureShot(cdp, targetDemo, shot, theme, file, options.locale);
        } catch (error) {
          if (/本机路径/.test(error?.message)) throw error;
          console.warn(`[screens] ${shot.name}.${theme} 重截一次：${error?.message ?? error}`);
          await captureShot(cdp, targetDemo, shot, theme, file, options.locale);
        }
      }
    }
    cdp.close();
  } finally {
    await browserSession?.close();
    await demo?.stop();
    await demo3d?.stop();
    if (options.keep) {
      console.log(`[screens] 保留临时目录：${home}`);
      if (home3d) console.log(`[screens] 保留 3D 临时目录：${home3d}`);
    } else {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (home3d)
        fs.rmSync(home3d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  try {
    await main();
  } catch (error) {
    console.error(`[screens] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
