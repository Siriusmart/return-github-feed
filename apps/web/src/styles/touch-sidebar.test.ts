import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 侧栏底部工具栏统一布局 + 溢出「更多」弹层 + 纯触屏判定守卫：
 * - 中英文桌面、平板、手机抽屉统一为单行上图标下文字（宽时方案二单行 5 格，英文短词 10.5px；窄时方案三自动收进「更多」弹层）
 * - 移除旧的 6 列 3+2 / 2×2 平板网格与英文 2 列左图右文规则（含冗余 grid-column: auto）
 * - 触屏交互样式统一收紧为 @media (any-hover: none) and (pointer: coarse)，悬停规则用 (any-hover: hover)，
 *   避免误伤带鼠标/触控板的 Windows 触屏本、远程桌面或接键鼠的平板。
 */
const stylesDir = import.meta.dirname;
const shell = readFileSync(path.join(stylesDir, "shell.css"), "utf8");
const resizer = readFileSync(path.join(stylesDir, "panel-resizer.css"), "utf8");
const PURE_TOUCH = "(any-hover: none) and (pointer: coarse)";

/** 顶层 `@media <条件> {…}` 这几段（条件写全，按原样找） */
function mediaBlocks(css: string, condition: string): string[] {
  const blocks: string[] = [];
  const head = `@media ${condition} {`;
  for (let start = css.indexOf(head); start >= 0; start = css.indexOf(head, start + head.length)) {
    let depth = 0;
    for (let i = css.indexOf("{", start); i < css.length; i += 1) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}" && (depth -= 1) === 0) {
        blocks.push(css.slice(start, i + 1));
        break;
      }
    }
  }
  return blocks;
}

/** 去掉注释、空白压成一个空格，每条规则的选择器和每个 `}` 各占一行 */
function lines(block: string): string {
  return block
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/ ?\{ ?/g, " {\n")
    .replace(/ ?\} ?/g, "\n}\n");
}

