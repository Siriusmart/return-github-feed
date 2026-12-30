import type { RemoteSessionTarget } from "./remote-embed.js";
import {
  ROOMS_REPORT_MIN_GAP_MS,
  type LegacySession,
  type RemoteRoomsReport,
} from "./remote-rooms.js";

/** 0.9.12 的 RoomWorkspace。只在对方页面内调用它原有的切换/打开弹窗方法。 */
type LegacyWorkspace = {
  currentRoomId: string;
  currentRoom?: {
    id: string;
    sessions?: {
      id: string;
      title: string;
      archived: boolean;
      firstSeq: number;
      latestSeq: number;
    }[];
  };
  sessionNav: { id?: string; browse(trigger: HTMLElement): void; create(): void };
  switchSession(id?: string): void;
};

/**
 * 在对方页面首次汇报之后运行，届时 App 的事件监听已经挂好。新版会取走并校验
 * __superhiveSession（空对象不会导航），不需要安装兼容逻辑。首次打开页面时
 * 若已有待处理的目标就用它，不能让探测覆盖人的点击。
 *
 * 0.9.12 没有会话链接或事件，且按钮只有标题，同名时不能据此猜 ID。只认这一版
 * .workspace 直接子组件的形状，读当前渲染的 props，不遍历组件树，不模拟按键或
 * 点击。形状不符就停用。函数整段发到对方页面，不能引用外层变量或返回页面对象。
 */
