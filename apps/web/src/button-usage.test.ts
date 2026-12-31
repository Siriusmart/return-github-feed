import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * 按钮规范的防回归检查（规范见 button.tsx 与 styles/button.css）：
 *
 * 1. 操作按钮一律用 <Button> / <IconButton>。JSX 里的 <button> 只在 pressable.tsx 里出现（eslint 也拦），
 *    没有外观的 <Pressable> 只给不算「按钮」的复合控件用：
 *    - 带 role（tab、radio、menuitem、option、switch、checkbox、combobox）或 aria-pressed 的分段、开关、
 *      菜单项、下拉的触发框（select.tsx，外观见 controls.css / select.css）；
 *    - className 第一个词在 RAW_BUTTON_CLASSES 里的：列表行、卡片、遮罩、输入框里的小控件这类
 *      本身就是一块可点区域、外观由所在组件决定的东西。新增要写进下面的表并说明为什么不是按钮。
 * 2. 除 button.css 外，样式表不许给 .btn 改颜色、尺寸、圆角、边框（只能改位置：margin、flex、宽度、对齐）；
 *    也不许再出现 button.primary、.ghost 这类自定义按钮种类。
 */

/** 允许用 <Pressable> 的 className（第一个词）：不是操作按钮，而是可点的区域或复合控件的一部分 */
const RAW_BUTTON_CLASSES = new Set([
  // 测试插件里打开问题详情的整行
  "issue-item",
  // 统计首次告知里的「去设置里关闭」：和旁边「了解详情」同一种灰色小字链接，故意不做成按钮去抢「知道了」
  "telemetry-notice-settings",
  // MCP 安装抽屉的遮罩：点空白处收起抽屉
  "runtime-drawer-scrim",
  // 文档预览右侧目录里的一行：像链接一样点了滚到对应标题
  "doc-toc-item",
  // 遮罩：点空白处关闭
  "room-dialog-scrim",
  "activity-scrim",
  "panel-scrim",
  "settings-dialog-scrim",
  "agent-dialog-scrim",
  "app-dialog-scrim",
  // 列表行、卡片、条目：整块可点
  "room-item-main",
  // 3D 房间中的整块工位与头顶待处理标记
  // 画面里的家具热区、工位外观预览和工作动态整行
  "office-object",
  "office-look",
  "office-result",
  "office-screen",
  "office-tag",
  // 工作室里的公开消息摘要，整行定位原文
  "studio-chat-item",
  // 对话窗口收起后的标题行（最新一条发言，点开窗口），以及左上角一列进展的整行
  "studio-chat-peek",
  "office-tracker-row",
  // 房间会话列表行、顶栏标题
  "session-row",
  "session-trigger",
  "worktree-switcher-row",
  "workspace-tree-row",
  "workspace-commit",
  "workspace-change",
  "activity-result",
  "attention-row",
  "progress-row",
  "artifact-tile",
  "agent-runtime-row",
  // 连接器目录里的一张卡片（QQ 邮箱、Gmail…）：整块可点，点了进详情连账号
  "connector-tile",
  // 侧栏「别人的服务器」里一个服务器的组头：整行可点，点了折叠、展开下面的房间，和房间分组的组头同款
  "remote-server-toggle",
  // Agent 任务侧栏里「另有 N 个空闲…」的展开行
  "agent-runtime-more",
  // Agent 任务用量里同样的展开行：「N 个 Agent 没有用量记录」「价格与提醒设置」
  "usage-disclosure",
  // 故障弹窗里同样的折叠行（已生效的补充规则、经验库…），以及故障单、规则、经验点开看详情的整行
  "incident-fold-toggle",
  "incident-row-toggle",
  // 邀请面板、加入面板里「附近的 SuperHive」卡片的标题行：整行可点折叠、展开名单，和上面的组头同款
  "nearby-panel-toggle",
  // 侧栏房间分组（飞书）的组头：整行可点，点了折叠、展开下面的房间，和上面的折叠行同款
  "room-group-toggle",
  // 定时任务卡片元信息里的「# 房间」：和旁边的文字同一行的小标签
  "schedule-room",
  // 定时任务一行里的标题：点了展开原文；「已结束 N 条」折叠行，和 agent-runtime-more 同款
  "schedule-title-button",
  "schedules-history-toggle",
  // Agent 任务一行里的标题：点了展开触发消息原文，和定时任务的标题同款
  "task-title-button",
  // 跳转面板筛选条里的「下一个要处理的」：和左边的筛选片同一组
  "goto-next",
  "message-machine-card",
  // 消息里引用的原消息：整块卡片可点，点了跳回原消息
  "message-quote",
  "message-file",
  "message-image",
  "workspace-media-image",
  "artifact-detail-preview",
  "invocation-summary",
  "thinking-card-trigger",
  "thinking-card-trigger-chip",
  "trace-recap-preview",
  "typing-agent",
  // 输入框上方胶囊末尾的「+N」：和旁边的胶囊同一种样子，点开列出收起来的
  "typing-more",
  "question-option",
  "question-answer",
  "mention-option",
  "context-menu-item",
  // Agent 设置名字左边的头像：和旁边输入框同高同框的一块，点开头像网格（和下拉的触发框同类）
  "agent-avatar-trigger",
  "settings-switch-row",
  "invite-switch",
  "sidebar-user-chip",
  "sidebar-action",
  "member-invite-action",
  "guest-actions-trigger",
  "terminal-tab-label",
  "chat-title-branch",
  "keep-awake-badge",
  // 页面里选文件夹的一行文件夹、顶上能点的路径：列表行和面包屑，不是按钮外观
  "folder-browser-entry",
  "folder-browser-crumb-link",
  "office-pptx-thumb",
  "worktree-switcher-manage",
  "attention-toast-open",
  "question-other-toggle",
  "thinking-card-expand",
  // 步进控件「− 数字 +」的加减键、接入步骤条里回到已完成的一步：外观跟着整组控件走
  "stepper-step",
  "duration-stepper-step",
  "agent-step-back",
  // 底部状态栏的一项、弹出面板底部的「去设置」链接行：一套单独的低调小控件，和状态栏一起设计
  "status-item",
  "status-popover-link",
  // 顶栏、输入框工具条：一套单独的图标工具按钮，和顶栏、输入框一起设计
  "header-button",
  "composer-tool",
  "composer-send",
  "composer-steer",
  "composer-attach",
  "composer-mic",
  "jump-to-bottom",
  "jump-pill",
  // 消息正文里的行内控件：序号、展开、引用链接
  "message-seq",
  "message-expand",
  "message-receipt-link",
  "message-reply-to",
  "message-machine-collapse",
  "md-ref-link",
  "code-block-copy",
  "trace-text-toggle",
  "trace-recap-toggle",
  // 飞书群闲聊折成的一行：整行点开、收起
  "chatter-fold-toggle",
  // 同轮 Agent 过程折叠栏、并入结果消息的紧凑回执：整行点开、收起，和 trace-recap-toggle / chatter-fold-toggle 同款
  "turn-fold-toggle",
  "message-receipt-toggle",
  // 定时触发紧凑系统卡、原设定消息跳转与连续定时批次折叠行：整行点开、收起，和 chatter-fold-toggle / message-reply-to 同款
  "schedule-card-toggle",
  "schedule-card-origin",
  "schedule-fold-toggle",
  // 看图：大图上的半透明浮层控件
  "attachment-lightbox-nav",
  "attachment-lightbox-zoom",
  "attachment-lightbox-close",
  "attachment-lightbox-text",
  "attachment-lightbox-step",
  "office-pptx-fullscreen",
  // 待发图片：缩略图本身就是预览入口
  "composer-attachment-preview",
  // 卡片角落的小叉：上传中的附件、白板条目
  "composer-attachment-remove",
  "terminal-tab-close",
  // 输入框里右边的「清除」小叉（input.tsx）：和输入框一起设计
  "input-clear",
  // 邮箱「可用房间」胶囊里的小叉：和胶囊一起设计，去掉这个房间
  "mail-room-remove",
  // 新邮件卡片（多封）的一行：整行可点，点了打开这封的阅读视图，和列表行同款
  "mail-row-open",
  // 同一行最前面的已读圆点：实心是未读、空心是已读，点一下切换；和行一起设计的小控件，不做成按钮
  "mail-seen-toggle",
]);