/** 这一段里某个选择器（或整串选择器列表）的声明 */
function rule(text: string, selector: string): string {
  const start = text.indexOf(`\n${selector} {\n`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return text.slice(start, text.indexOf("\n}\n", start));
}

describe("工作区最小尺寸", () => {
  const studio = readFileSync(path.join(stylesDir, "agent-room-shell.css"), "utf8");
  const room = readFileSync(path.join(stylesDir, "agent-room.css"), "utf8");
  const drawer = ".app-shell:has(.chat-panel[data-studio]) .rooms-panel.mobile-open";

  it("放大时场景铺到控件下方，仅隐藏场景滚动条，工具和输入栏之间可操作场景", () => {
    const css = lines(room);
    const floor = rule(css, ".office-floor");
    expect(floor).toContain("inset: 0 0 calc(0px - var(--studio-composer-space, 0px));");
    expect(floor).toContain("overflow: auto;");
    expect(rule(css, '.agent-room[data-directory="false"] .office-floor')).toContain(
      "scrollbar-width: none;",
    );
    const zoom = rule(css, ".agent-room[data-zoomed] .office-floor");
    expect(zoom).toContain("margin: 0;");
    expect(zoom).toContain("padding: var(--frame-insets);");
    expect(zoom).toContain("scroll-padding: var(--frame-insets);");
    for (const selector of [".office-tools", ".composer[data-studio]"]) {
      expect(rule(css, selector)).toContain("pointer-events: none;");
    }
    const chat = lines(readFileSync(path.join(stylesDir, "agent-room-chat.css"), "utf8"));
    expect(rule(chat, ".studio-chat-list")).toContain("overflow-y: auto;");
  });

  it("3D 输入栏始终悬浮，只为可编辑房间预留一行，不随草稿高度改变取景", () => {
    const css = lines(room);
    const composer = rule(css, ".composer[data-studio]");
    expect(composer).toContain("position: absolute;");
    expect(composer).toContain("inset: auto 0 0;");
    expect(composer).toContain("max-height: min(80%, 80dvh);");
    expect(composer).toContain("padding-bottom: var(--studio-bottom);");
    const views = rule(
      css,
      ".chat-views.in-room:not(:has(> .agent-room[data-dock])):has(~ .composer[data-studio])",
    );
    expect(views).toContain("--studio-composer-space: calc(60px + var(--studio-bottom));");
    expect(views).toContain("padding-bottom: var(--studio-composer-space);");
  });

  it("选着工位说话时只露一行字，状态条在输入框上面，工位按输入栏多出的高度避让、不撑大场景", () => {
    const css = lines(room);
    const focused = '.composer[data-studio="editing"][data-floor-focus]';
    const floating = `.chat-views.in-room:not(:has(> .agent-room[data-dock])) ~ ${focused}`;
    // 停靠时工具行保留，不能连同附件和回答对象一起隐藏；悬浮说话时只留右侧麦克风。
    const hideOtherFooter = ".composer-footer > :not(.composer-actions)";
    const hideOtherActions = ".composer-actions > :not(.composer-mic)";
    expect(rule(css, `${floating} ${hideOtherFooter}, ${floating} ${hideOtherActions}`)).toContain(
      "display: none;",
    );
    expect(css).not.toContain(`\n${focused} ${hideOtherFooter}`);
    expect(css).not.toContain(`\n${focused} ${hideOtherActions}`);
    expect(rule(css, `${floating} .composer-box:has(> .voice-strip.speaking)`)).toContain(
      "grid-template-columns: minmax(0, 1fr) auto;",
    );
    expect(rule(css, `${focused} .voice-strip-text.partial`)).toContain("white-space: nowrap;");
    expect(css).toMatch(
      /\[data-floor-focus\]\s+\.composer-box:has\(> \.voice-strip\)\s+> \.composer-input \{\s+order: 2;/,
    );
    const clearance = rule(css, ".office-clearance");
    expect(clearance).toContain("position: absolute;");
    expect(clearance).toContain("top: 0;");
    expect(rule(css, '.agent-room[data-directory="true"] .office-clearance')).toContain(
      "top: 100%;",
    );
    // 名单、场景、大厅都要让
    expect(
      rule(css, ".chat-views.in-room:has(~ .composer[data-floor-focus]) .office-clearance"),
    ).toContain("var(--studio-composer-height, 0px) - var(--studio-composer-space)");
  });

  it("工作室保留结果行原位，向上避开长稿", () => {
    const css = lines(room);
    const result = rule(css, ".chat-panel[data-studio] .office-replay");
    expect(result).toContain("position: relative;");
    expect(result).toContain("bottom: max(0px, calc(var(--studio-composer-height");
    expect(css).toContain("var(--studio-floor-height");
  });

  it("停靠时输入框叠在对话窗口最后一行，长稿只撑高窗口，占位框和房间不动", () => {
    const file = readFileSync(path.join(stylesDir, "agent-room-dock.css"), "utf8");
    const css = "\n" + lines(file).trimStart();
    // 调整后的宽高写在 .chat-main 上，换算也要放在这一层，写在外层会一直用默认值。
    expect(rule(css, ".chat-panel[data-studio] .chat-main")).toMatch(/--dock-w: .*--dock-width/);
    const place = rule(css, ".office-dock");
    expect(place).toContain("height: var(--dock-h);");
    expect(place).not.toContain("--studio-composer-height");
    const dock = rule(css, ".office-dock > .studio-chat");
    expect(dock).toContain(
      "height: max(100%, var(--studio-composer-height, 0px) + var(--dock-read));",
    );
    // 顶上始终留一行给筛选和提醒，再长的草稿也不盖住它们。
    expect(dock).toContain("max-height: calc(100cqh - var(--dock-gap) - 48px);");
    expect(dock).toContain("padding-bottom: var(--studio-composer-height, 0px);");
    const composer = rule(
      css,
      ".chat-views.in-room:has(> .agent-room[data-dock]) ~ .composer[data-studio]",
    );
    expect(composer).toContain("inset: auto auto var(--dock-gap) var(--dock-gap);");
    expect(composer).toContain("width: var(--dock-w);");
    // 收稿时底部按钮照常占位，展开只往上长，「发送」不会挪到刚点过的地方。
    const kept =
      ".chat-views.in-room:has(> .agent-room[data-dock]) " +
      '~ .composer[data-studio="editing"][data-floor-focus] .composer-footer';
    expect(rule(css, kept)).toContain("display: flex;");
    // 仅附件使用按钮之间的空位，有回答时另占一行，长名字可折行，不挤动按钮。
    expect(rule(css, ".composer-brief")).toContain("display: none;");
    const brief = rule(css, kept.replace(".composer-footer", ".composer-brief"));
    expect(brief).toContain("display: block;");
    expect(brief).toContain("flex: 1 1 0;");
    const answer = rule(css, kept.replace(".composer-footer", ".composer-brief[data-answering]"));
    expect(answer).toContain("order: -1;");
    expect(answer).toContain("flex-basis: 100%;");
    expect(answer).toContain("overflow-wrap: anywhere;");
    expect(
      rule(css, ".composer[data-studio] .composer-answering:has(> .btn-icon) > strong"),
    ).toContain("overflow-wrap: anywhere;");
    // 停靠时取景框只扣右侧工具条、不再耦合 --dock-w，底层房间铺满并带独立平移画布
    expect(file).toContain("margin: 10px var(--bar-space) 10px 10px;");
    expect(file).toContain("max(360px, 100% - 88px)");
    expect(file).not.toContain("--fit-insets");
    expect(file).not.toContain("--fit-width");
    const canvas = rule(lines(room), ".office-canvas");
    expect(canvas).toContain("padding: var(--pan-pad-y, 0px) var(--pan-pad-x, 0px);");
    expect(
      rule(
        lines(room),
        '.agent-room:is([data-directory="true"], [data-scenery="error"]) .office-canvas',
      ),
    ).toContain("display: contents;");
    // 收起后按一行草稿的高度占位，写短句时房间和提醒都不动。
    const folded = rule(css, '.agent-room[data-dock="folded"] .office-dock');
    expect(folded).toContain("height: 158px;");
  });

  it("悬浮输入栏的普通附件队列内部滚动，矮横屏只占一行", () => {
    const queue = ".composer[data-studio] .composer-attachments:first-child";
    const attachments = rule(lines(room), queue);
    expect(attachments).toContain("overflow-y: auto;");
    expect(attachments).toContain("overscroll-behavior: contain;");
    expect(attachments).toContain("max-height: 132px;");
    const short = lines(mediaBlocks(room, "(max-height: 480px)").join("\n"));
    expect(rule("\n" + short, queue)).toContain("max-height: 68px;");
  });

  it("工作室房间列表在常规高度也给键盘焦点留出滚动空间", () => {
    const base = lines(studio.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, ""));
    expect(rule(base, drawer + " .room-scroll")).toContain("scroll-padding-block: min(44px, 25%);");
  });

  it("工作室的短屏房间抽屉能滚到底部工具栏，长名单仍有独立滚动区", () => {
    const css = lines(studio);
    expect(rule(css, drawer)).toContain("overflow-y: auto;");
    expect(rule(css, drawer)).toContain("scroll-padding-block: calc(var(--header-height)");
    expect(rule(css, drawer + " > .sidebar-header")).toContain("position: sticky;");
    const landscape = lines(mediaBlocks(studio, "(max-height: 520px)").join("\n"));
    const list = rule("\n" + landscape, drawer + " .room-scroll");
    expect(list).toContain("flex: none;");
    expect(list).toContain("max-height: 50dvh;");
    expect(list).toContain("overscroll-behavior-y: auto;");
    expect(rule(lines(shell), ".room-scroll")).toContain("overflow-y: auto;");
  });

  it("电脑网页与桌面窗口使用相同下限，外层可以滚动，内嵌房间不重复占用整窗", () => {
    const css = lines(shell);
    const desktop = rule(css, ":root:not([data-embedded]) .app-shell");
    expect(desktop).toContain("min-width: 960px");
    expect(desktop).toContain("min-height: 640px");
    expect(rule(css, ":root:not([data-embedded]) #root:has(> .app-shell)")).toContain(
      "overflow: auto",
    );
  });

  it("纯触屏沿用手机宽度，只有 3D 模式为横屏工位和输入区保留高度", () => {
    const touch = lines(mediaBlocks(shell, PURE_TOUCH).join("\n"));
    const mobile = ":root:not([data-desktop], [data-embedded]) .app-shell";
    expect(rule(touch, mobile)).toContain("min-width: 320px");
    expect(rule(touch, mobile)).toContain("min-height: 0");
    expect(rule(touch, mobile + ":has(.chat-views.in-room)")).toContain("min-height: 540px");
  });
});

describe("侧栏底部工具栏：桌面与触屏统一布局", () => {
  const top = lines(shell.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, ""));
  const touch = lines(mediaBlocks(shell, PURE_TOUCH).join("\n"));
  const phone = lines(mediaBlocks(shell, `${PURE_TOUCH} and (max-width: 720px)`).join("\n"));
  const label = ".sidebar-tools > .sidebar-tool > span.sidebar-tool-label";
  const tool = ".sidebar-tools > .sidebar-tool";

  it("中文全端统一为单行 5 格，移除旧的 6 列 3+2 / 2×2 平板两行网格", () => {
    expect(shell).not.toContain("repeat(6, minmax(0, 1fr))");
    expect(shell).not.toContain("grid-column: span 3");
    expect(shell).not.toContain("(hover: none) and (min-width: 721px)");
    expect(shell).not.toContain(`${PURE_TOUCH} and (min-width: 721px)`);
    expect(rule(top, tool)).toContain("flex-direction: column;");
    expect(rule(top, label)).toContain("font-size: 11px;");
    expect(rule(top, label)).toContain("line-height: 14px;");
    // 纯触屏只提高点击高度，不折行也不改为多行网格
    expect(rule(touch, tool)).toContain("min-height: 52px;");
    expect(touch).not.toContain("white-space: normal;");
    expect(touch).not.toContain("grid-template-columns");
  });

  it("英文与中文统一单行上图标下文字（移除旧 2 列与冗余 grid-column），英文 10.5px 短词，溢出「更多」弹层具备向上定位与触屏热区", () => {
    expect(top).not.toContain(':root[lang="en"] .sidebar-tools {');
    expect(shell).not.toContain("grid-column: auto;");
    expect(rule(top, ".sidebar-tools")).toContain("position: relative;");
    expect(rule(top, `:root[lang="en"] ${label}`)).toContain("font-size: 10.5px;");
    const menu = rule(top, ".sidebar-tools-menu");
    expect(menu).toContain("position: absolute;");
    expect(menu).toContain("bottom: calc(100% + 6px);");
    expect(menu).toContain("right: 0;");
    expect(rule(top, ".sidebar-tools-menu-item")).toContain("min-height: 36px;");
    expect(rule(touch, ".sidebar-tools-menu-item")).toContain("min-height: 44px;");
    expect(rule(phone, `:root[lang="en"] ${label}`)).toContain("font-size: 11px;");
  });

  it("手机抽屉照旧一行：最多五个入口（有「故障」时），名字 12px；给六格缩字号的规则不要了", () => {
    expect(rule(phone, label)).toContain("font-size: 12px;");
    expect(shell).not.toContain('.sidebar-tools:has(> [data-entry="incidents"])');
    expect(shell).not.toContain("clamp(8.5px, 2.72vw, 9.5px)");
    expect(phone).not.toContain("grid-template-columns");
  });
});

