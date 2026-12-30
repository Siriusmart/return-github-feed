// 飞书群宣传图的版式和文案：三步，从左到右——飞书手机群聊（示意）、SuperHive 侧栏、SuperHive 消息流和成员栏。
// 右边两块是演示 Server 的真实界面截图（feishu-promo.mjs 截好传进来），左边的手机是这里画的，不是飞书截图。
// 配色取文档首页（src/components/home/landing.css 的 --hl-*），图标取文档的 hive-mark.svg 和网页的 FeishuLogo。
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../../../..");

/**
 * 两种版式：16:9（首页、README、发帖）和 1:1（社交媒体）。尺寸是 CSS 像素，按 2 倍拍。
 * chat.viewport 是截界面时的窗口宽度：宽过 1100 才有右侧成员栏，按刚过的宽度截，消息流最窄、整块界面最小，
 * 缩下来字最大。pad 是四周留白（横、竖），phone 是手机的宽度：界面截图按同一个比例缩放，横向放满为止
 */
export const FORMATS = {
  wide: {
    width: 1200,
    height: 675,
    pad: { x: 40, y: 36 },
    gap: 24,
    phone: 220,
    above: 18,
    chat: { viewport: 1104 },
  },
  // 1:1 横向放不下三块：手机和侧栏叠在左边一栏（侧栏只截飞书分组那一段），第 3 块占右边一整栏，字才大得起来
  square: {
    width: 1080,
    height: 1080,
    pad: { x: 40, y: 40 },
    gap: 20,
    phone: 220,
    above: 32,
    headline: 64,
    stack: true,
    chat: { viewport: 1104 },
  },
};

/** 三步上面那块（品牌行、1:1 的大标题、留白、步骤标题行）占掉的高度，剩下的给图 */
function visualHeight(size) {
  const headline = size.headline ? 2 * Math.round(size.headline * 1.16) + 40 : 0;
  return size.height - size.pad.y * 2 - BRAND - headline - size.above - LABEL;
}
const BRAND = 30;
const LABEL = 56;

/** 叠在左栏的手机至少多高：再矮群聊就放不下（放不下时 feishu-promo.mjs 出图前会报出来） */
export const PHONE_MIN_HEIGHT = 430;

/**
 * 1:1（stack）的两栏怎么排：chat、side 是界面截图的大小（CSS 像素）。右栏第 3 块横向放满、竖向放得下为止；
 * 左栏侧栏缩到和手机一样宽，手机高度补齐两栏。不是 stack 的版式返回 null
 */
export function stackLayout(format, chat, side) {
  const size = FORMATS[format];
  if (!size.stack) return null;
  const right = size.width - size.pad.x * 2 - size.gap - size.phone;
  const chatScale = Math.min(right / chat.width, visualHeight(size) / chat.height);
  const sideScale = size.phone / side.width;
  const chatHeight = Math.round(chat.height * chatScale);
  const sideHeight = Math.round(side.height * sideScale);
  return {
    chatScale,
    sideScale,
    chatWidth: Math.round(chat.width * chatScale),
    chatHeight,
    sideWidth: size.phone,
    sideHeight,
    phoneHeight: chatHeight - size.gap - LABEL - sideHeight,
  };
}

