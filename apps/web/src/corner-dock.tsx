/**
 * 右下角一列：上面是任务提醒，下面是更新的提示 / 进度卡片（位置样式见 styles/update-corner.css 的 .corner-dock）。
 *
 * 桌面端主窗口右边放着别人的房间时，对方页面是原生的一层（见 remote-room-frame.tsx），永远盖在本机网页上面，
 * 画在本机页面右下角的东西会被它整个挡住。新版桌面端（remote.dock）这时：
 * - 本机页面 `window.open("about:blank", "superhive-corner-dock")` 开一个同源的空白页，桌面端不开窗口，
 *   把它放进盖在对方页面上面的一小块透明的原生层（apps/desktop/src/corner-dock.ts）；
 * - 这一列的 DOM 原样挪进那一页（样式、深浅色跟着本机页面），React 照常渲染、照常响应点击，卡片里的状态不丢；
 * - 位置还是右下角：本机页面量好这一列在自己页面里该在哪、有多高，报给桌面端，那一块只比提示大一圈（留阴影），
 *   没有提示时不占位。提示以外的地方还是对方页面，照常能点、能滚；
 * - 切回本机房间、这一块卸掉时挪回本机页面。本机弹窗、菜单盖到右边那块时，桌面端连对方页面带这一块一起先藏起来。
 *
 * 老版本桌面端（能把别人的房间放在右边、但没有 dock）挪不出去：照旧放到左下角的侧栏上（beside-remote），
 * 不然整列都被对方页面挡住。浏览器里、右边是本机房间时照常在右下角。
 */
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import "./styles/update-corner.css";

/** 那一页的窗口名：桌面端只认这个名字的 about:blank（apps/desktop/src/corner-dock.ts 的 CORNER_DOCK_FRAME） */
export const CORNER_DOCK_FRAME = "superhive-corner-dock";
/** 那一块比提示四周多留的边（CSS 像素）：放阴影。和 update-corner.css 里的 --dock-pad 一致 */
export const DOCK_PAD = 14;
/** 那一页的根元素：样式里认它（透明底、只摆这一列、阴影收小） */
const OVERLAY_CLASS = "corner-dock-overlay";
/** 本机页面根元素上不搬过去的属性：标题栏让位、嵌入、全屏这些只管本机页面自己的布局 */
const ROOT_SKIP = new Set(["class", "style", "data-titlebar", "data-embedded", "data-fullscreen"]);

export type DockRect = { x: number; y: number; width: number; height: number };

/**
 * 左边留多宽的边：一般和别的边一样是 pad；窄窗口里这一列离窗口左边只有 8px，留不了那么多，
 * 不然那一块被窗口左边裁掉，里面的提示就往右偏了
 */
export function dockInset(ghost: { left: number }, pad = DOCK_PAD): number {
  return Math.max(0, Math.min(pad, ghost.left));
}

/**
 * 本机页面里这一列该摆在哪：ghost 是一个摆在原位、看不见、高度为 0 的 .corner-dock（宽度、右边距、
 * 下边距和窄窗口的样式都照原来的规则），height 是这一列在那一页里排出来的高度。四周多留 pad 放阴影（左边见 dockInset）；
 * 没有提示时不占位
 */
export function dockRect(
  ghost: { left: number; bottom: number; width: number },
  height: number,
  pad = DOCK_PAD,
): DockRect | null {
  if (!(height > 0) || !(ghost.width > 0)) return null;
  const left = dockInset(ghost, pad);
  return {
    x: ghost.left - left,
    y: ghost.bottom - height - pad,
    width: ghost.width + left + pad,
    height: height + pad * 2,
  };
}

/** 开着的那一页：一个本机页面只开一个，右边来回切时留着，不用每次重开、重新载入样式 */
type Overlay = {
  window: Window;
  document: Document;
  /** 样式表都载入好了（没好时排出来的高度不对，先不显示） */
  stylesReady(): boolean;
  stop(): void;
};
let current: Overlay | undefined;
/** 样式载入好、变了时叫一声正在用那一页的 CornerDock，让它重新量 */
let notify: (() => void) | undefined;

/**
 * 拿到那一页：还没开就开一个。桌面端不认（老版本、或者不是在主窗口里）时 window.open 返回 null。
 * 刚开的 about:blank 是怪异模式，先写一个带 doctype 的空页面，排版和本机页面一样
 */