describe("触屏侧栏：拖宽的把手", () => {
  const touch = lines(mediaBlocks(resizer, PURE_TOUCH).join("\n"));

  it("房间栏的把手 26px 宽（手指最小 24px），细线还画在侧栏的边上，中间常显一个短抓手", () => {
    const handle = rule(touch, ".panel-resizer.rooms");
    expect(handle).toContain("width: 26px;");
    // 8px 在侧栏里（右边的留白），18px 在对话区那边（左边的留白）：26 - 18 = 8
    expect(handle).toContain("right: -18px;");
    // 26px 宽的把手里，侧栏的边在从左数 18px 处：2px 的线从 17px 画起
    expect(rule(touch, ".panel-resizer.rooms::after")).toContain("left: 17px;");
    const grip = rule(touch, ".panel-resizer.rooms::before");
    expect(grip).toContain('content: "";');
    expect(grip).toContain("left: 18px;");
    expect(grip).toContain("transform: translate(-50%, -50%);");
    expect(grip).toContain("height: 28px;");
  });

  it("按住把手拖的时候不从它底下开始选字；手机抽屉里照样不能拖", () => {
    const base = rule(lines(resizer), ".panel-resizer");
    expect(base).toContain("user-select: none;");
    expect(base).toContain("-webkit-touch-callout: none;");
    expect(base).toContain("touch-action: none;");
    const drawer = lines(mediaBlocks(resizer, "(max-width: 720px)").join("\n"));
    expect(rule(drawer, ".panel-resizer.rooms")).toContain("display: none;");
    // 成员栏、预览栏的把手不动
    expect(touch).not.toMatch(/\n\.panel-resizer\.(members|preview)[^{]*\{/);
  });
});

describe("触屏侧栏：不选字", () => {
  it("侧栏里的字仅纯触屏下不可选：只给房间栏（对话区、成员栏不在里面）", () => {
    const blocks = mediaBlocks(shell, PURE_TOUCH).map(lines);
    const panel = blocks.find((block) => block.includes("\n.rooms-panel {\n"));
    expect(panel, ".rooms-panel 的触屏规则").toBeDefined();
    expect(rule(panel!, ".rooms-panel")).toContain("user-select: none;");
    expect(rule(panel!, ".rooms-panel")).toContain("-webkit-user-select: none;");
  });
});

describe("侧栏最后一行的图标角标（rd #782）", () => {
  const top = lines(shell.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, ""));
  const touch = lines(mediaBlocks(shell, PURE_TOUCH).join("\n"));
  const badge = ".sidebar-icon-badge";
  const last = ".sidebar-tools > .sidebar-tool:last-of-type .sidebar-icon-badge";

  it("一个图标一个角标，左边缘钉在图标右上角附近，往右长；原来并排两个的容器不要了", () => {
    expect(shell).not.toContain(".sidebar-icon-badges");
    const own = rule(top, badge);
    expect(own).toContain("position: absolute;");
    expect(own).toContain("left: 10px;");
    expect(own).toContain("top: -9px;");
    expect(own).not.toContain("right:");
    expect(own).toContain("white-space: nowrap;");
    expect(own).toContain("pointer-events: none;");
    // 图标是 16px：一位数（15px 的圆）的圆心落在右上角稍外一点
    expect(own).toContain("min-width: 15px;");
    expect(own).toContain("height: 15px;");
  });

  it("实心琥珀底配深色字，深浅两套主题各有一份", () => {
    const own = rule(top, badge);
    expect(own).toContain("background: var(--badge-warning-bg);");
    expect(own).toContain("color: var(--badge-warning-text);");
    const tokens = readFileSync(path.join(stylesDir, "tokens.css"), "utf8");
    const dark = tokens.slice(tokens.indexOf(':root[data-theme="dark"]'));
    for (const css of [tokens.slice(0, tokens.indexOf(':root[data-theme="dark"]')), dark]) {
      expect(css).toMatch(/--badge-warning-bg: #[0-9a-f]{6};/);
      expect(css).toMatch(/--badge-warning-text: #[0-9a-f]{6};/);
    }
  });

  it("最右边那个长到 99+ 时在桌面与触屏单行 5 格下都往左让，不被侧栏边裁掉", () => {
    expect(rule(top, last)).toContain("translate: min(0px, calc(22px - 100%));");
    expect(touch).not.toContain("translate: none;");
  });
});

describe("全站触屏与悬停媒体查询收紧（防误伤带鼠标/触控板的设备）", () => {
  const cssFiles = readdirSync(stylesDir)
    .filter((file) => file.endsWith(".css"))
    .sort();

  it("样式表不使用宽松的 (hover: none)、(hover: hover) 或裸 (pointer: coarse)", () => {
    for (const file of cssFiles) {
      const content = readFileSync(path.join(stylesDir, file), "utf8").replace(
        /\/\*[\s\S]*?\*\//g,
        "",
      );
      const queries = [...content.matchAll(/@media\s+([^{]+)\{/g)].map((m) =>
        m[1]!.replace(/\s+/g, " ").trim(),
      );
      for (const query of queries) {
        expect(query, `${file}: @media ${query}`).not.toMatch(/(?<!any-)hover:\s*(none|hover)/);
        if (query.includes("pointer: coarse")) {
          expect(query, `${file}: @media ${query}`).toContain("any-hover: none");
        }
      }
    }
  });
});