/** 这些 role 是复合控件的一部分（分段、标签页、菜单），不是独立的操作按钮 */
const COMPOSITE_ROLES = new Set([
  "tab",
  "radio",
  "menuitem",
  "menuitemradio",
  "menuitemcheckbox",
  "option",
  "switch",
  "checkbox",
  "combobox",
]);

const srcDir = path.resolve(import.meta.dirname);

function files(dir: string, test: (name: string) => boolean): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full, test);
    return test(name) ? [full] : [];
  });
}

/** className 里写死的第一个词：字符串、模板字符串开头、条件表达式两边都试 */
function leadingClass(init: ts.JsxAttributeValue | undefined): string | undefined {
  if (!init) return undefined;
  const fromText = (text: string) => text.trim().split(/\s+/)[0] || undefined;
  if (ts.isStringLiteral(init)) return fromText(init.text);
  if (!ts.isJsxExpression(init) || !init.expression) return undefined;
  const expression = init.expression;
  if (ts.isNoSubstitutionTemplateLiteral(expression)) return fromText(expression.text);
  if (ts.isTemplateExpression(expression)) return fromText(expression.head.text);
  if (ts.isStringLiteral(expression)) return fromText(expression.text);
  // 条件表达式：两边都得是允许的类，才算允许
  if (ts.isConditionalExpression(expression)) {
    const sides = [expression.whenTrue, expression.whenFalse].map((side) =>
      ts.isStringLiteral(side) || ts.isNoSubstitutionTemplateLiteral(side)
        ? fromText(side.text)
        : undefined,
    );
    return sides.every((side) => side && RAW_BUTTON_CLASSES.has(side)) ? sides[0] : undefined;
  }
  return undefined;
}

