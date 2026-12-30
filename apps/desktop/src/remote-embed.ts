/**
 * 别人的房间在主窗口里打开：每个服务器一个 WebContentsView 挂在主窗口里，摆在本机页面右边留出的那块上
 * （左侧栏还是本机的，方便来回切）。这里只放纯函数，方便单测；和 Electron 打交道的部分在 main.ts。
 *
 * - 本机页面（有 preload）把留出的那块的位置报给主进程（EmbedFrame），主进程照着摆 view；
 *   本机页面的弹窗、菜单、抽屉盖到这块上时报 obscured，主进程先把 view 藏起来（原生 view 永远盖在网页上面，
 *   不藏的话本机的弹窗会被它挡住）。
 * - 对方页面（没有 preload，和独立窗口一样用 REMOTE_PARTITION）地址上带 `?superhive-embed=<标题栏模式>`：
 *   新版网页看到它就不画自己的左侧房间列表，顶栏按主窗口的标题栏让位（见 web 的 embed-mode.ts）；
 *   旧版网页不认这个参数，照样整页显示（带着它自己的左侧栏），在主窗口里也能用，只是两列侧栏。
 * - 主进程 → 对方页面只给几个数（左右让多少、左侧栏收没收、深浅色），用 executeJavaScript 发一个
 *   `superhive:host` 事件；对方页面 → 主进程照旧走控制台日志（remote-rooms.ts），多一种 `sidebar`
 *   （对方顶栏的「收起左侧栏」按钮：切的是本机的左侧栏）。本机页面拿不到对方页面的任何内容。
 */
import type { TitlebarMode } from "./titlebar.js";

/** 对方页面地址上的参数：值是主窗口的标题栏模式 */
export const EMBED_PARAM = "superhive-embed";
/** macOS 红黄绿按钮占住的宽度（和网页 desktop-titlebar.css 的 --titlebar-inset-left 一致） */
export const MAC_TRAFFIC_LIGHTS_WIDTH = 78;
/** 位置、宽高的上限（CSS 像素）：再大的当成页面发错了 */
const MAX_PX = 100_000;

/** 本机页面报的那块的位置（本机页面的 CSS 像素），和摆 view、给对方页面让位要用的几项 */
export type EmbedFrame = {
  x: number;
  y: number;
  width: number;
  height: number;
  /** 本机页面的可视区大小：窗口改大小时先按右、下边距推算，不等页面重新报 */
  viewportWidth: number;
  viewportHeight: number;
  /** 本机页面的弹窗、菜单、抽屉盖到这块上了：先把 view 藏起来 */
  obscured: boolean;
  /** 本机左侧栏收起着（对方顶栏的「收起左侧栏」按钮显示成按下） */
  roomsCollapsed: boolean;
  /** 本机页面右上角给系统窗口按钮让的宽度（Windows / Linux 的 overlay），CSS 像素 */
  insetRight: number;
  /** 本机页面现在的深浅色：对方页面跟着显示 */
  theme: "dark" | "light";
};

function px(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_PX
    ? value
    : undefined;
}

/** 校验本机页面发来的位置：字段不对就整份不要（返回 undefined）；null 是「现在没有这块」 */
export function parseEmbedFrame(input: unknown): EmbedFrame | null | undefined {
  if (input === null) return null;
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  const x = px(value.x);
  const y = px(value.y);
  const width = px(value.width);
  const height = px(value.height);
  const viewportWidth = px(value.viewportWidth);
  const viewportHeight = px(value.viewportHeight);
  const insetRight = px(value.insetRight ?? 0);
  if (
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined ||
    viewportWidth === undefined ||
    viewportHeight === undefined ||
    insetRight === undefined ||
    width < 0 ||
    height < 0 ||
    insetRight < 0
  )
    return undefined;
  if (typeof value.obscured !== "boolean" || typeof value.roomsCollapsed !== "boolean")
    return undefined;
  if (value.theme !== "dark" && value.theme !== "light") return undefined;
  return {
    x,
    y,
    width,
    height,
    viewportWidth,
    viewportHeight,
    obscured: value.obscured,
    roomsCollapsed: value.roomsCollapsed,
    insetRight,
    theme: value.theme,
  };
}

export type Rect = { x: number; y: number; width: number; height: number };

/**
 * view 摆在哪（窗口内容区的坐标，DIP）：本机页面报的位置乘上它的缩放。窗口刚改了大小、页面还没重新报时，
 * 按上次报的右边距、下边距从新的内容区大小推算宽高（那块贴着右边和下边），不跟着慢一拍
 */