/** 文案：每步一句短标题，最多一行小字（口吻同首页 landing-text.ts 的 IM 那段） */
export const TEXT = {
  "zh-CN": {
    lang: "zh-CN",
    brand: "飞书群",
    headline: { lead: "飞书群，", rest: "直接在 SuperHive 里看。" },
    steps: [
      { title: "把机器人拉进飞书群", sub: "群里收到一张欢迎卡片" },
      { title: "群自动出现在侧栏", sub: "不用自己建房间" },
      { title: "群消息直接在这里看", sub: "闲聊折成一行，@ Agent 照常派活，回复回到群里" },
    ],
    phone: {
      group: "结算改版项目群",
      members: "6",
      joined: "你把 SuperHive 拉进了群聊",
      bot: "SuperHive",
      botTag: "机器人",
      welcomeTitle: "已连接到房间「结算改版项目群」",
      welcomeBody: "群消息会同步进房间，@我 才派活。",
      ask: {
        who: "王磊",
        avatar: "王",
        color: "#d1495b",
        mention: "@SuperHive",
        text: " @claude discount 按分还是按元？",
      },
      replyWho: "claude · 已完成",
      replyText: "按分，显示时才格式化。",
      input: "发送给 结算改版项目群",
    },
  },
  en: {
    lang: "en",
    brand: "Feishu groups",
    headline: { lead: "Your Feishu group,", rest: "right inside SuperHive." },
    steps: [
      { title: "Add the bot to a group", sub: "A welcome card appears" },
      { title: "It's in your sidebar", sub: "No need to create a room" },
      {
        title: "Read the group in SuperHive",
        sub: "Chatter folds into one line; @ an agent to assign work; replies go back",
      },
    ],
    phone: {
      group: "Checkout revamp",
      members: "6",
      joined: "You added SuperHive",
      bot: "SuperHive",
      botTag: "Bot",
      welcomeTitle: "Connected to “Checkout revamp”",
      welcomeBody: "Syncs to the room. @ me to run tasks.",
      ask: {
        who: "Wang",
        avatar: "W",
        color: "#d1495b",
        mention: "@SuperHive",
        text: " @claude discount: cents or yuan?",
      },
      replyWho: "claude · Done",
      replyText: "Cents. Format only for display.",
      input: "Message Checkout revamp",
    },
  },
};

/** 两套配色，和文档首页一致 */
const THEMES = {
  light: {
    bg: "#f7f8fb",
    bg2: "#eef1f6",
    surface: "#ffffff",
    raised: "#f1f3f8",
    line: "rgb(12 22 44 / 0.09)",
    lineStrong: "rgb(12 22 44 / 0.18)",
    text: "#0b0f17",
    muted: "#485160",
    dim: "#687284",
    c1: "#0169cc",
    ok: "#1f8a5b",
    glowA: "rgb(1 105 204 / 0.10)",
    glowB: "rgb(230 140 30 / 0.09)",
    shadow: "0 24px 60px -28px rgb(12 22 44 / 0.28)",
    phoneBg: "#f2f3f5",
    bubble: "#ffffff",
    mention: "#2f6fed",
  },
  dark: {
    bg: "#0a0c11",
    bg2: "#0e1118",
    surface: "#12161e",
    raised: "#1a1f2a",
    line: "rgb(255 255 255 / 0.08)",
    lineStrong: "rgb(255 255 255 / 0.16)",
    text: "#eef1f6",
    muted: "#a9b1bf",
    dim: "#7f8898",
    c1: "#48aaff",
    ok: "#4cc38a",
    glowA: "rgb(72 170 255 / 0.16)",
    glowB: "rgb(255 170 80 / 0.10)",
    shadow: "0 30px 70px -30px rgb(0 0 0 / 0.8)",
    phoneBg: "#16191f",
    bubble: "#232832",
    mention: "#6aa6ff",
  },
};

const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

/** 文档的品牌图标（和页头、分享图同一个），颜色跟正文 */
function hiveMark(size) {
  return read("apps/docs/src/assets/hive-mark.svg")
    .replace(/width="40" height="40"/, `width="${size}" height="${size}"`)
    .replace("<svg ", '<svg aria-hidden="true" ');
}

/** 网页的飞书标识（apps/web/src/feishu-logo.tsx 里的三条路径），不改图形和颜色 */
function feishuLogo(size) {
  const source = read("apps/web/src/feishu-logo.tsx");
  const paths = [...source.matchAll(/fill="(#[0-9A-Fa-f]{6})"\s+d="([^"]+)"/g)];
  if (paths.length !== 3) throw new Error("没在 feishu-logo.tsx 里找到飞书标识的三条路径");
  return `<svg viewBox="1.6 1.4 13.4 13.4" width="${size}" height="${size}" aria-hidden="true">${paths
    .map(([, fill, d]) => `<path fill="${fill}" d="${d}"/>`)
    .join("")}</svg>`;
}