function attribute(node: ts.JsxOpeningLikeElement, name: string) {
  return node.attributes.properties.find(
    (item): item is ts.JsxAttribute => ts.isJsxAttribute(item) && item.name.getText() === name,
  );
}

function rawButtons(): string[] {
  const problems: string[] = [];
  for (const file of files(srcDir, (name) => /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name))) {
    if (path.basename(file) === "pressable.tsx") continue;
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const visit = (node: ts.Node) => {
      const tag =
        ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)
          ? node.tagName.getText()
          : undefined;
      // Button 自己就是 <Pressable className="btn …">，不用再核
      if (
        (tag === "button" || (tag === "Pressable" && path.basename(file) !== "button.tsx")) &&
        (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))
      ) {
        const role = attribute(node, "role")?.initializer;
        const roleText = role && ts.isStringLiteral(role) ? role.text : undefined;
        const allowed =
          tag === "Pressable" &&
          ((roleText !== undefined && COMPOSITE_ROLES.has(roleText)) ||
            attribute(node, "aria-pressed") !== undefined ||
            RAW_BUTTON_CLASSES.has(leadingClass(attribute(node, "className")?.initializer) ?? ""));
        if (!allowed) {
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          const cls = attribute(node, "className")?.initializer?.getText() ?? "（没有 className）";
          problems.push(`${path.relative(srcDir, file)}:${line} <${tag}> ${cls}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return problems;
}

/** 只允许改位置的属性：别的样式表里出现 .btn 时只能写这些 */
const LAYOUT_PROPS = new Set([
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "margin-inline",
  "margin-inline-start",
  "margin-inline-end",
  "margin-block",
  "flex",
  "flex-shrink",
  "flex-grow",
  "flex-basis",
  "align-self",
  "justify-self",
  "order",
  "width",
  "min-width",
  "max-width",
  "grid-column",
  "grid-row",
  "grid-area",
  "position",
  "top",
  "right",
  "bottom",
  "left",
  "inset",
  "z-index",
  "display",
  "visibility",
  "opacity",
]);

/** 旧的自定义按钮种类写法：button.primary、.ghost、.invite-submit 这类 */
const LEGACY_SELECTORS = [
  /button\.(primary|secondary|ghost|danger)\b/,
  /(^|[\s,>+~])\.(primary|secondary|ghost)\b/,
  /\.invite-submit\b/,
  /\.settings-action\b/,
];

function cssProblems(): string[] {
  const problems: string[] = [];
  for (const file of files(path.join(srcDir, "styles"), (name) => name.endsWith(".css"))) {
    if (path.basename(file) === "button.css") continue;
    const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = match[1]!.trim();
      if (selector.startsWith("@")) continue;
      const where = `${path.relative(srcDir, file)}: ${selector.replace(/\s+/g, " ")}`;
      for (const legacy of LEGACY_SELECTORS)
        if (legacy.test(selector)) problems.push(`${where}（旧的按钮种类写法）`);
      // :has(.btn) 只是拿按钮当条件，改的是外层元素
      if (!/\.btn\b|\.btn-/.test(selector.replace(/:has\([^)]*\)/g, ""))) continue;
      for (const declaration of match[2]!.split(";")) {
        const prop = declaration.split(":")[0]!.trim();
        if (prop && !prop.startsWith("--") && !LAYOUT_PROPS.has(prop))
          problems.push(`${where}（改了按钮外观：${prop}）`);
      }
    }
  }
  return problems;
}

/** eslint 只认得出 JSX 里直接写的标签名；const Tag = open ? "details" : "section" 这种写法绕得过去，这里补上 */
const LINTED_TAGS = new Set(["button", "select", "textarea", "input", "details", "summary"]);

function dynamicNativeTags(): string[] {
  const problems: string[] = [];
  const literals = (node: ts.Expression): string[] => {
    if (ts.isParenthesizedExpression(node)) return literals(node.expression);
    if (ts.isConditionalExpression(node))
      return [...literals(node.whenTrue), ...literals(node.whenFalse)];
    return ts.isStringLiteral(node) ? [node.text] : [];
  };
  for (const file of files(srcDir, (name) => /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name))) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const visit = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        /^[A-Z]/.test(node.name.text) &&
        node.initializer
      ) {
        const hit = literals(node.initializer).find((tag) => LINTED_TAGS.has(tag));
        if (hit) {
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          problems.push(`${path.relative(srcDir, file)}:${line} ${node.name.text} = "${hit}"`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return problems;
}

describe("按钮规范", () => {
  it("操作按钮都用 <Button> / <IconButton>，<Pressable> 只给可点区域和复合控件，不写裸 <button>", () => {
    expect(rawButtons()).toEqual([]);
  });

  it('不拿变量当标签名绕开 eslint（const Tag = open ? "details" : "section"）', () => {
    expect(dynamicNativeTags()).toEqual([]);
  });

  it("样式表不另写按钮外观", () => {
    expect(cssProblems()).toEqual([]);
  });
});