export function embedBounds(
  frame: EmbedFrame,
  zoom: number,
  content: { width: number; height: number },
): Rect {
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const right = Math.max(0, frame.viewportWidth - frame.x - frame.width) * scale;
  const bottom = Math.max(0, frame.viewportHeight - frame.y - frame.height) * scale;
  const x = Math.max(0, Math.round(frame.x * scale));
  const y = Math.max(0, Math.round(frame.y * scale));
  return {
    x,
    y,
    width: Math.max(0, Math.round(content.width - right) - x),
    height: Math.max(0, Math.round(content.height - bottom) - y),
  };
}

/** 对方页面的地址加上嵌入参数（hash 里的房间、邀请令牌原样留着） */
export function embedUrl(url: string, mode: TitlebarMode): string {
  const parsed = new URL(url);
  parsed.searchParams.set(EMBED_PARAM, mode);
  return parsed.toString();
}

/** 去掉嵌入参数：比较「是不是已经在这个地址上」、存「上次打开的地址」时用 */
export function withoutEmbedParam(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (!parsed.searchParams.has(EMBED_PARAM)) return url;
  parsed.searchParams.delete(EMBED_PARAM);
  return parsed.toString();
}

/** 两个地址是不是同一个页面（不管嵌入参数，也不管末尾那个可有可无的 /） */
export function sameRemotePage(a: string, b: string): boolean {
  const normalize = (url: string) => {
    try {
      const parsed = new URL(withoutEmbedParam(url));
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}${parsed.hash}`;
    } catch {
      return url;
    }
  };
  return normalize(a) === normalize(b);
}

/**
 * 嵌着的页面要跳到 target：已经在同一个页面上（同一路径、同样的查询参数）就只换 hash，
 * 免得对方页面自己去掉过地址上的嵌入参数时，带上参数的新地址被当成另一页整页重新载入（返回的和 current
 * 一样就是不用跳）；不是同一页（出错页、登录后的别的路径）就载入带嵌入参数的 target
 */
export function embedNavigateUrl(current: string, target: string, mode: TitlebarMode): string {
  try {
    const from = new URL(withoutEmbedParam(current));
    const to = new URL(withoutEmbedParam(target));
    if (
      from.origin === to.origin &&
      from.pathname.replace(/\/+$/, "") === to.pathname.replace(/\/+$/, "") &&
      from.search === to.search
    ) {
      // 没指定房间（只给了服务器地址）：已经在这一页上就不动，去掉 hash 会整页重新载入
      if (!to.hash) return current;
      const next = new URL(current);
      next.hash = to.hash;
      return next.toString();
    }
  } catch {
    // 现在的地址不是 http(s)（出错页）：整页载入
  }
  return embedUrl(target, mode);
}

/** 交给对方页面的几个数（都是对方页面的 CSS 像素） */
export type EmbedHostDetail = {
  /** 左边给 macOS 红黄绿按钮让多少：本机左侧栏收起、那块顶到窗口最左边时才有 */
  insetLeft: number;
  /** 右边给 Windows / Linux 的系统窗口按钮让多少 */
  insetRight: number;
  roomsCollapsed: boolean;
  theme: "dark" | "light";
  /**
   * 「带入我的 Agent」交给桌面端：对方页面不弹它自己的对话框，告诉桌面端一声，由本机页面弹一个面板、
   * 选本机 Agent 带进去（见 remote-rooms.ts 的 agent）。本机页面接着的时候才有（老网页、刷新中没有）
   */
  bringAgent?: boolean;
};

/**
 * 按那块的位置算对方页面要让多少：hostZoom 是本机页面的缩放，embedZoom 是对方页面的缩放
 * （人在对方页面里按了放大缩小，让的 CSS 像素跟着变）
 */
export function embedHostDetail(input: {
  frame: EmbedFrame;
  mode: TitlebarMode;
  fullscreen: boolean;
  hostZoom: number;
  embedZoom: number;
  /** 本机页面接着「带入我的 Agent」 */
  bringAgent?: boolean;
}): EmbedHostDetail {
  const host = Number.isFinite(input.hostZoom) && input.hostZoom > 0 ? input.hostZoom : 1;
  const embed = Number.isFinite(input.embedZoom) && input.embedZoom > 0 ? input.embedZoom : 1;
  const left =
    input.mode === "mac" && !input.fullscreen
      ? Math.max(0, MAC_TRAFFIC_LIGHTS_WIDTH - input.frame.x * host)
      : 0;
  const right = input.mode === "overlay" ? input.frame.insetRight * host : 0;
  return {
    insetLeft: Math.round(left / embed),
    insetRight: Math.round(right / embed),
    roomsCollapsed: input.frame.roomsCollapsed,
    theme: input.frame.theme,
    ...(input.bringAgent ? { bringAgent: true } : {}),
  };
}

/**
 * 发给对方页面的脚本：记在 window.__superhiveHost（页面还没挂上监听时，起来后自己读），再发一个事件。
 * 只拼校验过的数字、布尔值和固定的两个词，不拼任何来自页面的字符串
 */
export function embedHostScript(detail: EmbedHostDetail): string {
  const safe = {
    insetLeft: Number.isFinite(detail.insetLeft) ? Math.max(0, Math.round(detail.insetLeft)) : 0,
    insetRight: Number.isFinite(detail.insetRight) ? Math.max(0, Math.round(detail.insetRight)) : 0,
    roomsCollapsed: detail.roomsCollapsed === true,
    theme: detail.theme === "dark" ? "dark" : "light",
    ...(detail.bringAgent === true ? { bringAgent: true } : {}),
  };
  const json = JSON.stringify(safe);
  return `(() => { window.__superhiveHost = ${json}; window.dispatchEvent(new CustomEvent("superhive:host", { detail: ${json} })); })();`;
}

/** 让对方页面跳到的那一条：房间、消息 ID，有序号的带上序号（页面里没载入的旧消息也找得到） */
export type RemoteJump = { roomId: string; messageId: string; messageSeq?: number };

const JUMP_ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const JUMP_MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 本机页面交过来的要跳的那一条（点了别人房间里 @ 你的提示：打开对方页面以后跳过去）：只取房间、消息 ID 和序号，
 * 不是字符串的不要；格式由 remoteJumpScript 再查一遍
 */
export function parseRemoteJump(value: unknown): RemoteJump | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { roomId, messageId, messageSeq } = value as Record<string, unknown>;
  if (typeof roomId !== "string" || typeof messageId !== "string") return undefined;
  return { roomId, messageId, ...(typeof messageSeq === "number" ? { messageSeq } : {}) };
}

/**
 * 点了客户端替对方页面弹的系统通知：打开房间以后，让那一页跳到 @ 你的那一条（apps/web/src/desktop-jump.ts 接）。
 * 和 embedHostScript 一样记在 window.__superhiveJump（页面还没挂上监听时，起来后自己读），再发一个事件；
 * 老版本页面不认，就停在那个房间里。只拼校验过的房间 ID、消息 ID 和整数，不像样的返回 undefined
 */
export function remoteJumpScript(jump: RemoteJump): string | undefined {
  if (!JUMP_ROOM_ID.test(jump.roomId) || !JUMP_MESSAGE_ID.test(jump.messageId)) return undefined;
  const seq = jump.messageSeq;
  const safe = {
    roomId: jump.roomId,
    messageId: jump.messageId.toLowerCase(),
    ...(typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0 ? { messageSeq: seq } : {}),
  };
  return `(() => { window.__superhiveJump = ${JSON.stringify(safe)}; window.dispatchEvent(new CustomEvent("superhive:jump")); })();`;
}

/** 让对方页面切换到指定会话，或打开「全部会话 / 新建子会话」弹窗 */
export type RemoteSessionTarget = {
  roomId: string;
  sessionId?: string;
  action?: "all" | "create";
};

const SESSION_TARGET_ID =
  /^(?:main|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** 校验本机页面交过来的会话切换目标：房间要对，且至少带 sessionId 或 action 之一 */
export function parseRemoteSessionTarget(value: unknown): RemoteSessionTarget | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { roomId, sessionId, action, sessionAction } = value as Record<string, unknown>;
  if (typeof roomId !== "string" || !JUMP_ROOM_ID.test(roomId)) return undefined;
  const resolvedAction = action ?? sessionAction;
  const validAction =
    resolvedAction === "all" || resolvedAction === "create" ? resolvedAction : undefined;
  const validSession =
    typeof sessionId === "string" && SESSION_TARGET_ID.test(sessionId)
      ? sessionId === "main"
        ? "main"
        : sessionId.toLowerCase()
      : undefined;
  if (!validSession && !validAction) return undefined;
  return {
    roomId,
    ...(validSession ? { sessionId: validSession } : {}),
    ...(validAction ? { action: validAction } : {}),
  };
}

/**
 * 让对方页面切到指定子会话或打开全部/新建会话弹窗（apps/web/src/desktop-jump.ts 的 useDesktopSession 接）。
 * 同页切会话不触发整页重载；老版本页面不认，就停在那个房间里。只拼校验过的 ID 和固定词
 */
export function remoteSessionScript(target: RemoteSessionTarget): string | undefined {
  const safe = parseRemoteSessionTarget(target);
  if (!safe) return undefined;
  return `(() => { window.__superhiveSession = ${JSON.stringify(safe)}; window.dispatchEvent(new CustomEvent("superhive:session")); })();`;
}