const escape = (value) =>
  String(value).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );

/** 「@我」「@ me」不拆到两行 */
const keepMention = (value) =>
  escape(value).replace(/@ ?\S+/g, (mention) => `<span class="nb">${mention}</span>`);

/**
 * 排版。side、chat 是截好的界面：{ src, clip: { width, height }, marks }（CSS 像素，marks 相对截图范围）。
 * 两块按同一个比例缩放、一样高；手机宽度固定（FORMATS 的 phone），和截图一样高
 */
export function promoHtml({ format, locale, theme, side, chat }) {
  const size = FORMATS[format];
  const text = TEXT[locale];
  const c = THEMES[theme];
  const square = format === "square";
  const { pad, gap, above } = size;
  const brand = BRAND;
  const label = LABEL;
  // 1:1 多一个两行的大标题；剩下的高度给三步（标题行 + 图）
  const visual = visualHeight(size);
  const phoneWidth = size.phone;
  // 三块排一行（16:9）：两块截图按同一个比例缩放，横向放满手机右边剩下的宽度，竖向放得下为止；手机和截图一样高
  const room = size.width - pad.x * 2 - gap * 2 - phoneWidth;
  const shotHeight = Math.max(chat.clip.height, side.clip.height);
  const rowScale = Math.min(visual / shotHeight, room / (side.clip.width + chat.clip.width));
  const rowHeight = Math.round(shotHeight * rowScale);
  const { sideScale, chatWidth, chatHeight, sideWidth, sideHeight, phoneHeight } = stackLayout(
    format,
    chat.clip,
    side.clip,
  ) ?? {
    chatScale: rowScale,
    sideScale: rowScale,
    chatWidth: Math.round(chat.clip.width * rowScale),
    chatHeight: rowHeight,
    sideWidth: Math.round(side.clip.width * rowScale),
    sideHeight: rowHeight,
    phoneHeight: rowHeight,
  };
  // 品牌行、大标题和三步一样宽，左边对齐
  const total = size.stack
    ? phoneWidth + gap + chatWidth
    : phoneWidth + sideWidth + chatWidth + gap * 2;
  const group = side.marks.group;
  const ring = {
    left: group.x * sideScale - 5,
    top: group.y * sideScale - 4,
    width: group.width * sideScale + 10,
    height: group.height * sideScale + 8,
  };
  const step = (index, body, width) => `
    <figure class="step" style="width:${width}px">
      <figcaption>
        <i>${index + 1}</i>
        <div><h3>${escape(text.steps[index].title)}</h3><p>${escape(text.steps[index].sub)}</p></div>
      </figcaption>
      ${body}
    </figure>`;
  const phone = text.phone;
  const bubble = (item) => `
    <div class="msg">
      <span class="avatar" style="background:${item.color}">${escape(item.avatar)}</span>
      <div><span class="who">${escape(item.who)}</span>
        <p class="bubble">${item.mention ? `<b class="at">${escape(item.mention)}</b>` : ""}${escape(item.text)}</p></div>
    </div>`;
  const botCard = (inner) => `
    <div class="msg">
      <span class="avatar bot">${hiveMark(16)}</span>
      <div><span class="who">${escape(phone.bot)} <em>${escape(phone.botTag)}</em></span>
        <div class="card">${inner}</div></div>
    </div>`;
  return `<!doctype html>
<html lang="${text.lang}">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${size.width}px; height: ${size.height}px; overflow: hidden; }
  body {
    display: flex; flex-direction: column;
    background:
      radial-gradient(60% 70% at 12% 100%, ${c.glowA}, transparent 70%),
      radial-gradient(50% 60% at 92% 0%, ${c.glowB}, transparent 70%),
      linear-gradient(180deg, ${c.bg}, ${c.bg2});
    color: ${c.text};
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    -webkit-font-smoothing: antialiased;
    padding: ${pad.y}px ${pad.x}px;
  }
  .brand, h1, .steps { width: ${total}px; margin-left: auto; margin-right: auto; }
  .brand { flex: none; display: flex; align-items: center; gap: 10px; height: ${brand}px; font-size: 17px; font-weight: 650; letter-spacing: -0.01em; }
  .brand svg { flex: none; }
  .brand .x { color: ${c.dim}; font-weight: 400; margin: 0 4px; }
  .brand .site { margin-left: auto; color: ${c.dim}; font-weight: 500; font-size: 15px; }
  h1 {
    margin-top: auto;
    font-family: "SF Pro Display", -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
    font-size: ${size.headline ?? 64}px; font-weight: 700; line-height: 1.16; letter-spacing: ${locale === "en" ? "-0.035em" : "-0.01em"};
  }
  h1 span { display: block; }
  h1 .rest { color: ${c.dim}; }
  /* 1:1 里多出来的高度平分到大标题上下和三步下面；16:9 三步紧跟品牌行 */
  .steps { display: flex; justify-content: center; gap: ${gap}px; align-items: flex-start; margin-top: ${square ? "auto" : `${above}px`}; ${square ? "margin-bottom: auto;" : ""} }
  .step { flex: none; }
  figcaption { display: flex; gap: 10px; height: ${label}px; }
  figcaption i {
    flex: none; display: grid; place-items: center; width: 24px; height: 24px; margin-top: 1px;
    border-radius: 50%; background: ${c.text}; color: ${c.bg};
    font-style: normal; font-size: 13px; font-weight: 700;
  }
  figcaption div { min-width: 0; }
  h3 { font-size: 17px; font-weight: 650; line-height: 24px; letter-spacing: -0.01em; white-space: nowrap; }
  figcaption p { margin-top: 3px; color: ${c.muted}; font-size: 13px; line-height: 18px; }
  .stack { display: flex; flex-direction: column; gap: ${gap}px; }
  .frame {
    position: relative; overflow: hidden;
    border: 1px solid ${c.lineStrong}; border-radius: 14px; background: ${c.surface};
    box-shadow: ${c.shadow};
  }
  .frame img { display: block; width: 100%; height: auto; }
  .ring {
    position: absolute; border: 2px solid ${c.c1}; border-radius: 10px;
    box-shadow: 0 0 0 4px color-mix(in srgb, ${c.c1} 18%, transparent);
  }
  /* 飞书手机群聊：示意，不是截图 */
  .phone {
    height: ${phoneHeight}px; padding: 7px; border-radius: 34px;
    border: 1px solid ${c.lineStrong}; background: linear-gradient(160deg, ${c.raised}, ${c.bg2});
    box-shadow: ${c.shadow};
  }
  .screen {
    display: flex; flex-direction: column; height: 100%; overflow: hidden;
    border-radius: 27px; background: ${c.phoneBg}; font-size: 11px; line-height: 1.4;
    /* 中文只在标点、空格处换行：不把「结算改版项目群」拆成两半 */
    word-break: keep-all; overflow-wrap: anywhere;
  }
  .island { flex: none; align-self: center; width: 68px; height: 18px; margin: 7px 0 5px; border-radius: 12px; background: #000; }
  .bar {
    flex: none; display: flex; align-items: center; gap: 6px; padding: 4px 14px 9px;
    border-bottom: 1px solid ${c.line}; background: ${c.surface}; font-size: 13px; font-weight: 650;
  }
  .bar .back { color: ${c.dim}; font-weight: 400; font-size: 17px; line-height: 1; margin-right: 2px; }
  .bar .count { color: ${c.dim}; font-weight: 400; }
  .bar svg { margin-left: auto; }
  .chat { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; gap: 7px; padding: 8px 10px 10px; overflow: hidden; }
  .notice { align-self: center; padding: 3px 10px; border-radius: 999px; background: ${c.line}; color: ${c.dim}; font-size: 10.5px; }
  .msg { display: flex; gap: 7px; align-items: flex-start; }
  .msg > div { min-width: 0; flex: 1; display: flex; flex-direction: column; align-items: flex-start; }
  .avatar {
    flex: none; display: grid; place-items: center; width: 26px; height: 26px; border-radius: 50%;
    color: #fff; font-size: 12px; font-weight: 600;
  }
  .avatar.bot { background: ${c.text}; color: ${c.bg}; }
  .who { color: ${c.dim}; font-size: 10.5px; margin-bottom: 2px; }
  .who em { font-style: normal; padding: 0 4px; border-radius: 4px; background: color-mix(in srgb, ${c.c1} 14%, transparent); color: ${c.c1}; font-size: 9.5px; }
  .bubble { max-width: 100%; padding: 6px 9px; border-radius: 4px 12px 12px; background: ${c.bubble}; }
  .at { color: ${c.mention}; font-weight: 500; }
  .card {
    width: 100%; padding: 7px 9px; border: 1px solid ${c.line}; border-radius: 4px 12px 12px;
    background: ${c.bubble};
  }
  .card strong { display: block; font-size: 11px; font-weight: 650; margin-bottom: 2px; }
  .card p { color: ${c.muted}; }
  .nb { white-space: nowrap; }
  .card .done { display: block; color: ${c.ok}; font-size: 10.5px; font-weight: 650; margin-bottom: 2px; }
  .input {
    flex: none; margin: 0 10px 10px; padding: 6px 12px; border-radius: 999px;
    border: 1px solid ${c.line}; background: ${c.surface}; color: ${c.dim}; font-size: 11px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
</style>
</head>
<body>
  <header class="brand">
    ${hiveMark(26)}<span>SuperHive</span><span class="x">×</span>${feishuLogo(22)}<span>${escape(text.brand)}</span>
    <span class="site">superhive.dev</span>
  </header>
  ${square ? `<h1><span>${escape(text.headline.lead)}</span><span class="rest">${escape(text.headline.rest)}</span></h1>` : ""}
  <section class="steps">
    ${size.stack ? `<div class="stack">` : ""}
    ${step(
      0,
      `<div class="phone"><div class="screen">
        <span class="island"></span>
        <div class="bar"><span class="back">‹</span>${escape(phone.group)}<span class="count">(${phone.members})</span>${feishuLogo(14)}</div>
        <div class="chat">
          <span class="notice">${escape(phone.joined)}</span>
          ${botCard(`<strong>${escape(phone.welcomeTitle)}</strong><p>${keepMention(phone.welcomeBody)}</p>`)}
          ${bubble(phone.ask)}
          ${botCard(`<span class="done">${escape(phone.replyWho)}</span><p>${escape(phone.replyText)}</p>`)}
        </div>
        <div class="input">${escape(phone.input)}</div>
      </div></div>`,
      phoneWidth,
    )}
    ${step(
      1,
      `<div class="frame" style="height:${sideHeight}px"><img src="${side.src}" alt=""><span class="ring" style="left:${ring.left}px;top:${ring.top}px;width:${ring.width}px;height:${ring.height}px"></span></div>`,
      sideWidth,
    )}
    ${size.stack ? `</div>` : ""}
    ${step(2, `<div class="frame" style="height:${chatHeight}px"><img src="${chat.src}" alt=""></div>`, chatWidth)}
  </section>
  <script>
    // 字放不下时报出来（截图脚本会打印）：标题不换行，宽了就是溢出
    // 手机里的消息从下往上排，放不下时是最上面那条被顶出去：看第一条有没有露在聊天区上面
    window.__overflow = () => [
      ...[...document.querySelectorAll("h3, figcaption p")].filter(
        (el) => el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().bottom > el.closest("figcaption").getBoundingClientRect().bottom + 1,
      ),
      ...[...document.querySelectorAll(".chat")].filter(
        (el) => el.firstElementChild.getBoundingClientRect().top < el.getBoundingClientRect().top,
      ),
    ].map((el) => el.textContent.trim().replace(/\\s+/g, " ").slice(0, 40));
  </script>
</body>
</html>`;
}
