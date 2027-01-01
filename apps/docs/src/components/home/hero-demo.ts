// 首屏可交互演示：大屏上按需加载（landing-client 里动态 import），盖在首屏截图上面。
// 页面 HTML 里只有那张截图，演示的结构、文案、样式都在这个模块和它的 CSS 里，不占页面体积，也不影响搜索引擎看到的内容。
// 能做的事：回答提问卡片、停止执行中的一轮、@ 成员发消息（Agent 回一句）、切房间（含「飞书」组里绑了飞书群的房间，
// 群闲聊折成一行能展开；成员栏跟着换成这间的成员，群里的人是访客）、点开交回的文件在右侧预览、切成员 / 进展、
// 开关终端并敲几条命令。亮点标在这些能点的地方，点过就消失。
import "./hero-demo.css";
import { demoText, type DemoMember, type DemoText } from "./hero-demo-text";
import { agentLogos } from "./runtime-logos";

type Lang = keyof typeof demoText;
/** api、web，或「飞书」组里房间的 id */
type RoomId = string;
type State = "waiting" | "running" | "done" | "stopping" | "stopped";

const ESC: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const esc = (value: string) => value.replace(/[&<>"']/g, (char) => ESC[char]);
/** 转义后把 @名字 标成蓝色 */
const rich = (value: string) =>
  esc(value).replace(/@[\w一-龥-]+/g, (mention) => `<span class="hd-at">${mention}</span>`);

function el<T extends HTMLElement = HTMLElement>(html: string): T {
  const template = document.createElement("template");
  template.innerHTML = html.trim();
  return template.content.firstElementChild as T;
}

const ICONS = {
  plus: '<path d="M8 3v10M3 8h10"/>',
  search: '<circle cx="7" cy="7" r="4.2"/><path d="m10.2 10.2 3 3"/>',
  at: '<circle cx="8" cy="8" r="2.4"/><path d="M10.4 8v1a1.8 1.8 0 0 0 3.6 0V8a6 6 0 1 0-2.4 4.8"/>',
  pulse: '<path d="M1.5 8h3l1.8-4 3.4 8 1.8-4h3"/>',
  warn: '<path d="M8 2.2 14.2 13H1.8z"/><path d="M8 6.5v3M8 11.2v.1"/>',
  clock: '<circle cx="8" cy="8" r="6"/><path d="M8 4.2V8l2.6 1.6"/>',
  plug: '<path d="M5.5 2v3m5-3v3M4 5h8v1.6a4 4 0 0 1-8 0zM8 11v3"/>',
  check: '<path d="m2.8 8.2 3.4 3.4 7-7"/>',
  pin: '<path d="m8 2 6 6m-1-1-4 3 .3 3-6.3-6.3 3 .3 3-4M6 10l-4 4"/>',
  terminal:
    '<rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1.6"/><path d="m4.6 6.4 2 1.6-2 1.6M8.4 10h3"/>',
  users:
    '<circle cx="6" cy="5.5" r="2.3"/><path d="M1.8 13c.4-2.3 2.1-3.6 4.2-3.6s3.8 1.3 4.2 3.6M10.6 3.4a2.2 2.2 0 0 1 0 4.2M12 9.6c1.2.4 2 1.6 2.2 3.4"/>',
  board:
    '<rect x="3" y="2" width="10" height="12" rx="1.4"/><path d="M5.6 5.6h4.8M5.6 8h4.8M5.6 10.4h3"/>',
  file: '<path d="M4 1.8h5l3 3v9.4H4z"/><path d="M9 1.8v3h3M6 8.4h4M6 10.8h4"/>',
  close: '<path d="m4 4 8 8M12 4l-8 8"/>',
  panel: '<rect x="1.8" y="2.6" width="12.4" height="10.8" rx="1.6"/><path d="M5.6 2.6v10.8"/>',
  panelRight:
    '<rect x="1.8" y="2.6" width="12.4" height="10.8" rx="1.6"/><path d="M10.4 2.6v10.8"/>',
  box: '<path d="M4.4 2.2h5.4l2.6 2.6v8.4a.8.8 0 0 1-.8.8H4.4a.8.8 0 0 1-.8-.8V3a.8.8 0 0 1 .8-.8z"/><path d="M6 1.4v1.6M6 6h4M6 8.4h4"/>',
  code: '<path d="m5.2 4.6-3.2 3.4 3.2 3.4M10.8 4.6 14 8l-3.2 3.4M9.2 3l-2.4 10"/>',
  share:
    '<path d="M8 10V2.4M5 5.2l3-3 3 3"/><path d="M3 8.6v4.2c0 .5.4.8.8.8h8.4c.4 0 .8-.3.8-.8V8.6"/>',
  back: '<path d="M10 3.5 5.5 8l4.5 4.5"/>',
  download: '<path d="M8 2.5v8M4.8 7.4 8 10.6l3.2-3.2M3 13.2h10"/>',
  expand: '<path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9"/>',
  shrink: '<path d="M13.5 6.5h-4v-4M2.5 9.5h4v4M9.5 6.5l4-4M6.5 9.5l-4 4"/>',
  popout: '<rect x="2" y="3.5" width="9" height="9" rx="1.4"/><path d="M8 2h6v6M14 2 8.5 7.5"/>',
  folder:
    '<path d="M2 4.2c0-.6.4-1 1-1h3.2l1.4 1.6H13c.6 0 1 .4 1 1v6.4c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z"/>',
  up: '<path d="M8 13V3.5M4 7.2 8 3.2l4 4"/>',
  clip: '<path d="m13 7.2-5 5a3 3 0 0 1-4.3-4.3l5.3-5.2a2 2 0 0 1 2.8 2.8L6.6 10.6a1 1 0 0 1-1.4-1.4L10 4.5"/>',
  mic: '<rect x="5.8" y="2" width="4.4" height="7.6" rx="2.2"/><path d="M3.4 7.8a4.6 4.6 0 0 0 9.2 0M8 12.4v2M5.8 14.4h4.4"/>',
  cube: '<path d="M8 1.6 14 4.8v6.4L8 14.4 2 11.2V4.8zM2 4.8 8 8l6-3.2M8 8v6.4"/>',
  sun: '<circle cx="8" cy="8" r="2.8"/><path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1"/>',
  moon: '<path d="M12.6 10.1A5.2 5.2 0 0 1 5.9 3.4a5.4 5.4 0 1 0 6.7 6.7Z"/>',
  chat: '<path d="M2.5 4.2c0-.8.6-1.4 1.4-1.4h8.2c.8 0 1.4.6 1.4 1.4v5.4c0 .8-.6 1.4-1.4 1.4H7l-3 2.4V11h-.1c-.8 0-1.4-.6-1.4-1.4z"/>',
  chevron: '<path d="m4.5 6.2 3.5 3.6 3.5-3.6"/>',
};
const icon = (name: keyof typeof ICONS) =>
  `<svg class="hd-i" viewBox="0 0 16 16" aria-hidden="true">${ICONS[name]}</svg>`;

/**
 * 飞书官方彩色标识（三色飞鸟），和客户端侧栏「飞书」组用的同一个图形（apps/web/src/feishu-logo.tsx），
 * 颜色保持品牌色、不跟随主题。「飞书」商标归北京飞书科技有限公司所有，这里只用来标明渠道。
 */
const FEISHU =
  '<svg class="hd-feishu" viewBox="1.6 1.4 13.4 13.4" aria-hidden="true">' +
  '<path fill="#00D6B9" d="M8.5611 8.26287L8.59322 8.23075C8.6141 8.20988 8.63658 8.18739 8.65906 8.16652L8.70402 8.12316L8.8373 7.99148L9.02037 7.81324L9.17613 7.65908L9.32226 7.51456L9.47481 7.36361L9.61452 7.22551L9.81043 7.03281C9.84737 6.99588 9.8859 6.96055 9.92444 6.92522C9.9951 6.86099 10.069 6.79836 10.1428 6.73734C10.2119 6.68274 10.2825 6.62975 10.3548 6.57836C10.456 6.5061 10.5603 6.44026 10.6663 6.37603C10.7707 6.31501 10.8783 6.2572 10.9875 6.2026C11.0903 6.15282 11.1963 6.10625 11.3038 6.0645C11.3633 6.04041 11.4243 6.01954 11.4853 5.99866C11.5158 5.98903 11.5463 5.97779 11.5784 5.96815C11.3071 4.90028 10.8109 3.90468 10.122 3.04556C9.98868 2.88016 9.78634 2.78381 9.57438 2.78381H3.94598C3.88817 2.78381 3.84 2.83038 3.84 2.8898C3.84 2.92352 3.85605 2.95403 3.88335 2.97491C5.80391 4.38321 7.39689 6.19297 8.54826 8.27732L8.5611 8.26287Z"/>' +
  '<path fill="#3370FF" d="M6.32424 13.2168C9.23077 13.2168 11.7631 11.6126 13.0831 9.24238C13.1297 9.15887 13.1747 9.07537 13.218 8.99026C13.1522 9.11712 13.0783 9.23917 12.9964 9.35478C12.9675 9.39493 12.9386 9.43508 12.9081 9.47522C12.8696 9.525 12.831 9.57157 12.7909 9.61814C12.7588 9.65507 12.7266 9.6904 12.6929 9.72573C12.6255 9.79638 12.5548 9.86383 12.4809 9.92646C12.4392 9.96178 12.3991 9.99551 12.3557 10.0276C12.3059 10.0662 12.2545 10.1031 12.2031 10.1368C12.171 10.1593 12.1373 10.1802 12.1036 10.2011C12.0699 10.2219 12.0345 10.2428 11.9976 10.2637C11.9253 10.3038 11.8499 10.3424 11.7744 10.3761C11.7085 10.405 11.6411 10.4323 11.5737 10.458C11.4998 10.4853 11.4259 10.5094 11.3488 10.5302C11.2348 10.5624 11.1208 10.5864 11.0036 10.6041C10.9201 10.617 10.8334 10.6266 10.7483 10.633C10.6583 10.6394 10.5668 10.641 10.4753 10.641C10.3741 10.6394 10.2729 10.633 10.1702 10.6218C10.0947 10.6137 10.0192 10.6025 9.94375 10.5897C9.87791 10.5784 9.81208 10.564 9.74624 10.5479C9.71091 10.5399 9.67719 10.5302 9.64186 10.5206C9.54551 10.4949 9.44916 10.4676 9.35281 10.4403C9.30464 10.4259 9.25646 10.413 9.20989 10.3986C9.13763 10.3777 9.06698 10.3552 8.99632 10.3327C8.93851 10.3151 8.8807 10.2958 8.82289 10.2765C8.76829 10.2589 8.71209 10.2412 8.65749 10.2219L8.54508 10.1834C8.50012 10.1673 8.45355 10.1513 8.40859 10.1352L8.31224 10.0999C8.24801 10.0774 8.18378 10.0533 8.12115 10.0292C8.08421 10.0148 8.04728 10.0019 8.01035 9.98748C7.96057 9.96821 7.91239 9.94894 7.86261 9.92967C7.81123 9.90879 7.75823 9.88792 7.70685 9.86704L7.60568 9.82529L7.48043 9.7739L7.38408 9.73376L7.28452 9.6904L7.1978 9.65186L7.11912 9.61653L7.03883 9.5796L6.95693 9.54106L6.85255 9.49288L6.74336 9.4415C6.70482 9.42223 6.66628 9.40456 6.62774 9.38529L6.52978 9.33712C4.80192 8.4748 3.24267 7.31218 1.92269 5.90227C1.88254 5.86052 1.8167 5.85731 1.77335 5.89746C1.75247 5.91673 1.73962 5.94563 1.73962 5.97454L1.74284 10.9413V11.3444C1.74284 11.5788 1.85845 11.7972 2.05276 11.9273C3.31654 12.772 4.80353 13.22 6.32424 13.2168Z"/>' +
  '<path fill="#133C9A" d="M14.8656 6.21539C13.8844 5.73525 12.7619 5.63248 11.7101 5.92795C11.6652 5.94079 11.6218 5.95364 11.5784 5.96649C11.5479 5.97612 11.5174 5.98576 11.4853 5.997C11.4243 6.01787 11.3633 6.04036 11.3039 6.06284C11.1963 6.10459 11.0919 6.15116 10.9875 6.20094C10.8783 6.25393 10.7707 6.31174 10.6663 6.37276C10.5588 6.43539 10.456 6.50283 10.3548 6.57509C10.2825 6.62648 10.2119 6.67947 10.1428 6.73407C10.0674 6.79509 9.99511 6.85611 9.92445 6.92195C9.88591 6.95728 9.84898 6.99261 9.81044 7.02954L9.61453 7.22224L9.47482 7.36034L9.32227 7.51129L9.17614 7.65581L9.02038 7.80997L8.83892 7.98982L8.70564 8.1215L8.66067 8.16485C8.6398 8.18573 8.61732 8.20821 8.59483 8.22909L8.56272 8.2612L8.51294 8.30777C8.49367 8.32544 8.476 8.34149 8.45673 8.35916C7.97338 8.80397 7.43383 9.18455 6.85413 9.49447L6.9585 9.54265L7.0404 9.58119L7.12069 9.61812L7.19938 9.65345L7.28609 9.69199L7.38565 9.73534L7.482 9.77549L7.60725 9.82688L7.70842 9.86863C7.75981 9.8895 7.8128 9.91038 7.86419 9.93125C7.91236 9.95052 7.96214 9.9698 8.01192 9.98907C8.04886 10.0035 8.08579 10.0164 8.12272 10.0308C8.18696 10.0549 8.25119 10.0774 8.31382 10.1015L8.41016 10.1368C8.45513 10.1529 8.50009 10.1689 8.54666 10.185L8.65907 10.2235C8.71366 10.2412 8.76826 10.2604 8.82447 10.2781C8.88228 10.2974 8.94008 10.315 8.99789 10.3343C9.06855 10.3568 9.14081 10.3777 9.21147 10.4002C9.25964 10.4146 9.30782 10.4291 9.35439 10.4419C9.45073 10.4692 9.54708 10.4965 9.64343 10.5222C9.67876 10.5318 9.71248 10.5399 9.74781 10.5495C9.81365 10.5656 9.87949 10.5784 9.94533 10.5912C10.0208 10.6041 10.0963 10.6153 10.1717 10.6234C10.2745 10.6346 10.3757 10.641 10.4769 10.6426C10.5684 10.6442 10.6599 10.641 10.7498 10.6346C10.8366 10.6282 10.9217 10.6185 11.0052 10.6057C11.1208 10.588 11.2364 10.5623 11.3504 10.5318C11.4259 10.511 11.5014 10.4869 11.5752 10.4596C11.6427 10.4355 11.7101 10.4082 11.776 10.3777C11.8514 10.344 11.9269 10.3054 11.9992 10.2653C12.0345 10.246 12.0698 10.2251 12.1052 10.2026C12.1405 10.1818 12.1726 10.1593 12.2047 10.1384C12.2561 10.1031 12.3075 10.0677 12.3573 10.0292C12.4006 9.99709 12.4424 9.96337 12.4825 9.92804C12.5548 9.86542 12.6254 9.79797 12.6929 9.72732C12.7266 9.69199 12.7587 9.65666 12.7908 9.61973C12.831 9.57316 12.8711 9.52498 12.9081 9.47681C12.9386 9.43827 12.9675 9.39812 12.9964 9.35637C13.0767 9.24075 13.1505 9.12032 13.2164 8.99506L13.2919 8.84572L13.9631 7.50807L13.9711 7.49202C14.1927 7.01348 14.4946 6.58312 14.8656 6.21539Z"/>' +
  "</svg>";

const HIVE =
  '<svg class="hd-logo" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 1.5 9 5.25v10.5l-9 5.25-9-5.25V6.75z"/><path d="m12 6 5 3v6l-5 3-5-3V9z" opacity=".45"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/></svg>';

export function mountDemo(host: HTMLElement, lang: Lang): HTMLElement {
  const t: DemoText = demoText[lang];
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  const member = (id: string) => t.memberList.find((item) => item.id === id)!;
  const me = t.memberList[0];
  const groups = t.feishu.rooms;
  /** 飞书群里的人：群同步进来的访客，不是 Hive 成员，不在线 */
  const groupPerson = (name: string): DemoMember => ({
    id: name,
    name,
    kind: "human",
    role: t.feishu.guest,
    color: t.feishu.colors[name] ?? "#8b8d98",
  });
  const roomInfo = (id: RoomId) =>
    t.rooms.find((item) => item.id === id) ?? groups.find((item) => item.id === id)!;
  /** 房间的成员：在线的是 Hive 成员；飞书房间里群消息出现过的人是访客，排在「离线」下面 */
  const people = (id: RoomId) => {
    const online = roomInfo(id).members.map(member);
    const group = groups.find((item) => item.id === id);
    const names = group
      ? [...(group.bot ? [group.bot] : []), ...group.chatter, group.ask].map((line) => line.who)
      : [];
    return { online, guests: [...new Set(names)].map(groupPerson) };
  };
  const onlineText = (id: RoomId) => t.online(roomInfo(id).members.length);

  // 虚拟时钟：演示不在视口里或页面切到后台时暂停，不白跑
  let visible = true;
  let now = 0;
  const jobs: { at: number; run: () => void }[] = [];
  const later = (ms: number, run: () => void) => jobs.push({ at: now + ms, run });
  window.setInterval(() => {
    if (!visible || document.hidden) return;
    now += 100;
    for (let index = 0; index < jobs.length;) {
      if (jobs[index].at <= now) jobs.splice(index, 1)[0].run();
      else index += 1;
    }
  }, 100);

  const board = t.board.map((group) => ({ slot: group.slot, items: [...group.items] }));

  // Agent 头像和客户端一样画运行时标识；同一个标识在页面上出现多次，渐变 id 每次换个后缀，免得引到别处那份
  let logoCount = 0;
  const avatar = (who: DemoMember) => {
    if (who.runtime) {
      const logo = agentLogos[who.runtime];
      logoCount += 1;
      return `<span class="hd-av is-agent" aria-hidden="true">${logo.svg.replaceAll(
        `hl-${logo.id}-`,
        `hl-${logo.id}-hd${logoCount}-`,
      )}</span>`;
    }
    return `<span class="hd-av" style="--c:${who.color}" aria-hidden="true">${esc([...who.name][0].toUpperCase())}</span>`;
  };

  const roomRow = (item: ReturnType<typeof roomInfo>) => {
    const { id, name } = item;
    const pinned = id === "api" || id === "web";
    return `<li><button type="button" data-room="${id}" aria-current="${id === "api"}"
      ${pinned || "chatter" in item ? "" : "disabled"}>
      <span># ${esc(name)}</span>
      ${pinned ? icon("pin") : ""}
      <small>${esc(onlineText(id))}</small>
      <em class="hd-room-task"></em>
      ${"unread" in item && item.unread ? `<i class="hd-unread" role="img" aria-label="${esc(t.feishu.unread)}"></i>` : ""}
    </button></li>`;
  };

  const root = el(`
    <div class="hd" role="region" aria-label="${esc(t.label)}">
      <div class="hd-app">
        <aside class="hd-side">
          <div class="hd-brand">${HIVE}<b>SuperHive</b><i class="hd-online"></i></div>
          <div class="hd-nav">
            <span class="hd-search">${icon("search")}${esc(t.search)}</span>
            <span>${icon("at")}${esc(t.mentions)}</span>
            <span>${icon("pulse")}${esc(t.tasks)}
              <em class="hd-count" data-busy-count aria-label="${esc(t.status.running)}"></em>
              <em class="hd-count is-warm" data-waiting-count aria-label="${esc(t.status.waiting)}"></em>
            </span>
          </div>
          <p class="hd-side-title">${esc(t.roomsTitle)}<em>${t.rooms.length + groups.length}</em>
            <span>${icon("plus")}${esc(t.newRoom)}</span>
          </p>
          <div class="hd-room-scroll">
            <ul class="hd-rooms">${t.rooms.map(roomRow).join("")}</ul>
            <div class="hd-group" role="group" aria-label="${esc(t.feishu.title)}">
              <button type="button" class="hd-group-head" aria-expanded="true" aria-label="${esc(t.feishu.label(groups.length, 0))}">
                <svg class="hd-i hd-chevron" viewBox="0 0 16 16" aria-hidden="true">${ICONS.chevron}</svg>${FEISHU}<span>${esc(t.feishu.title)}</span><em>${groups.length}</em>
                <i class="hd-group-unread" data-group-unread hidden></i>
              </button>
              <ul class="hd-rooms is-group">${groups.map(roomRow).join("")}</ul>
            </div>
          </div>
          <div class="hd-tools">
            <span>${icon("warn")}${esc(t.incidents)}<em>3</em></span>
            <span>${icon("clock")}${esc(t.schedules)}</span>
            <span>${icon("board")}${esc(t.progress)}</span>
            <span>${icon("chat")}IM</span>
            <span>${icon("plug")}${esc(t.connectors)}</span>
          </div>
          <div class="hd-me">${avatar(me)}<span><b>${esc(t.me)}</b><small>${esc(t.meNote)}</small></span></div>
        </aside>
        <section class="hd-chat">
          <header class="hd-head">
            <button type="button" class="hd-head-icon" data-toggle="side-left" aria-pressed="true" aria-label="${esc(t.head.rooms)}" title="${esc(t.head.rooms)}">${icon("panel")}</button>
            <b class="hd-room-name"># api</b><small class="hd-room-meta">${esc(onlineText("api"))} · main</small>
            <span class="hd-head-actions">
              <button type="button" class="hd-head-btn hd-3d-btn" data-studio3d aria-pressed="false">${icon("cube")}<span>${esc(t.head.studio3d)}</span></button>
              <button type="button" class="hd-head-btn" data-topic>${icon("plus")}<span>${esc(t.head.topic)}</span></button>
              <button type="button" class="hd-head-btn" data-sheet="artifacts" aria-pressed="false">${icon("box")}<span>${esc(t.head.artifacts)}</span><em>${t.artifacts.items.length}</em></button>
              <button type="button" class="hd-head-btn" data-sheet="code" aria-pressed="false">${icon("code")}<span>${esc(t.head.code)}</span><em>${t.code.changes.length}</em></button>
              <button type="button" class="hd-head-btn" data-terminal aria-pressed="false">${icon("terminal")}<span>${esc(t.terminal)}</span></button>
              <button type="button" class="hd-head-btn" data-share aria-pressed="false">${icon("share")}<span data-share-label>${esc(t.head.share)}</span></button>
              <button type="button" class="hd-head-icon" data-toggle="side-right" aria-pressed="true" aria-label="${esc(t.head.side)}" title="${esc(t.head.side)}">${icon("panelRight")}</button>
            </span>
          </header>
          <div class="hd-msgs" data-msgs="api" aria-live="polite"></div>
          <div class="hd-msgs" data-msgs="web" hidden aria-live="polite"></div>
          <div class="hd-share-bar" hidden>
            <span data-share-count></span>
            <button type="button" data-share-all>${esc(t.share.all)}</button>
            <button type="button" data-share-copy>${esc(t.share.copy)}</button>
            <button type="button" data-share-download>${esc(t.share.download)}</button>
            <button type="button" data-share-image>${esc(t.share.image)}</button>
            <small data-share-note role="status"></small>
            <button type="button" class="hd-share-exit" data-share>${esc(t.share.exit)}</button>
          </div>
          <form class="hd-composer">
            <div class="hd-menu" role="listbox" hidden></div>
            <input class="hd-input" type="text" maxlength="200" autocomplete="off" spellcheck="false"
              aria-label="${esc(t.composer)}" placeholder="${esc(t.composer)}" />
            <div class="hd-composer-bar">${icon("clip")}<span class="hd-composer-right">${icon("mic")}<button type="submit" class="hd-send" aria-label="${esc(t.send)}">${icon("up")}</button></span></div>
          </form>
          <div class="hd-term" hidden>
            <div class="hd-term-tabs"><span class="hd-term-tab"><small>1</small> zsh <em>api</em></span>
              <button type="button" class="hd-term-close" aria-label="${esc(t.terminal)}" data-terminal>${icon("close")}</button></div>
            <pre class="hd-term-out"></pre>
            <label class="hd-term-line"><span>❯</span><input type="text" maxlength="80" autocomplete="off" spellcheck="false" aria-label="${esc(t.terminal)}" /></label>
          </div>
        </section>
        <aside class="hd-right">
          <div class="hd-tabs" role="tablist">
            <button type="button" role="tab" aria-selected="true" data-tab="members">${icon("users")}<span>${esc(t.members)}</span><em data-member-count></em></button>
            <button type="button" role="tab" aria-selected="false" data-tab="progress">${icon("board")}<span>${esc(t.progress)}</span><em data-board-count></em></button>
          </div>
          <div class="hd-roster" data-pane="members">
            <ul class="hd-members"></ul>
            <div class="hd-totals"></div>
          </div>
          <div class="hd-board" data-pane="progress" hidden></div>
          <div class="hd-preview" hidden>
            <div class="hd-preview-head">${icon("file")}<span><b>${esc(t.web.file)}</b><small>${esc(t.web.size)}</small></span>
              <button type="button" aria-label="${esc(t.web.undock)}" title="${esc(t.web.undock)}" data-undock>${icon("popout")}</button>
              <button type="button" aria-label="${esc(t.web.close)}" title="${esc(t.web.close)}" data-close-preview>${icon("close")}</button></div>
            <article class="hd-preview-body"><h3>${esc(t.web.previewTitle)}</h3>${t.web.previewBody}</article>
          </div>
        </aside>
        <section class="hd-sheet" hidden aria-modal="false" role="dialog"></section>
      </div>
      <section class="hd-studio3d" hidden role="dialog" aria-modal="false" aria-label="${esc(t.head.studio3d)}">
        <header class="hd-studio3d-bar">
          <div class="hd-studio3d-title">${HIVE}<b data-studio3d-room># api</b><span>${esc(t.head.studio3d)}</span></div>
          <div class="hd-studio3d-controls">
            <span class="hd-seg" role="group">
              <button type="button" data-studio3d-mode="light" aria-pressed="false">${icon("sun")}${esc(t.studio3d.day)}</button>
              <button type="button" data-studio3d-mode="dark" aria-pressed="true">${icon("moon")}${esc(t.studio3d.night)}</button>
            </span>
            <button type="button" class="hd-3d-back" data-studio3d-close>${icon("chat")}<span>${esc(t.head.chatView)}</span></button>
          </div>
        </header>
        <div class="hd-studio3d-stage" data-studio3d-stage>
          <img class="hd-studio3d-img is-dark" src="${esc(host.dataset.hlStudio3dDark ?? "")}" alt="${esc(t.studio3d.altNight)}" />
          <img class="hd-studio3d-img is-light" src="${esc(host.dataset.hlStudio3dLight ?? "")}" alt="${esc(t.studio3d.altDay)}" />
          <p class="hd-studio3d-caption">${esc(t.studio3d.caption)}</p>
        </div>
      </section>
      <div class="hd-modal" hidden>
        <div class="hd-modal-box" role="dialog" aria-label="${esc(t.web.file)}">
          <header class="hd-modal-head">${icon("file")}<span><b>${esc(t.web.file)}</b><small>${esc(t.web.size)}</small></span>
            <span class="hd-seg" role="radiogroup">
              <button type="button" role="radio" aria-checked="true" data-view="preview">${esc(t.web.view)}</button>
              <button type="button" role="radio" aria-checked="false" data-view="raw">${esc(t.web.raw)}</button>
            </span>
            <span class="hd-modal-actions">
              <button type="button" class="hd-modal-text" data-download>${icon("download")}${esc(t.web.download)}</button>
              <button type="button" aria-label="${esc(t.web.dock)}" title="${esc(t.web.dock)}" data-dock>${icon("panelRight")}</button>
              <button type="button" aria-label="${esc(t.web.maximize)}" title="${esc(t.web.maximize)}" data-maximize>${icon("expand")}</button>
              <button type="button" aria-label="${esc(t.web.close)}" title="${esc(t.web.close)}" data-close-modal>${icon("close")}</button>
            </span>
          </header>
          <article class="hd-preview-body hd-modal-body" data-modal-preview><h3>${esc(t.web.previewTitle)}</h3>${t.web.previewBody}</article>
          <pre class="hd-code hd-modal-raw" data-modal-raw hidden>${esc(t.web.source)}</pre>
        </div>
      </div>
    </div>`);

  const q = <T extends HTMLElement = HTMLElement>(selector: string) =>
    root.querySelector<T>(selector)!;
  const lists: Record<RoomId, HTMLElement> = {
    api: q('[data-msgs="api"]'),
    web: q('[data-msgs="web"]'),
  };
  let room: RoomId = "api";

  const scrollDown = (list: HTMLElement) =>
    list.scrollTo({ top: list.scrollHeight, behavior: reduce.matches ? "auto" : "smooth" });

  // ---------- 引导光环：按顺序同时只亮一两处「下一步可以点这里」，用过一处再亮下一处 ----------
  // 光环是目标元素的子节点，贴着目标的边框画一圈（inset 往外 3px），角上一个实心圆点；
  // 跟着目标一起滚动、隐藏、倾斜，不用按区域单独算偏移。
  const ORDER = [
    "option",
    "studio3d",
    "stop",
    "composer",
    "room",
    "feishu",
    "file",
    "artifacts",
    "code",
    "terminal",
    "progress",
  ];
  const LIT = 2;
  const targets = new Map<string, HTMLElement>();
  const hints = new Map<string, HTMLElement>();
  const used = new Set<string>();
  let guideOn = false;
  const shown = (target: HTMLElement) =>
    target.isConnected &&
    target.getClientRects().length > 0 &&
    !(target as HTMLButtonElement).disabled;
  const unmark = (key: string, done = false) => {
    const ring = hints.get(key);
    hints.delete(key);
    if (!ring) return;
    const owner = ring.parentElement;
    if (done && !reduce.matches) {
      ring.classList.add("is-done");
      window.setTimeout(() => {
        ring.remove();
        if (!owner?.querySelector(":scope > .hd-dot")) owner?.classList.remove("hd-has-dot");
      }, 450);
    } else {
      ring.remove();
      if (!owner?.querySelector(":scope > .hd-dot")) owner?.classList.remove("hd-has-dot");
    }
  };
  const mark = (key: string, target: HTMLElement) => {
    const ring = el(
      `<span class="hd-dot" aria-hidden="true"><i class="hd-pip"></i><span class="hd-tip">${esc(t.tips[key])}</span></span>`,
    );
    // 圆角跟着目标走：往外扩 3px，圆角也加 3px
    const radius = parseFloat(getComputedStyle(target).borderTopLeftRadius) || 0;
    ring.style.setProperty("--r", `${radius + 3}px`);
    // 提示不能越过滚动区的上沿，靠上时往下弹。
    const bounds = target.closest(".hd-room-scroll") ?? root;
    const top = target.getBoundingClientRect().top - bounds.getBoundingClientRect().top;
    ring.classList.toggle("is-below", top < 80);
    target.classList.add("hd-has-dot");
    target.append(ring);
    hints.set(key, ring);
  };
  /** 重新挑当前该亮的那一两处：按 ORDER 取前 LIT 个没用过、看得见的目标 */
  const refresh = () => {
    if (!guideOn) return;
    const next = ORDER.filter((key) => {
      const target = targets.get(key);
      return !used.has(key) && target && shown(target);
    }).slice(0, LIT);
    for (const key of [...hints.keys()]) {
      const ring = hints.get(key)!;
      if (!next.includes(key) || ring.parentElement !== targets.get(key)) unmark(key);
    }
    for (const key of next) if (!hints.has(key)) mark(key, targets.get(key)!);
  };
  const hint = (key: string, target: HTMLElement | null) => {
    if (!target || used.has(key)) return;
    targets.set(key, target);
    refresh();
  };
  const use = (key: string) => {
    if (used.has(key)) return;
    used.add(key);
    unmark(key, true);
    // 等「用过」的光环收起来，再亮下一处，节奏上看得出先后
    later(reduce.matches ? 0 : 500, refresh);
  };

  // ---------- 成员、进展 ----------
  // 左侧按轮次计数，右侧按当前房间的成员分组。同一 Agent 可以在不同房间或同一间同时接到多条消息。
  const questionTask = {
    list: lists.api,
    agentId: "codex",
    preview: t.api.loginTask,
    waiting: true,
  };
  const tasks = new Set([questionTask]);
  const memberRow = (who: DemoMember, task?: typeof questionTask, off = false) => {
    const status = task?.waiting ? t.status.waiting : t.status.running;
    return `<li${off ? ' class="is-off"' : ""}>${avatar(who)}<span class="hd-member">
      <b><span>${esc(who.name)}</span>
        ${who.lead ? `<em class="hd-badge is-lead">${esc(t.lead)}</em>` : ""}
        ${who.local ? `<em class="hd-badge">${esc(t.local)}</em>` : ""}
      </b>
      ${
        task
          ? `<small class="hd-task${task.waiting ? " is-waiting" : ""}"><strong>${esc(status)}</strong>${esc(task.preview.replace(/^@\S+\s+/, ""))}</small>`
          : `<small>${esc(who.role)}</small>`
      }
    </span></li>`;
  };
  const memberHeading = (title: string, count: number) =>
    `<li class="hd-member-heading">${esc(title)}<em>${count}</em></li>`;
  const renderMembers = () => {
    const running = [...tasks].filter((task) => !task.waiting);
    q("[data-busy-count]").textContent = running.length ? String(running.length) : "";
    q("[data-waiting-count]").textContent = questionTask.waiting ? "1" : "";
    root.querySelectorAll<HTMLButtonElement>("[data-room]").forEach((button) => {
      const count = running.filter((task) => task.list === lists[button.dataset.room!]).length;
      button.querySelector(".hd-room-task")!.textContent = count ? String(count) : "";
    });

    const { online, guests } = people(room);
    const here = new Map<string, typeof questionTask>();
    for (const task of tasks) {
      if (task.list === lists[room] && !here.has(task.agentId)) here.set(task.agentId, task);
    }
    const active = online.filter((who) => here.has(who.id));
    const rest = online.filter((who) => !here.has(who.id));
    q(".hd-members").innerHTML =
      (active.length ? memberHeading(t.currentTasks, active.length) : "") +
      active.map((who) => memberRow(who, here.get(who.id))).join("") +
      (rest.length
        ? memberHeading(active.length ? t.otherMembers : t.onlineMembers, rest.length)
        : "") +
      rest.map((who) => memberRow(who)).join("") +
      (guests.length
        ? `<li class="hd-member-heading">${esc(t.offline(guests.length))}</li>${guests
            .map((who) => memberRow(who, undefined, true))
            .join("")}`
        : "");
    q("[data-member-count]").textContent = String(online.length);
    const agents = online.filter((who) => who.kind === "agent").length;
    q(".hd-totals").innerHTML = `
      <span>${icon("users")}${esc(t.human)} <b>${online.length - agents}</b></span>
      <span>${icon("plug")}${esc(t.agentTag)} <b>${agents}</b></span>`;
  };
  const renderBoard = () => {
    q("[data-pane=progress]").innerHTML = board
      .map(
        (group, index) =>
          `<section><h4>${icon(index ? "check" : "pulse")}${esc(group.slot)}<em>${group.items.length}</em></h4>${group.items
            .map(
              (item) =>
                `<div class="hd-card"><p>${esc(item.text)}</p><small>${avatar(member(item.who))}${esc(item.who)}<code>${esc(item.key)}</code></small></div>`,
            )
            .join("")}</section>`,
      )
      .join("");
    q("[data-board-count]").textContent = String(board[0].items.length);
  };

  // ---------- 消息 ----------
  let clock = 15 * 60 + 4;
  const stamp = () => {
    clock += 1;
    return `${Math.floor(clock / 60)}:${String(clock % 60).padStart(2, "0")}`;
  };

  /** via：飞书群消息名字后面的「来自飞书群」那一小段（已转义的 HTML） */
  const message = (list: HTMLElement, who: DemoMember, text: string, time = stamp(), via = "") => {
    const mine = who.id === me.id;
    const node = el(`<article class="hd-msg${mine ? " is-mine" : ""}">
      ${mine ? "" : avatar(who)}
      <div class="hd-msg-body">
        <p class="hd-msg-meta"><b>${esc(who.name)}</b>${who.kind === "agent" ? `<em>${esc(t.agentTag)}</em>` : ""}${via}<time>${time}</time></p>
        <div class="hd-bubble">${rich(text)}</div>
      </div></article>`);
    list.append(node);
    return node;
  };

  /** 消息下面那条状态：@谁 · 状态 · 详情 */
  const chip = (target: HTMLElement, agent: string, state: State) => {
    const node = el(
      `<p class="hd-chip"><i></i><span class="hd-at">@${esc(agent)}</span><span class="hd-chip-state"></span><span class="hd-chip-more">${esc(t.status.details)} ›</span></p>`,
    );
    target.querySelector(".hd-msg-body")!.append(node);
    const set = (next: State) => {
      node.dataset.state = next;
      node.querySelector(".hd-chip-state")!.textContent =
        next === "waiting"
          ? t.status.waiting
          : next === "running"
            ? t.status.running
            : next === "done"
              ? t.status.done
              : t.status.stopped;
    };
    set(state);
    return set;
  };

  /** 执行中的卡片：步骤一条条往下走，计时，带「停止」；做完换成回复 */
  const run = (
    list: HTMLElement,
    agentId: string,
    steps: string[],
    options: {
      reply: string;
      preview: string;
      stepMs: number;
      startAt?: number;
      onState?: (state: State) => void;
      onDone?: () => void;
    },
  ) => {
    const who = member(agentId);
    const task = { list, agentId, preview: options.preview, waiting: false };
    tasks.add(task);
    renderMembers();
    const node =
      el(`<article class="hd-msg hd-run">${avatar(who)}<div class="hd-msg-body"><div class="hd-run-card">
      <p class="hd-run-head"><b>${esc(who.name)}</b><span class="hd-run-state">${esc(t.status.running)}</span>
        <span class="hd-run-now"></span><time></time><button type="button" class="hd-stop">${esc(t.status.stop)}</button></p>
      <ol class="hd-steps"></ol></div></div></article>`);
    list.append(node);
    const current = node.querySelector<HTMLElement>(".hd-run-now")!;
    const time = node.querySelector<HTMLElement>("time")!;
    const trail = node.querySelector<HTMLElement>(".hd-steps")!;
    const stop = node.querySelector<HTMLButtonElement>(".hd-stop")!;
    let seconds = options.startAt ?? 3;
    let step = 0;
    let ended = false;
    time.textContent = t.elapsed(seconds);
    const tick = () => {
      if (ended) return;
      seconds += 1;
      time.textContent = t.elapsed(seconds);
      later(1000, tick);
    };
    later(1000, tick);
    const finish = (state: State) => {
      ended = true;
      tasks.delete(task);
      renderMembers();
      options.onState?.(state);
    };
    const advance = () => {
      if (ended) return;
      if (step < steps.length) {
        const line = steps[step];
        current.textContent = line;
        trail.append(el(`<li>${esc(line)}</li>`));
        while (trail.children.length > 3) trail.firstElementChild!.remove();
        step += 1;
        if (list === lists[room]) scrollDown(list);
        later(options.stepMs, advance);
        return;
      }
      finish("done");
      node.replaceWith(message(document.createElement("div"), who, options.reply));
      // replaceWith 之前 message 先挂在临时容器里，换回列表后再滚到底
      if (list === lists[room]) scrollDown(list);
      options.onDone?.();
    };
    advance();
    stop.addEventListener("click", () => {
      use("stop");
      stop.disabled = true;
      stop.textContent = t.status.stopping;
      later(700, () => {
        finish("stopped");
        node.classList.add("is-stopped");
        node.querySelector(".hd-run-state")!.textContent = t.status.stopped;
        current.textContent = t.api.stoppedNote;
        stop.remove();
        time.remove();
      });
    });
    return { node, stop };
  };

  // ---------- #api ----------
  const shop = lists.api;
  const ask = message(shop, me, t.api.ask, "15:02");
  const setAsk = chip(ask, "codex", "waiting");
  const question =
    el(`<article class="hd-msg">${avatar(member("codex"))}<div class="hd-msg-body hd-question">
      <p class="hd-msg-meta"><b>codex</b><small class="hd-options-note">${esc(t.api.waiting)}</small><time>15:03</time></p>
      <div class="hd-bubble">${rich(t.api.question)}</div>
      <div class="hd-options" role="group"><small>${esc(t.api.single)}</small><div class="hd-choices">
        ${t.api.options
          .map(
            (option, index) =>
              `<button type="button" data-option="${index}"><b>${"ABC"[index]}</b>${esc(option)}</button>`,
          )
          .join("")}
      </div></div></div></article>`);
  shop.append(question);
  const zhou = message(shop, member("zhou"), t.api.zhou, "15:04");
  const setZhou = chip(zhou, "claude-2", "running");
  const first = run(shop, "claude-2", t.api.claude2Steps, {
    preview: t.api.ciTask,
    reply: t.api.claude2Reply,
    stepMs: 4200,
    startAt: 36 * 60 + 12,
    onState: setZhou,
  });

  const choices = [...question.querySelectorAll<HTMLButtonElement>("[data-option]")];
  choices.forEach((button) =>
    button.addEventListener("click", () => {
      use("option");
      choices.forEach((item) => {
        item.disabled = true;
        item.classList.toggle("is-picked", item === button);
      });
      question.querySelector(".hd-options-note")!.textContent =
        `${t.api.answered} · ${"ABC"[Number(button.dataset.option)]}`;
      setAsk("running");
      questionTask.waiting = false;
      renderMembers();
      later(600, () => {
        tasks.delete(questionTask);
        const codex = run(shop, "codex", t.api.codexSteps, {
          preview: t.api.loginTask,
          reply: t.api.codexReply,
          stepMs: 1500,
          onState: setAsk,
          onDone: () => {
            board[0].items = board[0].items.filter((item) => item.key !== t.boardDone.key);
            board[1].items.unshift(t.boardDone);
            renderBoard();
          },
        });
        if (!used.has("stop") && !first.node.isConnected) hint("stop", codex.stop);
      });
    }),
  );

  // ---------- #web ----------
  const design = lists.web;
  const designAsk = message(design, me, t.web.ask, "15:20");
  chip(designAsk, "claude", "done");
  const delivered = message(design, member("claude"), t.web.reply, "15:28");
  const file = el<HTMLButtonElement>(
    `<button type="button" class="hd-file">${icon("file")}<span><b>${esc(t.web.file)}</b><small>${esc(t.web.fileMeta)}</small></span></button>`,
  );
  delivered.querySelector(".hd-msg-body")!.append(file);

  // ---------- 飞书组里的房间：群闲聊折成一行，有人 @ Agent，Agent 回复 ----------
  // 和客户端一样：@ 了机器人的写「来自飞书」，没 @ 的写「来自飞书群」，群里别的机器人再标「机器人」
  const via = (group: boolean, bot = false) =>
    `<span class="hd-via">${esc(group ? t.feishu.viaGroup : t.feishu.via)}${
      bot ? `<b>${esc(t.feishu.bot)}</b>` : ""
    }</span>`;
  const fold = (list: HTMLElement, lines: (typeof groups)[number]["chatter"]) => {
    const names = [...new Set(lines.map((line) => line.who))];
    const box = el(`<div class="hd-fold">
      <button type="button" class="hd-fold-row" aria-expanded="false">${icon("chat")}<b>${esc(
        t.feishu.fold(lines.length),
      )}</b><span>· ${esc(t.feishu.people(names.slice(0, 2), names.length))}</span><span>· ${
        lines[0].time
      }–${lines.at(-1)!.time}</span><em>${esc(t.feishu.expand)}</em></button>
      <div class="hd-fold-body" hidden></div></div>`);
    const row = box.querySelector<HTMLButtonElement>(".hd-fold-row")!;
    const body = box.querySelector<HTMLElement>(".hd-fold-body")!;
    lines.forEach((line) => message(body, groupPerson(line.who), line.text, line.time, via(true)));
    row.addEventListener("click", () => {
      const open = body.hidden;
      body.hidden = !open;
      row.setAttribute("aria-expanded", String(open));
      row.querySelector("em")!.textContent = open ? t.feishu.collapse : t.feishu.expand;
    });
    list.append(box);
  };
  // 每间一个消息列表，和 #api、#web 的并排放在分享条前面，切房间时只显示当前这间
  for (const group of groups) {
    const list = el(
      `<div class="hd-msgs" data-msgs="${group.id}" hidden aria-live="polite"></div>`,
    );
    q(".hd-share-bar").before(list);
    lists[group.id] = list;
    if (group.bot)
      message(list, groupPerson(group.bot.who), group.bot.text, group.bot.time, via(true, true));
    fold(list, group.chatter);
    const ask = message(
      list,
      groupPerson(group.ask.who),
      group.ask.text,
      group.ask.time,
      via(false),
    );
    chip(ask, member(group.agent).name, "done");
    message(list, member(group.agent), group.reply, group.replyTime);
  }

  const preview = q(".hd-preview");
  const setPreview = (open: boolean) => {
    preview.hidden = !open;
    q(".hd-tabs").hidden = open;
    root.querySelectorAll<HTMLElement>("[data-pane]").forEach((pane) => {
      pane.hidden = open || pane.dataset.pane !== q('[role=tab][aria-selected="true"]').dataset.tab;
    });
  };
  // 点文件默认打开大弹窗（和客户端一样）；弹窗里点「在右侧栏打开」停到右栏，之后再点文件直接停右栏，
  // 在右栏点「放大成弹窗」改回来
  const modal = q(".hd-modal");
  const modalBox = q(".hd-modal-box");
  let preferDock = false;
  const setModal = (open: boolean) => {
    modal.hidden = !open;
    if (open) q<HTMLButtonElement>("[data-close-modal]").focus({ preventScroll: true });
  };
  const setView = (view: string) => {
    root
      .querySelectorAll<HTMLButtonElement>("[data-view]")
      .forEach((button) =>
        button.setAttribute("aria-checked", String(button.dataset.view === view)),
      );
    q("[data-modal-preview]").hidden = view !== "preview";
    q("[data-modal-raw]").hidden = view !== "raw";
  };
  file.addEventListener("click", () => {
    use("file");
    if (preferDock) setPreview(true);
    else setModal(true);
  });
  q("[data-close-preview]").addEventListener("click", () => setPreview(false));
  q("[data-undock]").addEventListener("click", () => {
    preferDock = false;
    setPreview(false);
    setModal(true);
  });
  q("[data-dock]").addEventListener("click", () => {
    preferDock = true;
    setModal(false);
    if (app.classList.contains("no-side-right"))
      q<HTMLButtonElement>('[data-toggle="side-right"]').click();
    setPreview(true);
  });
  root
    .querySelectorAll<HTMLButtonElement>("[data-view]")
    .forEach((button) => button.addEventListener("click", () => setView(button.dataset.view!)));
  q("[data-maximize]").addEventListener("click", (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    const big = modalBox.classList.toggle("is-max");
    button.innerHTML = icon(big ? "shrink" : "expand");
    button.title = big ? t.web.restore : t.web.maximize;
    button.setAttribute("aria-label", button.title);
  });
  q("[data-download]").addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([t.web.source], { type: "text/markdown" }));
    Object.assign(document.createElement("a"), { href: url, download: t.web.file }).click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  q("[data-close-modal]").addEventListener("click", () => setModal(false));
  modal.addEventListener("click", (event) => {
    if (event.target === modal) setModal(false);
  });

  // 窗口标题栏（在演示外面，页面里那条）跟着当前房间走
  const windowTitle = host.closest("[data-hl-window]")?.querySelector(".hl-window-title");
  const setTitle = () => {
    if (windowTitle) windowTitle.textContent = `SuperHive · #${roomInfo(room).name}`;
  };

  // ---------- 侧栏「飞书」组：能折叠，折起来只留当前打开的那一间，藏起来的有未读就在组头标个数 ----------
  const groupBox = q(".hd-group");
  const groupHead = q<HTMLButtonElement>(".hd-group-head");
  const groupUnread = q("[data-group-unread]");
  let groupCollapsed = false;
  const drawGroup = () => {
    groupBox.classList.toggle("is-collapsed", groupCollapsed);
    groupHead.setAttribute("aria-expanded", String(!groupCollapsed));
    let hiddenUnread = 0;
    groupBox.querySelectorAll<HTMLButtonElement>("[data-room]").forEach((button) => {
      const hide = groupCollapsed && button.dataset.room !== room;
      button.closest("li")!.hidden = hide;
      if (hide && button.querySelector(".hd-unread")) hiddenUnread += 1;
    });
    groupUnread.hidden = !hiddenUnread;
    groupUnread.textContent = String(hiddenUnread);
    groupHead.setAttribute("aria-label", t.feishu.label(groups.length, hiddenUnread));
  };
  groupHead.addEventListener("click", () => {
    groupCollapsed = !groupCollapsed;
    drawGroup();
    refresh();
  });

  // ---------- 切房间 ----------
  const switchRoom = (next: RoomId) => {
    if (next !== room) {
      // 进展页签或文件预览打开时，隐藏的名单无法设置 scrollTop。仅切房时换空列表，避免沿用上一间的滚动位置。
      const roster = q(".hd-members");
      roster.replaceWith(roster.cloneNode(false));
    }
    room = next;
    root
      .querySelectorAll<HTMLButtonElement>("[data-room]")
      .forEach((button) =>
        button.setAttribute("aria-current", String(button.dataset.room === next)),
      );
    (Object.keys(lists) as RoomId[]).forEach((id) => (lists[id].hidden = id !== next));
    const info = roomInfo(next);
    q(".hd-room-name").textContent = `# ${info.name}`;
    setTitle();
    // 飞书组里的房间不写分支：演示里它们没有工作区
    q(".hd-room-meta").textContent = groups.some((group) => group.id === next)
      ? onlineText(next)
      : `${onlineText(next)} · main`;
    // 点开就算看过了：去掉房间名右边的未读点
    root.querySelector(`[data-room="${next}"] .hd-unread`)?.remove();
    drawGroup();
    renderMembers();
    if (next !== "web") setPreview(false);
    if (sharing) setSharing(false);
    lists[next].scrollTop = lists[next].scrollHeight;
    refresh();
  };
  root.querySelectorAll<HTMLButtonElement>("[data-room]").forEach((button) =>
    button.addEventListener("click", () => {
      if (button.dataset.room === "web") use("room");
      if (button.closest(".hd-group")) use("feishu");
      switchRoom(button.dataset.room as RoomId);
    }),
  );

  // ---------- 右侧标签 ----------
  const tabs = [...root.querySelectorAll<HTMLButtonElement>("[data-tab]")];
  tabs.forEach((tab) =>
    tab.addEventListener("click", () => {
      if (tab.dataset.tab === "progress") use("progress");
      tabs.forEach((item) => item.setAttribute("aria-selected", String(item === tab)));
      root
        .querySelectorAll<HTMLElement>("[data-pane]")
        .forEach((pane) => (pane.hidden = pane.dataset.pane !== tab.dataset.tab));
    }),
  );

  // ---------- 输入框：@ 选成员、发消息 ----------
  const form = q<HTMLFormElement>(".hd-composer");
  const input = q<HTMLInputElement>(".hd-input");
  const menu = q(".hd-menu");
  let picks: DemoMember[] = [];
  let active = 0;
  const closeMenu = () => {
    menu.hidden = true;
    picks = [];
  };
  const drawMenu = () => {
    menu.innerHTML = picks.length
      ? picks
          .map(
            (
              who,
              index,
            ) => `<button type="button" role="option" aria-selected="${index === active}" data-pick="${index}">
              ${avatar(who)}<b>${esc(who.name)}</b><small>${esc(who.role)}</small></button>`,
          )
          .join("")
      : `<p>${esc(t.noMatch)}</p>`;
  };
  const pick = (who: DemoMember) => {
    input.value = input.value.replace(/@([^\s@]*)$/, `@${who.name} `);
    closeMenu();
    input.focus();
  };
  input.addEventListener("focus", () => use("composer"));
  input.addEventListener("input", () => {
    const match = /@([^\s@]*)$/.exec(input.value);
    if (!match) return closeMenu();
    const word = match[1].toLowerCase();
    // 只列当前房间里的人（飞书房间连群里的访客一起）
    const { online, guests } = people(room);
    picks = [...online, ...guests]
      .filter((who) => who.id !== me.id && who.name.toLowerCase().includes(word))
      .slice(0, 6);
    active = 0;
    menu.hidden = false;
    drawMenu();
  });
  input.addEventListener("keydown", (event) => {
    if (menu.hidden || !picks.length) {
      if (event.key === "Escape") closeMenu();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      active = (active + (event.key === "ArrowDown" ? 1 : picks.length - 1)) % picks.length;
      drawMenu();
    } else if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      pick(picks[active]);
    } else if (event.key === "Escape") closeMenu();
  });
  menu.addEventListener("mousedown", (event) => {
    const button = (event.target as Element).closest<HTMLElement>("[data-pick]");
    if (!button) return;
    event.preventDefault();
    pick(picks[Number(button.dataset.pick)]);
  });
  input.addEventListener("blur", () => window.setTimeout(closeMenu, 100));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    closeMenu();
    const list = lists[room];
    message(list, me, text);
    // 第一个 @ 到的、在这间里的 Agent 回话；没 @ 人时交给这间的主 Agent（没有就是第一个 Agent）；只 @ 了人就没人回
    const { online, guests } = people(room);
    const inRoom = [...online, ...guests];
    const mentioned = [...text.matchAll(/@([\w一-龥-]+)/g)].map((match) =>
      inRoom.find((who) => who.name === match[1]),
    );
    const agent =
      mentioned.find((who) => who?.kind === "agent") ??
      (mentioned.some(Boolean)
        ? undefined
        : (online.find((who) => who.lead) ?? online.find((who) => who.kind === "agent")));
    scrollDown(list);
    if (!agent) return;
    later(500, () =>
      run(list, agent.id, t.chat.steps, {
        reply: t.chat.reply(agent.name),
        preview: text,
        stepMs: 1100,
      }),
    );
  });

  // ---------- 终端 ----------
  const term = q(".hd-term");
  const out = q(".hd-term-out");
  const termInput = q<HTMLInputElement>(".hd-term-line input");
  const termButton = q(".hd-head [data-terminal]");
  out.textContent = `${t.term.hint}\n`;
  const print = (text: string) => {
    out.textContent += `${text}\n`;
    out.scrollTop = out.scrollHeight;
  };
  root.querySelectorAll<HTMLButtonElement>("[data-terminal]").forEach((button) =>
    button.addEventListener("click", () => {
      use("terminal");
      const open = term.hidden;
      term.hidden = !open;
      termButton.setAttribute("aria-pressed", String(open));
      if (open) termInput.focus({ preventScroll: true });
    }),
  );
  let printing = false;
  termInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || printing) return;
    const command = termInput.value.trim();
    termInput.value = "";
    print(`❯ ${command}`);
    if (!command) return;
    if (command === "clear") {
      out.textContent = "";
      return;
    }
    if (/^ls\b/.test(command)) return print(t.term.ls);
    if (/^git\b/.test(command)) return print(t.term.git);
    if (/test|vitest/.test(command)) {
      printing = true;
      t.term.test.forEach((line, index) =>
        later(index * 160, () => {
          print(line);
          if (index === t.term.test.length - 1) printing = false;
        }),
      );
      return;
    }
    print(t.term.unknown(command.slice(0, 40)));
  });

  // ---------- 顶栏：收起两侧、新话题 ----------
  const app = q(".hd-app");
  root.querySelectorAll<HTMLButtonElement>("[data-toggle]").forEach((button) =>
    button.addEventListener("click", () => {
      const side = button.dataset.toggle!;
      const hidden = app.classList.toggle(`no-${side}`);
      button.setAttribute("aria-pressed", String(!hidden));
    }),
  );
  q("[data-topic]").addEventListener("click", () => {
    const list = lists[room];
    if (list.lastElementChild?.classList.contains("hd-topic")) return;
    list.append(
      el(
        `<div class="hd-topic" role="separator"><span>${esc(t.topic.title)} · ${stamp()}</span><small>${esc(t.topic.note)}</small></div>`,
      ),
    );
    scrollDown(list);
  });

  // ---------- 产物、代码：盖在对话和右栏上的大面板 ----------
  const sheet = q(".hd-sheet");
  let sheetKind = "";
  const sheetButtons = [...root.querySelectorAll<HTMLButtonElement>("[data-sheet]")];
  const closeSheet = () => {
    sheet.hidden = true;
    sheetKind = "";
    sheetButtons.forEach((button) => button.setAttribute("aria-pressed", "false"));
  };
  const sheetHead = (kind: "box" | "code", title: string, extra = "") =>
    `<header class="hd-sheet-head">${icon(kind)}<b>${esc(title)}</b>${extra}
      <button type="button" class="hd-sheet-close" aria-label="${esc(t.web.close)}" data-close-sheet>${icon("close")}</button></header>`;

  const fakeShot = (art: "before" | "after") =>
    `<div class="hd-shot is-${art}" aria-hidden="true"><i></i><b></b><span></span><span></span><span></span><em>${esc(
      art === "before" ? t.artifacts.badge.before : t.artifacts.badge.after,
    )}</em></div>`;

  const renderArtifacts = (filter = "all", open = -1) => {
    const items = t.artifacts.items;
    const count = (kind: string) =>
      items.filter((item) => kind === "all" || item.kind === kind).length;
    const nav = (["all", "images", "files"] as const)
      .map((key) => {
        const kind = key === "images" ? "image" : key === "files" ? "file" : "all";
        return `<button type="button" data-filter="${kind}" aria-current="${filter === kind}">${esc(t.artifacts[key])}<em>${count(kind)}</em></button>`;
      })
      .join("");
    let main: string;
    if (open >= 0) {
      const item = items[open];
      const body =
        item.kind === "image"
          ? `${fakeShot(item.art!)}<p class="hd-muted">${esc(t.artifacts.imageNote)}</p>`
          : item.name.endsWith(".md")
            ? `<article class="hd-preview-body"><h3>${esc(t.web.previewTitle)}</h3>${t.web.previewBody}</article>`
            : `<pre class="hd-code">${esc(t.term.test.join("\n"))}</pre>`;
      main = `<div class="hd-art-open"><button type="button" class="hd-link" data-art-back>${icon("back")}${esc(t.artifacts.back)}</button>
        <p><b>${esc(item.name)}</b> <small>${esc(item.meta)}</small></p>${body}</div>`;
    } else {
      main = `<div class="hd-art-grid">${items
        .map((item, index) =>
          filter !== "all" && item.kind !== filter
            ? ""
            : `<button type="button" class="hd-art" data-art="${index}">${
                item.kind === "image"
                  ? fakeShot(item.art!)
                  : `<span class="hd-art-file">${icon("file")}<small>${esc(item.name.split(".").pop()!.toUpperCase())}</small></span>`
              }<b>${esc(item.name)}</b><small>${esc(item.meta)}</small></button>`,
        )
        .join("")}</div>`;
    }
    sheet.innerHTML = `${sheetHead("box", t.artifacts.title)}<div class="hd-sheet-body">
      <nav class="hd-sheet-nav"><span class="hd-fake-input">${esc(t.artifacts.search)}</span><small>${esc(t.artifacts.kinds)}</small>${nav}</nav>
      <div class="hd-sheet-main">${main}</div></div>`;
    sheet
      .querySelectorAll<HTMLButtonElement>("[data-filter]")
      .forEach((button) =>
        button.addEventListener("click", () => renderArtifacts(button.dataset.filter)),
      );
    sheet
      .querySelectorAll<HTMLButtonElement>("[data-art]")
      .forEach((button) =>
        button.addEventListener("click", () => renderArtifacts(filter, Number(button.dataset.art))),
      );
    sheet
      .querySelector("[data-art-back]")
      ?.addEventListener("click", () => renderArtifacts(filter));
  };

  const diffLine = (line: string) => {
    const kind = line.startsWith("@@")
      ? "hunk"
      : line.startsWith("+")
        ? "add"
        : line.startsWith("-")
          ? "del"
          : "";
    return `<span class="hd-diff-line ${kind}">${esc(line)}</span>`;
  };
  const renderCode = (tab = 0, pick = 0) => {
    const c = t.code;
    const tabs = c.tabs
      .map(
        (label, index) =>
          `<button type="button" data-code-tab="${index}" aria-selected="${index === tab}">${esc(label)}</button>`,
      )
      .join("");
    let side = "";
    let main = "";
    if (tab === 0) {
      side = `<p class="hd-muted">${esc(c.against)} · ${esc(c.summary)}</p>${c.changes
        .map(
          (
            file,
            index,
          ) => `<button type="button" class="hd-file-row" data-pick="${index}" aria-current="${index === pick}">
            <em class="is-${file.flag}">${file.flag}</em>${esc(file.path.split("/").pop()!)}<small>${esc(file.dir)}</small>
            <span><i class="is-add">+${file.add}</i>${file.del ? `<i class="is-del">-${file.del}</i>` : ""}</span></button>`,
        )
        .join("")}`;
      const file = c.changes[pick];
      main = `<p class="hd-code-path">${esc(file.path)}</p><pre class="hd-code">${file.diff.map(diffLine).join("")}</pre>`;
    } else if (tab === 1) {
      side = c.tree
        .map(
          (entry, index) =>
            `<button type="button" class="hd-file-row is-tree" style="--depth:${entry.depth}" ${
              entry.dir ? "disabled" : `data-pick="${index}" aria-current="${index === pick}"`
            }>${icon(entry.dir ? "folder" : "file")}${esc(entry.path)}</button>`,
        )
        .join("");
      const entry = c.tree[pick];
      main = entry?.body
        ? `<p class="hd-code-path">${esc(entry.path)}</p><pre class="hd-code">${esc(entry.body)}</pre>`
        : `<p class="hd-muted hd-pick">${esc(c.pick)}</p>`;
    } else {
      main = `<ol class="hd-commits">${c.commits
        .map(
          (commit) =>
            `<li><code>${commit.hash}</code><span>${esc(commit.text)}</span><small>${esc(commit.who)} · ${esc(commit.when)}</small></li>`,
        )
        .join("")}</ol>`;
    }
    sheet.innerHTML = `${sheetHead("code", c.title, `<small>api</small>`)}
      <div class="hd-code-bar"><span class="hd-seg">${tabs}</span><span class="hd-branch">${esc(c.branch)}</span></div>
      <div class="hd-sheet-body${tab === 2 ? " is-wide" : ""}">${tab === 2 ? "" : `<nav class="hd-sheet-nav is-files">${side}</nav>`}
      <div class="hd-sheet-main">${main}</div></div>`;
    sheet.querySelectorAll<HTMLButtonElement>("[data-code-tab]").forEach((button) =>
      button.addEventListener("click", () => {
        const next = Number(button.dataset.codeTab);
        renderCode(next, next === 1 ? 2 : 0);
      }),
    );
    sheet
      .querySelectorAll<HTMLButtonElement>("[data-pick]")
      .forEach((button) =>
        button.addEventListener("click", () => renderCode(tab, Number(button.dataset.pick))),
      );
  };

  sheetButtons.forEach((button) =>
    button.addEventListener("click", () => {
      const kind = button.dataset.sheet!;
      use(kind);
      if (sheetKind === kind) return closeSheet();
      sheetKind = kind;
      if (kind === "artifacts") renderArtifacts();
      else renderCode();
      sheet.hidden = false;
      sheetButtons.forEach((item) => item.setAttribute("aria-pressed", String(item === button)));
    }),
  );
  sheet.addEventListener("click", (event) => {
    if ((event.target as Element).closest("[data-close-sheet]")) closeSheet();
  });
  // ---------- 3D 房间视图切换 ----------
  const studio3dPanel = q(".hd-studio3d");
  const studio3dStage = q("[data-studio3d-stage]");
  const studio3dBtn = q<HTMLButtonElement>("[data-studio3d]");
  const studio3dClose = q<HTMLButtonElement>("[data-studio3d-close]");
  const studio3dModes = [...root.querySelectorAll<HTMLButtonElement>("[data-studio3d-mode]")];
  const studio3dFocusables = () =>
    [...studio3dPanel.querySelectorAll<HTMLElement>("button:not([disabled])")].filter(
      (item) => item.offsetParent !== null,
    );
  const syncStudio3dMode = (mode: "light" | "dark") => {
    studio3dStage.dataset.mode = mode;
    studio3dModes.forEach((btn) =>
      btn.setAttribute("aria-pressed", String(btn.dataset.studio3dMode === mode)),
    );
  };
  const onStudio3dKeyDown = (event: KeyboardEvent) => {
    if (studio3dPanel.hidden) return;
    if (!modal.hidden || document.querySelector("dialog[open]")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setStudio3d(false, true);
      return;
    }
    if (event.key === "Tab") {
      const items = studio3dFocusables();
      if (!items.length) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      if (!active || !studio3dPanel.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus({ preventScroll: true });
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus({ preventScroll: true });
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    }
  };
  const onStudio3dOutsidePointer = (event: PointerEvent) => {
    if (studio3dPanel.hidden) return;
    const target = event.target as HTMLElement | null;
    if (!target || studio3dPanel.contains(target) || target.closest("dialog[open]")) return;
    const interactive = target.closest(
      "a, button, input, select, textarea, summary, [tabindex]:not([tabindex='-1'])",
    );
    if (!interactive) event.preventDefault();
    setStudio3d(false, !interactive);
  };
  const setStudio3d = (open: boolean, restoreFocus = true) => {
    if (open && !sheet.hidden) closeSheet();
    studio3dPanel.hidden = !open;
    app.inert = open;
    studio3dBtn.setAttribute("aria-pressed", String(open));
    if (open) {
      q("[data-studio3d-room]").textContent = `# ${roomInfo(room).name}`;
      syncStudio3dMode(document.documentElement.dataset.theme === "light" ? "light" : "dark");
      document.addEventListener("keydown", onStudio3dKeyDown);
      document.addEventListener("pointerdown", onStudio3dOutsidePointer, true);
      studio3dClose.focus({ preventScroll: true });
    } else {
      document.removeEventListener("keydown", onStudio3dKeyDown);
      document.removeEventListener("pointerdown", onStudio3dOutsidePointer, true);
      if (restoreFocus) studio3dBtn.focus({ preventScroll: true });
    }
  };
  studio3dBtn.addEventListener("click", () => {
    use("studio3d");
    setStudio3d(studio3dPanel.hidden);
  });
  studio3dClose.addEventListener("click", () => setStudio3d(false));
  studio3dModes.forEach((btn) =>
    btn.addEventListener("click", () =>
      syncStudio3dMode(btn.dataset.studio3dMode === "light" ? "light" : "dark"),
    ),
  );

  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!modal.hidden) setModal(false);
    else if (!sheet.hidden) closeSheet();
  });

  // ---------- 分享：点选消息，复制成 Markdown 或下载 ----------
  const shareBar = q(".hd-share-bar");
  const shareNote = q("[data-share-note]");
  let sharing = false;
  const picked = () => [...lists[room].querySelectorAll<HTMLElement>(".hd-msg.is-picked")];
  const updateShare = () => {
    q("[data-share-count]").textContent = t.share.selected(picked().length);
  };
  const setSharing = (on: boolean) => {
    sharing = on;
    root.classList.toggle("is-sharing", on);
    shareBar.hidden = !on;
    form.hidden = on;
    q("[data-share-label]").textContent = on ? t.head.cancel : t.head.share;
    q(".hd-head [data-share]").setAttribute("aria-pressed", String(on));
    if (!on)
      root
        .querySelectorAll(".hd-msg.is-picked")
        .forEach((node) => node.classList.remove("is-picked"));
    shareNote.textContent = "";
    updateShare();
  };
  root.querySelectorAll<HTMLButtonElement>("[data-share]").forEach((button) =>
    button.addEventListener("click", () => {
      use("share");
      setSharing(!sharing);
    }),
  );
  (Object.values(lists) as HTMLElement[]).forEach((list) =>
    list.addEventListener(
      "click",
      (event) => {
        if (!sharing) return;
        const node = (event.target as Element).closest<HTMLElement>(".hd-msg:not(.hd-run)");
        if (!node) return;
        event.preventDefault();
        event.stopPropagation();
        node.classList.toggle("is-picked");
        updateShare();
      },
      true,
    ),
  );
  const markdown = () =>
    picked()
      .map((node) => {
        const name = node.querySelector(".hd-msg-meta b")?.textContent ?? "";
        const time = node.querySelector(".hd-msg-meta time")?.textContent ?? "";
        const text = node.querySelector(".hd-bubble")?.textContent ?? "";
        return `**${name}** ${time}\n\n${text}`;
      })
      .join("\n\n---\n\n");
  const note = (text: string) => {
    shareNote.textContent = text;
  };
  q("[data-share-all]").addEventListener("click", () => {
    // 只选看得见的：折起来的群闲聊不算
    lists[room].querySelectorAll(".hd-msg:not(.hd-run)").forEach((node) => {
      if (!node.closest(".hd-fold-body[hidden]")) node.classList.add("is-picked");
    });
    updateShare();
  });
  q("[data-share-copy]").addEventListener("click", () => {
    if (!picked().length) return note(t.share.empty);
    navigator.clipboard?.writeText(`# ${roomInfo(room).name}\n\n${markdown()}\n`).then(
      () => note(t.share.copied),
      () => note(t.share.empty),
    );
  });
  q("[data-share-download]").addEventListener("click", () => {
    if (!picked().length) return note(t.share.empty);
    const url = URL.createObjectURL(
      new Blob([`# ${roomInfo(room).name}\n\n${markdown()}\n`], { type: "text/markdown" }),
    );
    const link = Object.assign(document.createElement("a"), {
      href: url,
      download: `superhive-${room}.md`,
    });
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    note(t.share.downloaded);
  });
  q("[data-share-image]").addEventListener("click", () => note(t.share.imageNote));

  // ---------- 挂上 ----------
  setTitle();
  renderMembers();
  renderBoard();
  host.append(root);
  shop.scrollTop = shop.scrollHeight;
  hint("option", question.querySelector<HTMLElement>(".hd-choices"));
  hint("studio3d", studio3dBtn);
  hint("stop", first.stop);
  hint("composer", form);
  hint("terminal", termButton);
  hint("artifacts", q('[data-sheet="artifacts"]'));
  hint("code", q('[data-sheet="code"]'));
  hint("progress", tabs[1]);
  hint("room", root.querySelector('[data-room="web"]'));
  // 飞书组里亮第一间有未读的
  hint("feishu", groupBox.querySelector<HTMLElement>(".hd-unread")?.closest("button") ?? null);
  hint("file", file);
  // 演示进入视口一会儿再亮第一组（虚拟时钟只在看得见时走）；之后每秒对一次，
  // 目标被切走、收起、滚没了就换下一处
  later(reduce.matches ? 0 : 1200, () => {
    guideOn = true;
    refresh();
    const tick = () => {
      refresh();
      later(1000, tick);
    };
    later(1000, tick);
  });

  // 滚轮：没点过演示时，滚轮一律交给页面，鼠标路过不会被对话流卡住；点过之后里面的列表才吃滚轮，
  // 滚到头了照常接着滚页面（CSS 里没有 overscroll-behavior: contain）。演示滚出视口后恢复成交给页面
  let engaged = false;
  root.addEventListener("pointerdown", () => (engaged = true));
  root.addEventListener(
    "wheel",
    (event) => {
      if (engaged || event.ctrlKey) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
      window.scrollBy({ top: event.deltaY * unit, left: 0, behavior: "instant" as ScrollBehavior });
    },
    { passive: false },
  );
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (!visible) engaged = false;
  }).observe(root);
  requestAnimationFrame(() => root.classList.add("is-on"));
  return root;
}