function openOverlay(): Overlay | undefined {
  if (current && !current.window.closed) return current;
  current?.stop();
  current = undefined;
  let opened: Window | null = null;
  try {
    opened = window.open("about:blank", CORNER_DOCK_FRAME);
  } catch {
    opened = null;
  }
  if (!opened) return undefined;
  let doc: Document;
  try {
    doc = opened.document;
    if (doc.compatMode === "BackCompat") {
      doc.open();
      doc.write('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
      doc.close();
    }
  } catch {
    // 拿不到内容（不是同源的空白页）：不用它
    opened.close();
    return undefined;
  }
  const styles = mirrorStyles(doc, () => notify?.());
  const stopRoot = mirrorRoot(doc);
  current = {
    window: opened,
    document: doc,
    stylesReady: styles.ready,
    stop: () => {
      styles.stop();
      stopRoot();
    },
  };
  return current;
}

/** 测试之间：关掉那一页 */
export function resetCornerDockForTest() {
  current?.stop();
  current?.window.close();
  current = undefined;
  notify = undefined;
}

/**
 * 把本机页面的样式表照搬进那一页，之后跟着变（开发时热更新、按需载入的代码块带来的样式）。
 * 已经搬过的不动（<link> 重新插一次会重新载入，中间一下没有样式）
 */
function mirrorStyles(doc: Document, onChange: () => void): { ready(): boolean; stop(): void } {
  const clones = new Map<Element, Element>();
  const loading = new Set<Element>();
  const sync = () => {
    const originals = [
      ...document.head.querySelectorAll('style, link[rel~="stylesheet"]'),
    ] as Element[];
    const keep = new Set(originals);
    for (const [original, clone] of clones) {
      if (keep.has(original)) continue;
      clone.remove();
      clones.delete(original);
      loading.delete(clone);
    }
    let previous: Element | undefined;
    for (const original of originals) {
      let clone = clones.get(original);
      if (!clone) {
        clone = doc.importNode(original, true) as Element;
        if (clone.tagName === "LINK") {
          const link = clone;
          loading.add(link);
          const done = () => {
            loading.delete(link);
            onChange();
          };
          link.addEventListener("load", done, { once: true });
          link.addEventListener("error", done, { once: true });
        }
        if (previous) previous.after(clone);
        else doc.head.prepend(clone);
        clones.set(original, clone);
      } else if (clone.tagName === "STYLE" && clone.textContent !== original.textContent) {
        clone.textContent = original.textContent;
      }
      previous = clone;
    }
    onChange();
  };
  const observer = new MutationObserver(sync);
  observer.observe(document.head, { childList: true, subtree: true, characterData: true });
  sync();
  return {
    ready: () => loading.size === 0,
    stop: () => observer.disconnect(),
  };
}

/** 本机页面根元素上的语言、深浅色、减少动态效果、紧凑这些属性搬到那一页，之后跟着变 */
function mirrorRoot(doc: Document): () => void {
  const sync = () => {
    const from = document.documentElement;
    const to = doc.documentElement;
    for (const name of to.getAttributeNames())
      if (!ROOT_SKIP.has(name) && !from.hasAttribute(name)) to.removeAttribute(name);
    for (const name of from.getAttributeNames())
      if (!ROOT_SKIP.has(name)) to.setAttribute(name, from.getAttribute(name) ?? "");
    to.classList.add(OVERLAY_CLASS);
  };
  const observer = new MutationObserver(sync);
  observer.observe(document.documentElement, { attributes: true });
  sync();
  return () => observer.disconnect();
}

export function CornerDock({
  over,
  besideWidth,
  messageList,
  children,
}: {
  /** 本机任务提醒浮在对话上时，只能用消息列表的高度，不能盖住下面的输入框。 */
  messageList?: HTMLElement | null;
  /**
   * 右边放着别人的房间、桌面端能把这一列盖上去（remote.dock）：这一列挪进盖在对方页面上的那一块，
   * 位置、大小报给它（没有提示时报 null）。要是稳定的函数：变了会重新挪一遍
   */
  over?: ((rect: DockRect | null) => void) | undefined;
  /**
   * 右边放着别人的房间、左侧栏开着时侧栏能放多宽：挪不上去（老版本桌面端没有 dock、那一页开不出来）时
   * 放到左下角的侧栏上，宽度不超过它。能盖上去时不用
   */
  besideWidth?: number | undefined;
  children: ReactNode;
}) {
  // 这一列的 DOM：本机页面里挂在 anchor 下面，盖到别人的房间上时挪进那一页；React 一直往它里面渲染，状态不丢
  const [host] = useState(() => document.createElement("div"));
  const anchorRef = useRef<HTMLDivElement | null>(null);
  // 桌面端说能盖上去、window.open 却没开出来：这次页面里不再试，照老版本的办法放
  const [failed, setFailed] = useState(false);
  const overlay = over && !failed ? over : undefined;
  const overlayRef = useRef(overlay);
  overlayRef.current = overlay;

  // 本机页面里：挂在原来的位置。ref 比里面组件的 layout effect 先到，它们一出来就在页面里
  const anchor = useCallback(
    (node: HTMLDivElement | null) => {
      anchorRef.current = node;
      if (node && !overlayRef.current && host.parentNode !== node) node.appendChild(host);
    },
    [host],
  );

  const beside = besideWidth !== undefined && !overlay ? Math.max(0, besideWidth) : undefined;
  useLayoutEffect(() => {
    host.className = beside === undefined ? "corner-dock" : "corner-dock beside-remote";
    if (beside === undefined) host.style.removeProperty("--dock-width");
    else host.style.setProperty("--dock-width", `${beside}px`);
  }, [host, beside]);

  useLayoutEffect(() => {
    if (!messageList || overlay || beside !== undefined) return;
    // 子会话导航占用列表上方的空间，草稿和终端从下方挤压。提醒只用列表的可见范围。
    const measure = () => {
      const { top, height } = messageList.getBoundingClientRect();
      host.style.setProperty("--message-list-top", `${top}px`);
      host.style.setProperty("--message-list-height", `${height}px`);
    };
    measure();
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    resize?.observe(messageList, { box: "border-box" });
    // 长草稿可能已把列表压到最小高度。首个会话出现或最后一个归档时，
    // 列表只移动、不变高。只看同层的增删，不监听消息内容或输入。
    const siblings = new MutationObserver(measure);
    if (messageList.parentElement) siblings.observe(messageList.parentElement, { childList: true });
    return () => {
      siblings.disconnect();
      resize?.disconnect();
      host.style.removeProperty("--message-list-top");
      host.style.removeProperty("--message-list-height");
    };
  }, [messageList, host, overlay, beside]);

  useLayoutEffect(() => {
    if (!overlay) return;
    const ghost = anchorRef.current;
    const opened = ghost ? openOverlay() : undefined;
    if (!opened || !ghost) {
      setFailed(true);
      if (ghost && host.parentNode !== ghost) ghost.appendChild(host);
      return;
    }
    const doc = opened.document;
    let frame = 0;
    let last = "";
    const measure = () => {
      frame = 0;
      const box = ghost.getBoundingClientRect();
      doc.documentElement.style.setProperty("--dock-width", `${box.width}px`);
      doc.documentElement.style.setProperty("--dock-left", `${dockInset(box)}px`);
      const rect = opened.stylesReady() ? dockRect(box, host.getBoundingClientRect().height) : null;
      const key = JSON.stringify(rect);
      if (key === last) return;
      last = key;
      overlay(rect);
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(measure);
    };
    notify = schedule;
    doc.body.appendChild(host);
    // 那一页里的变化（来了、关了提示，卡片展开收起）要用那一页的 ResizeObserver 才看得到
    const Observer =
      (doc.defaultView as (Window & typeof globalThis) | null)?.ResizeObserver ??
      window.ResizeObserver;
    const resize = Observer ? new Observer(schedule) : undefined;
    resize?.observe(host);
    // 本机页面改大小、缩放：原位跟着变
    window.addEventListener("resize", schedule);
    measure();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      if (notify === schedule) notify = undefined;
      resize?.disconnect();
      window.removeEventListener("resize", schedule);
      overlay(null);
      // 挪回本机页面
      if (anchorRef.current) anchorRef.current.appendChild(host);
      else host.remove();
    };
  }, [overlay, host]);

  return (
    <>
      <div
        ref={anchor}
        className={overlay ? "corner-dock corner-dock-ghost" : "corner-dock-anchor"}
        aria-hidden={overlay ? true : undefined}
      />
      {createPortal(children, host)}
    </>
  );
}