function installLegacySessions() {
  const page = window as Window & { __superhiveSession?: Partial<RemoteSessionTarget> };
  page.__superhiveSession ??= {};
  window.dispatchEvent(new CustomEvent("superhive:session"));
  if (!page.__superhiveSession) return;

  const root = document.querySelector("section.workspace");
  const key = root && Object.keys(root).find((name) => name.startsWith("__reactProps$"));
  const shell = root?.parentElement;
  if (!root || !key || !shell) return;
  type Child = { props?: { workspace?: LegacyWorkspace } };
  const active = () => {
    const children: Child[] | undefined = Reflect.get(root, key)?.children;
    if (!Array.isArray(children)) return;
    const view = children?.find((item) => item?.props?.workspace)?.props?.workspace;
    if (
      typeof view?.switchSession === "function" &&
      typeof view.sessionNav?.browse === "function" &&
      typeof view.sessionNav.create === "function"
    )
      return view;
  };
  if (!active()) return;

  // 0.9.12 的 SessionDialog 是 workspace 的兄弟。只关它，不能误关别的表单。
  type Panel = {
    panel?: { roomId: string };
    directory?: { room?: { id: string } };
    close?: () => void;
  };
  const dialog = () => {
    const children: { props?: Panel }[] | undefined = Reflect.get(shell, key)?.children;
    if (!Array.isArray(children)) return;
    for (const child of children) {
      const props = child?.props;
      if (
        props?.panel?.roomId &&
        props.panel.roomId === props.directory?.room?.id &&
        typeof props.close === "function"
      )
        return { roomId: props.panel.roomId, close: props.close };
    }
  };
  let last: string | undefined;
  const report = () => {
    const view = active();
    if (!view || !root.isConnected) return;
    const roomId = view.currentRoomId;
    const sessionId = view.sessionNav.id ?? "main";
    // 本机同步摘要只含前 30 项。超出时只补当前选中的这一项，不回传整间房。
    const sessions = view.currentRoom?.id === roomId ? view.currentRoom.sessions : undefined;
    const item =
      sessionId !== "main" && Array.isArray(sessions) && sessions.length > 30
        ? sessions.find((s) => s.id === sessionId)
        : undefined;
    const overflow = item && {
      id: item.id,
      title: item.title,
      archived: item.archived,
      firstSeq: item.firstSeq,
      latestSeq: item.latestSeq,
    };
    const message = JSON.stringify({ kind: "legacy-session", roomId, sessionId, overflow });
    if (last === message) return;
    last = message;
    console.debug("[superhive-rooms] " + message);
  };
  // 菜单打开、异步新建同名会话都不会改变标题。弹窗从 shell 移除后读本次渲染的 ID。
  const observer = new MutationObserver(report);
  observer.observe(shell, { childList: true });
  const title = root.querySelector("#main-content .session-heading");
  if (title) {
    observer.observe(title, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  // 同页跨房时 hash 先变，React 下一帧才画出目标房间。只处理最后一次点击，
  // 人切走、会话被删或页面卸载后都不能把人拉回去。
  let frame = 0;
  const take = () => {
    cancelAnimationFrame(frame);
    const target = page.__superhiveSession;
    delete page.__superhiveSession;
    if (!target?.roomId) return;
    const previous = dialog();
    if (previous) {
      const action = shell.querySelector(".session-dialog #session-create") ? "create" : "all";
      previous.close();
      if (previous.roomId === target.roomId && target.action === action) return;
    }
    const deadline = performance.now() + 1500;
    const hash = "#" + target.roomId;
    let arrived = location.hash === hash;
    const select = () => {
      const view = active();
      if (!view || !root.isConnected || (arrived && location.hash !== hash)) return;
      if (
        view.currentRoomId !== target.roomId ||
        view.currentRoom?.id !== target.roomId ||
        (previous && dialog())
      ) {
        arrived = location.hash === hash;
        if (arrived && performance.now() < deadline) frame = requestAnimationFrame(select);
        return;
      }
      if (target.action === "all") {
        const trigger = root.querySelector<HTMLElement>("#main-content .session-trigger");
        if (trigger) view.sessionNav.browse(trigger);
      } else if (target.action === "create") {
        root
          .querySelector<HTMLElement>("#main-content .session-trigger")
          ?.focus({ preventScroll: true });
        view.sessionNav.create();
      } else if (
        target.sessionId === "main" ||
        (Array.isArray(view.currentRoom.sessions) &&
          view.currentRoom.sessions.some((s) => s.id === target.sessionId))
      ) {
        view.switchSession(target.sessionId === "main" ? undefined : target.sessionId);
      }
      frame = requestAnimationFrame(report);
    };
    frame = requestAnimationFrame(select);
  };
  window.addEventListener("superhive:session", take);
  window.addEventListener("hashchange", () => {
    const previous = dialog();
    if (previous && location.hash !== "#" + previous.roomId) previous.close();
  });
  window.addEventListener("superhive:jump", () => {
    cancelAnimationFrame(frame);
    dialog()?.close();
  });
  report();
  take();
  return true;
}

export const legacySessionsScript = `(${installLegacySessions.toString()})();`;

/** 只管同一页面的一次载入。首次没有列表时把探测与房间一并交给侧栏，避免先收起再展开。 */
export function remotePageSessions(
  execute: (script: string) => Promise<unknown>,
  receive: (report: RemoteRoomsReport) => void,
  push: () => void,
) {
  let mode: "initial" | "checking" | "native" | "legacy" = "initial";
  let pending: RemoteRoomsReport | undefined;
  let installed = false;
  let selection: LegacySession | undefined;
  let timer: NodeJS.Timeout | undefined;
  function reset() {
    clearTimeout(timer);
    timer = undefined;
    mode = "native";
    pending = undefined;
    selection = undefined;
  }
  // 探测失败或无应答时，照常交付房间。已切页或收过明确的会话列表就丢弃旧结果。
  function fallback() {
    if (!pending) return;
    const report = pending;
    reset();
    receive(report);
  }
  // 控制台的选择回报可能先于执行结果到达。两者都到齐才信任这一页的兼容标识。
  function confirm() {
    if (!pending || !installed || !selection) return;
    mode = "legacy";
    clearTimeout(timer);
    timer = undefined;
    const report = pending;
    pending = undefined;
    receive(report);
  }
  return {
    dispose: reset,
    get selection() {
      return mode === "legacy" ? selection : undefined;
    },
    rooms(report: RemoteRoomsReport) {
      if (report.rooms.some((room) => room.sessions)) reset();
      if (mode === "initial") {
        mode = "checking";
        pending = report;
        timer = setTimeout(fallback, 1500);
        void execute(legacySessionsScript).then((result) => {
          if (mode !== "checking") return;
          if (result !== true) return fallback();
          installed = true;
          confirm();
        }, fallback);
      } else if (mode === "checking") pending = report;
      else receive(report);
    },
    select({ roomId, sessionId, overflow }: LegacySession) {
      if (mode !== "checking" && mode !== "legacy") return;
      selection = { roomId, sessionId, ...(overflow ? { overflow } : {}) };
      if (mode === "checking") return confirm();
      timer ??= setTimeout(() => {
        timer = undefined;
        push();
      }, ROOMS_REPORT_MIN_GAP_MS);
    },
  };
}
