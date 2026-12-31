import {
  type ComponentProps,
  type CSSProperties,
  type RefObject,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  Suspense,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { ChatMessage, Invocation, TraceStep } from "@superhive/protocol";
import { plainPreview } from "./activity";
import { indexSceneMessages, roomScene, type RoomSceneData, type Seat } from "./agent-room-state";
import {
  panPadding,
  roomFrame,
  screenOf,
  useRoomPan,
  useRoomZoom,
  visibleFrame,
} from "./agent-room-gestures";
import { drawSeat, drawTable } from "./agent-room-art";
import { automaticLook, deskLogo, LOOK_COUNT } from "./agent-room-looks";
import { ProviderLogo } from "./provider-logos";
import type { StudioDesks } from "./agent-room-members";
import { Icon } from "./app-icons";
import { AvatarGlyph } from "./avatar";
import { AppDialog } from "./app-dialog";
import { MessageAttachments } from "./attachments";
import { floorPlan, studioSpan, type Spot, type Station as PlacedSeat } from "./agent-room-layout";
import hall from "./agent-loft/hall.webp";
import duskHall from "./agent-loft/hall-dusk.webp";
import daylight from "./agent-loft/day.webp";
import night from "./agent-loft/night.webp";
import { actorAsset, darkTheme, loadSceneryImage, type PreparedActors } from "./agent-room-scenery";
import { createArtObserver, deskSize } from "./agent-room-viewport";
import { MODAL_SELECTOR } from "./desktop-titlebar";
import { Button, IconButton } from "./button";
import {
  ContextMenu,
  contextMenuPoint,
  isBlankPointerDown,
  type ContextMenuItem,
} from "./context-menu";
import { dispatchContextMenu, useLongPress, type LongPressHandlers } from "./long-press";
import {
  useRoomActivity,
  useVisibleOutput,
  type ActivityHistory,
  type CompletedSeat,
} from "./agent-room-activity";
import { useOutputPanel, OutputPanelHandles } from "./agent-room-panel";
import {
  DeskAppearance,
  RoomObjects,
  StudioActivity,
  badgeName,
  useDeskLooks,
  type OpenBoard,
} from "./agent-room-extras";
import { StudioChat, useStudioChat } from "./agent-room-chat";
import { StudioTracker } from "./agent-room-tracker";
import chatStyles from "./styles/agent-room-chat.css?inline";
import dockStyles from "./styles/agent-room-dock.css?inline";
import panelStyles from "./styles/agent-room-panel.css?inline";
import extras from "./styles/agent-room-extras.css?inline";
import { returnFocus, useReturnFocusOnClose } from "./focus-return";
import type { JumpDialog } from "./use-message-timeline";
import { getLocale, t } from "./i18n";
import { Input } from "./input";
import { TraceLog } from "./live-trace";
import { MessageMarkdown } from "./message-markdown-lazy";
import { stripLeadingQuote } from "./message-quote";
import { uncoverEntry } from "./studio-cover";
import { Popover } from "./popover";
import { Pressable } from "./pressable";
import { SELECT_FILTER_THRESHOLD } from "./select";
import { messageBodyContent } from "./server-text";
import { Tooltip } from "./tooltip";
// 与按需加载的模块一起交付。单独预加载的样式失败后，Vite 重试可能跳过该请求。
import roomStyles from "./styles/agent-room.css?inline";

type MemberPoint = ReturnType<typeof contextMenuPoint> & { id: string };
type RoomProps = RoomSceneData & {
  messageOpen?: boolean;
  /** 房间列表、搜索等全局入口，和房间自己的工具排在同一条 */
  navigation?: ReactNode;
  initialActors?: PreparedActors;
  memberActions?: (member: Seat["agent"]) => ContextMenuItem[];
  activityScope?: string;
  activityHistory?: ActivityHistory;
  onDesks?: ((desks?: StudioDesks) => void) | undefined;
  openDeskRef?: RefObject<((id: string) => boolean) | null>;
  onBoard?: OpenBoard;
  traces?: ReadonlyMap<string, TraceStep[]>;
  onLocateMessage?: (target: { messageId: string; messageSeq: number }, dialog: JumpDialog) => void;
  onMessage: (message: ChatMessage) => void;
  onTask: (task: Invocation, dialog?: JumpDialog) => void;
};

const visibleText = (message: ChatMessage) => stripLeadingQuote(messageBodyContent(message));

// 每个房间一只时钟，用可见的动态席位数限频。进度事件和打字不经过动画循环。
type DrawFrame = (seconds: number) => void;
function createClock() {
  const active = new Set<DrawFrame>();
  let timer: number;
  let due = 0;
  let phase = 0;
  function next(now: number) {
    if (!active.size) return;
    if (!document.hidden && now >= due - 0.5) {
      // 和显示帧对齐。小房间每秒 30–60 帧，大厅分批，每席 12 帧。
      // 以原截止时间累加，避免 60Hz 的 16.67ms 在取整后隔帧丢掉更新。
      const batches = active.size > 24 ? 2 : 1;
      const rate = active.size > 12 ? 24 : active.size > 1 ? 30 : 60;
      due = Math.max(due + 1000 / rate, now + 1);
      let index = 0;
      for (const draw of active) {
        if (index++ % batches === phase % batches) draw(now / 1000);
      }
      phase++;
    }
    if (active.size) timer = window.requestAnimationFrame(next);
  }
  return (draw: DrawFrame) => {
    if (!active.size) {
      due = performance.now() + 40;
      timer = window.requestAnimationFrame(next);
    }
    active.add(draw);
    return () => {
      active.delete(draw);
      if (!active.size) window.cancelAnimationFrame(timer);
    };
  };
}

const allowMotion = () =>
  document.documentElement.dataset.reduceMotion !== "true" &&
  window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches;

// 一次只解码一种光照，切主题时保留上一帧直到两张图都准备好。
function useScenery(dark: boolean, large: boolean, initialActors: PreparedActors | undefined) {
  const [revision, retry] = useState(0);
  const [images, setImages] = useState<{
    room: HTMLImageElement;
    atlas: HTMLImageElement;
    large: boolean;
  }>();
  const scene = images?.large === large ? images : undefined;
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const room = new Image();
    let atlas: HTMLImageElement;
    let active = true;
    let loaded = 0;
    const ready = () => {
      if (active && ++loaded === 2) setImages({ room, atlas, large });
    };
    const fail = () => {
      if (active) setFailed(true);
    };
    setFailed(false);
    loadSceneryImage(room, large ? (dark ? duskHall : hall) : dark ? night : daylight, ready, fail);
    const asset = actorAsset(dark);
    const initial = initialActors?.(asset);
    if (initial) {
      void initial.then((image) => {
        if (!image) return fail();
        atlas = image;
        ready();
      });
    } else {
      atlas = new Image();
      loadSceneryImage(atlas, asset, ready, fail);
    }
    return () => {
      active = false;
    };
  }, [dark, large, revision, initialActors]);
  return { scene, failed, retry: () => retry((n) => n + 1) };
}

// 搜索、设置、侧栏、全屏大面板和远程房间遮挡位于房间外。只在弹层进出或对应节点切状态时重查，避免每条消息都遍历整个页面。
const coverSelector =
  MODAL_SELECTOR +
  ", .panel-scrim, .chat-main[inert], .sheet-panel.maximized, .sheet-panel[data-maximized]";
const coverWatchSelector = coverSelector + ", .sheet-panel";
const SHEET_FULLSCREEN_MAX_WIDTH = 900;

function containsCover(nodes: NodeList) {
  return Array.from(nodes).some(
    (node) =>
      node instanceof Element &&
      (node.matches(coverWatchSelector) || node.querySelector(coverWatchSelector) !== null),
  );
}

function isRoomCovered(room: HTMLElement | null) {
  if (document.querySelector(coverSelector) !== null) return true;
  // sheet-panel.css 在 900px 及以下将大面板铺满 100vw，即使未点全屏也会盖住整个房间。
  if (
    window.innerWidth > 0 &&
    window.innerWidth <= SHEET_FULLSCREEN_MAX_WIDTH &&
    document.querySelector(".sheet-panel") !== null
  ) {
    return true;
  }
  const workspace = room?.closest(".workspace");
  if (
    workspace &&
    (workspace.classList.contains("remote-shown") ||
      (workspace.classList.contains("remote-native-shown") &&
        !room?.closest(".remote-native-room")))
  ) {
    return true;
  }
  return false;
}

function useRoomLighting(covered: boolean, roomRef: RefObject<HTMLElement | null>) {
  const [observe] = useState(createArtObserver);
  const [masked, setMasked] = useState(false);
  const [density, setDensity] = useState(window.devicePixelRatio);
  const [clock] = useState(createClock);
  const [dark, setDark] = useState(darkTheme);
  const [motion, setMotion] = useState(allowMotion);
  const [hidden, setHidden] = useState(document.hidden);
  useLayoutEffect(() => {
    if (covered || hidden || !motion) return;
    const refresh = () => setMasked(isRoomCovered(roomRef.current));
    const classTargets = new MutationObserver(refresh);
    const syncClassTargets = () => {
      classTargets.disconnect();
      const workspace = roomRef.current?.closest(".workspace");
      if (workspace) {
        classTargets.observe(workspace, { attributes: true, attributeFilter: ["class"] });
      }
      for (const sheet of document.querySelectorAll(".sheet-panel")) {
        classTargets.observe(sheet, { attributes: true, attributeFilter: ["class"] });
      }
    };
    const covers = new MutationObserver((changes) => {
      let childChanged = false;
      let shouldRefresh = false;
      for (const change of changes) {
        if (change.type === "attributes") {
          shouldRefresh = true;
        } else if (containsCover(change.addedNodes) || containsCover(change.removedNodes)) {
          childChanged = true;
          shouldRefresh = true;
        }
      }
      if (childChanged) syncClassTargets();
      if (shouldRefresh) refresh();
    });
    covers.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["open", "aria-modal", "inert", "data-maximized"],
    });
    syncClassTargets();
    refresh();
    window.addEventListener("resize", refresh);
    return () => {
      covers.disconnect();
      classTargets.disconnect();
      window.removeEventListener("resize", refresh);
    };
  }, [covered, hidden, motion, roomRef]);
  useEffect(() => {
    const update = () => {
      setDark(darkTheme());
      setMotion(allowMotion());
      setHidden(document.hidden);
    };
    const resize = () => setDensity(window.devicePixelRatio);
    window.addEventListener("resize", resize);
    const theme = new MutationObserver(update);
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-reduce-motion"],
    });
    const media = window.matchMedia?.("(prefers-reduced-motion: no-preference)");
    media?.addEventListener?.("change", update);
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      window.removeEventListener("resize", resize);
      theme.disconnect();
      media?.removeEventListener?.("change", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return {
    dark,
    hidden,
    observe,
    density,
    animate: !covered && !masked && motion ? clock : undefined,
  };
}

type Light = ReturnType<typeof useRoomLighting> & { atlas?: HTMLImageElement };
const Artwork = memo(function Artwork({
  part,
  observe,
  density,
  atlas,
  hidden,
  animate,
  working = false,
  name = "",
  appearance,
  attention = false,
  speaker = false,
  error = false,
  mirror = false,
  small = false,
  nearSide = false,
}: {
  nearSide?: boolean;
  part: Seat["mode"] | "table";
  small?: boolean;
  working?: boolean;
  name?: string;
  appearance?: number;
  attention?: boolean;
  speaker?: boolean;
  error?: boolean;
  mirror?: boolean;
} & Light) {
  const ref = useRef<HTMLCanvasElement>(null);
  const painted = useRef<{ key: string; draw?: DrawFrame; elapsed?: number } | undefined>(
    undefined,
  );
  useLayoutEffect(() => {
    const canvas = ref.current;
    return () => {
      // 主动释放 backing store，多次切换不等浏览器回收。
      if (canvas) canvas.width = canvas.height = 0;
      painted.current = undefined;
    };
  }, []);
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas || hidden) return;
    let stop: (() => void) | undefined;
    let visible = false;
    const show = (next: boolean, width: number) => {
      if (!next || document.hidden) {
        stop?.();
        stop = undefined;
        visible = false;
        return;
      }
      const nativeSize = atlas
        ? Math.max(1, atlas.naturalWidth / LOOK_COUNT / (part === "meeting" ? 2 : 1) - 2)
        : 1;
      // 工位按显示像素分档；圆桌席位和桌面沿用原来的固定尺寸。
      const size = !atlas
        ? 1
        : part === "desk"
          ? deskSize(width * density, small, nativeSize)
          : small
            ? 160
            : nativeSize;
      if (visible && canvas.width === size) return;
      visible = true;
      stop?.();
      stop = undefined;
      const key = [
        part,
        atlas?.src,
        small,
        nearSide,
        attention,
        speaker,
        error,
        mirror,
        working,
        name,
        appearance,
      ].join("/");
      const same = painted.current?.key === key;
      if (!same || canvas.width !== size) {
        // 每席都是独立的小位图。提示浏览器优先使用内存画布，避免每次击键都同步数十个 GPU 表面。
        const c = canvas.getContext("2d", { willReadFrequently: true });
        if (!c) return;
        canvas.width = canvas.height = size;
        c.scale(size, size);
        if (part === "table") {
          drawTable(c, atlas);
          painted.current = { key };
        } else {
          const elapsed = same ? painted.current?.elapsed : undefined;
          const draw = drawSeat(
            c,
            atlas,
            {
              name,
              appearance,
              mode: part,
              attention,
              speaker,
              error,
              mirror,
              nearSide,
              working,
            },
            elapsed,
          );
          painted.current = { key, draw, elapsed };
        }
      }
      const paintedSeat = painted.current;
      const draw = paintedSeat?.draw;
      if (paintedSeat && draw && animate) {
        let previous = performance.now() / 1000;
        stop = animate((now) => {
          // 从上次可见时的姿态继续，后台、移出视口或被弹窗遮住的时长不计入。
          paintedSeat.elapsed =
            (paintedSeat.elapsed ?? 0) + Math.max(0, Math.min(0.1, now - previous));
          previous = now;
          draw(paintedSeat.elapsed);
        });
      }
    };
    const unobserve = observe(canvas, show);
    return () => {
      unobserve();
      stop?.();
    };
  }, [
    observe,
    density,
    part,
    atlas,
    small,
    nearSide,
    hidden,
    animate,
    name,
    appearance,
    attention,
    speaker,
    error,
    mirror,
    working,
  ]);
  return (
    <canvas ref={ref} width={1} height={1} className={`office-art ${part}`} aria-hidden="true" />
  );
});

function place([x, bottom, size]: Spot) {
  return {
    "--x": (x - size / 2) / 10 + "cqw",
    "--y": (bottom - size) / 10 + "cqw",
    "--size": size / 10 + "cqw",
    "--order": Math.round(bottom),
  } as CSSProperties;
}
function nameTag({ agent, label }: Pick<Seat, "agent" | "label">) {
  const logo = deskLogo(agent);
  return (
    <>
      {logo && <ProviderLogo provider={logo} />}
      <b data-numbered={/\D\d+$/.test(agent.username) || undefined}>
        <bdi>{agent.username}</bdi>
      </b>
      <span className="office-state">{label}</span>
    </>
  );
}

// 进度文本只影响打开的弹窗。工位按可见状态刷新，避免每条进度都重建全屋按钮。
const Station = memo(function Station({
  x,
  bottom,
  size,
  directory,
  mirror,
  nearSide,
  inspect,
  locate,
  menu,
  longPress,
  appearance,
  update,
  agent,
  mode,
  label,
  attention,
  speaker,
  error,
  working,
  ...lighting
}: {
  x: number;
  bottom: number;
  size: number;
  mirror: boolean;
  nearSide?: boolean;
  directory: boolean;
  menu: (point: MemberPoint) => void;
  longPress: LongPressHandlers;
  appearance?: number;
  update?: "output" | "progress" | "done";
  inspect: (id: string, fromCanvas: boolean, screen: HTMLElement) => void;
  locate?: () => void;
} & Pick<Seat, "agent" | "mode" | "label" | "attention" | "speaker" | "error" | "working"> &
  Light) {
  const action = t("查看 {0} 的输出", { 0: agent.username });
  const activity = update === "done" ? t("待查看") : badgeName(update);
  const status = agent.username + " · " + label;
  const hint = [action, label, activity].filter(Boolean).join(" · ");
  const trigger: Pick<ComponentProps<"button">, "onContextMenu" | "onKeyDown"> = {
    onContextMenu(event) {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.focus({ preventScroll: true });
      menu({ ...contextMenuPoint(event), id: agent.id });
    },
    onKeyDown(event) {
      if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
        event.preventDefault();
        event.stopPropagation();
        dispatchContextMenu(event.currentTarget, { x: 0, y: 0 });
      }
    },
  };
  return (
    <div
      className="office-station"
      style={place([x, bottom, size])}
      {...longPress}
      data-mode={mode}
      data-update={update}
      data-state={attention ? "attention" : error ? "error" : speaker ? "speaker" : undefined}
    >
      {attention && (
        <Tooltip content={status}>
          <Pressable className="office-tag" {...trigger} aria-label={status} onClick={locate}>
            {nameTag({ agent, label })}
          </Pressable>
        </Tooltip>
      )}
      <Tooltip content={hint}>
        <Pressable
          className="office-screen"
          data-look={appearance}
          aria-haspopup="dialog"
          aria-label={hint}
          {...trigger}
          data-agent-id={agent.id}
          onClick={(event) =>
            inspect(agent.id, event.target instanceof HTMLCanvasElement, event.currentTarget)
          }
        >
          {directory && (
            <span aria-hidden="true" className="office-avatar">
              <AvatarGlyph
                type="agent"
                name={agent.username}
                provider={agent.provider}
                avatar={agent.avatar}
              />
            </span>
          )}
          {!attention && (
            <span className="office-tag">
              {nameTag({ agent, label: directory && activity ? activity : label })}
            </span>
          )}
          {activity && (
            <span aria-hidden="true" className="office-cue">
              <Icon
                name={update === "done" ? "check" : update === "output" ? "message" : "activity"}
                size={12}
              />
              <span>{activity}</span>
            </span>
          )}
          <Artwork
            {...lighting}
            part={mode}
            appearance={appearance}
            small={size < 64}
            nearSide={nearSide}
            working={mode === "desk" && working}
            name={agent.username}
            attention={attention}
            speaker={speaker}
            error={error}
            mirror={mirror}
          />
        </Pressable>
      </Tooltip>
    </div>
  );
});

// 暂停等人的任务只在用户展开铃铛后列出。查看输出和处理请求分开，避免误操作。
function PendingTasks({
  waiting,
  anchor,
  close,
  inspect,
  locate,
}: {
  waiting: Seat[];
  anchor: RefObject<HTMLButtonElement | null>;
  close: () => void;
  inspect: (id: string) => void;
  locate: (seat: Seat) => void;
}) {
  const [query, setQuery] = useState("");
  const key = query.trim().toLocaleLowerCase();
  const rows = waiting.filter((s) => s.agent.username.toLocaleLowerCase().includes(key));
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // 其它窗口已答复，焦点所在的动作可能刚被移除。
    if (document.activeElement === document.body)
      returnFocus(
        list.current?.closest(".office-pending")?.querySelector<HTMLElement>("input,button"),
      );
  }, [waiting]);
  return (
    <Popover
      anchorRef={anchor}
      className="office-pending"
      label={t("待处理")}
      onClose={(outside) => {
        close();
        // 按下空白处时防止后续 mousedown 把焦点带回页面，点其它控件仍交给它。
        if (outside && isBlankPointerDown(outside)) {
          outside.preventDefault();
          returnFocus(anchor.current);
        }
      }}
    >
      {(waiting.length > SELECT_FILTER_THRESHOLD || query) && (
        <Input
          size="sm"
          type="search"
          value={query}
          aria-label={t("筛选 Agent")}
          placeholder={t("筛选 Agent")}
          onClear={() => setQuery("")}
          onChange={(event) => setQuery(event.target.value)}
        />
      )}
      <div className="office-requests" ref={list}>
        {rows.map((seat) => {
          const { agent, label } = seat;
          const status = agent.username + " · " + label;
          return (
            <div key={agent.id}>
              <Tooltip content={status}>
                <Button variant="ghost" size="sm" aria-label={status} onClick={() => locate(seat)}>
                  <b>{agent.username}</b>
                  <span>{label}</span>
                </Button>
              </Tooltip>
              <IconButton
                size="sm"
                label={t("查看 {0} 的输出", { 0: agent.username })}
                onClick={() => inspect(agent.id)}
              >
                <Icon name="terminal" size={15} />
              </IconButton>
            </div>
          );
        })}
        {!rows.length && <span>{t("没有匹配的 Agent")}</span>}
      </div>
    </Popover>
  );
}

function OutputText({
  content,
  collapsed,
  reply,
  ...options
}: ComponentProps<typeof MessageMarkdown> & { collapsed?: boolean; reply?: boolean }) {
  return (
    <div
      className="message-body"
      data-office-reply={reply}
      inert={collapsed || undefined}
      onClickCapture={(event) => {
        // 图片占位按钮会原地换成图片，先把焦点放回弹窗，Esc 和 Tab 才不会落到背后。
        if (
          event.target instanceof Element &&
          event.target.closest(".external-image-placeholder")
        ) {
          event.currentTarget
            .closest<HTMLElement>('[role="dialog"]')
            ?.focus({ preventScroll: true });
        }
      }}
    >
      <Suspense fallback={<p className="message-body-fallback">{content}</p>}>
        <MessageMarkdown content={content} deferImages {...options} />
      </Suspense>
    </div>
  );
}

// 步骤可能转述文件或网页。只排版，不启用其中的链接和图片，折叠时也不让复制按钮截走 Tab。
function renderStepText(text: string, collapsed: boolean) {
  return <OutputText content={text} inert collapsed={collapsed} />;
}

function Output({
  seat,
  left,
  activityHistory,
  traces,
  onMessage,
  onLocateMessage,
  onTask,
  onVisible,
  close,
}: Pick<RoomProps, "activityHistory" | "traces" | "onMessage" | "onTask" | "onLocateMessage"> & {
  seat: Seat;
  left: boolean;
  onVisible: (id: string) => void;
  close: () => void;
}) {
  const { agent, output, task, request, attention } = seat;
  const title = t("{0} 的输出", { 0: agent.username });
  const steps = task && !task.messageRecalled && traces?.get(task.id);
  const dialog = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const text = output ? visibleText(output) : "";
  // 只有附件的回复，在连接恢复前不能因为看见占位文字就标成已读。
  const connecting = output?.attachments?.length && !activityHistory?.authToken;
  useVisibleOutput(body, connecting && !text.trim() ? undefined : output?.id, onVisible);
  useOutputPanel(dialog);
  const lookup = useRef<AbortController | undefined>(undefined);
  const [notice, setNotice] = useState<{ origin: Element | null; error?: string }>();
  // 旧消息可能要补拉多页。查找期间不卸载弹窗，否则 Tab 会落到背后的草稿或附件按钮。
  useLayoutEffect(() => {
    setNotice(undefined);
    return () => lookup.current?.abort();
  }, [output?.id, task?.id, request?.id]);
  // 稳定定位回调，等待补载时不能因父组件刷新而重建聚焦的原文链接。
  const closeRef = useRef(close);
  closeRef.current = close;
  const beginLookup = useCallback((): JumpDialog => {
    lookup.current?.abort();
    const controller = new AbortController();
    lookup.current = controller;
    const origin = document.activeElement;
    setNotice({ origin });
    return {
      signal: controller.signal,
      onLocated: () => closeRef.current(),
      onError: (error) => {
        if (!controller.signal.aborted) setNotice({ origin, error });
      },
    };
  }, []);
  const locateOriginal = useCallback(
    (target: { messageId: string; messageSeq: number }) => onLocateMessage?.(target, beginLookup()),
    [onLocateMessage, beginLookup],
  );
  function viewTask() {
    if (request) {
      close();
      onMessage(request);
    } else if (task) onTask(task, beginLookup());
  }
  // 撤回消息、替换步骤或收回查看权限都可能移除焦点所在的控件。
  useLayoutEffect(() => {
    if (document.activeElement === document.body) dialog.current?.focus({ preventScroll: true });
  }, [output, task, request, attention, steps, notice, activityHistory?.authToken]);
  return createPortal(
    <AppDialog
      dialogRef={dialog}
      bodyRef={body}
      tabThroughButtons
      size="sm"
      title={title}
      className={left ? "office-output on-left" : "office-output"}
      header={
        <>
          <span className="office-output-icon" aria-hidden="true">
            <Icon name="terminal" size={18} />
          </span>
          <h2>{title}</h2>
          {!attention && (
            <span className="office-output-status" data-working={seat.working}>
              {seat.label}
            </span>
          )}
          <OutputPanelHandles />
        </>
      }
      onClose={close}
      footer={
        notice ? (
          <>
            <span className="office-lookup" role={notice.error ? "alert" : "status"}>
              {notice.error ?? t("正在加载更早的消息…")}
            </span>
            <Button
              key="dismiss-lookup"
              onClick={() => {
                lookup.current?.abort();
                setNotice(undefined);
                if (notice.origin instanceof HTMLElement && dialog.current?.contains(notice.origin))
                  notice.origin.focus({ preventScroll: true });
              }}
            >
              {notice.error ? t("返回") : t("取消")}
            </Button>
          </>
        ) : (
          (attention || task || output) && (
            <>
              {attention ? (
                <Button variant="primary" onClick={viewTask}>
                  {seat.label}
                </Button>
              ) : task ? (
                <Button onClick={viewTask}>
                  <Icon name="activity" size={15} />
                  {t("查看任务")}
                </Button>
              ) : null}
              {output && (
                <Button
                  onClick={() => {
                    if (onLocateMessage)
                      locateOriginal({ messageId: output.id, messageSeq: output.seq });
                    else onMessage(output);
                  }}
                >
                  <Icon name="message" size={15} />
                  {t("查看消息 #{0}", { 0: output.seq })}
                </Button>
              )}
            </>
          )
        )
      }
    >
      {request && <OutputText key={request.id} content={visibleText(request)} inert />}
      {output && (
        <>
          <strong className="office-caption">
            {t("最近发言")} #{output.seq}
          </strong>
          {text.trim() ? (
            <OutputText
              key={output.id}
              reply
              content={text}
              onLocateMessage={onLocateMessage ? locateOriginal : undefined}
            />
          ) : !output.attachments?.length && !output.attachmentsCleared ? (
            <p data-office-reply className="office-text">
              {t("（暂无输出）")}
            </p>
          ) : null}
          {output.attachmentsCleared ? (
            <small data-office-reply className="message-attachments-cleared">
              {t("附件已清理")}
            </small>
          ) : output.attachments?.length ? (
            <div data-office-reply>
              {activityHistory?.authToken ? (
                <MessageAttachments
                  key={output.id}
                  studio
                  attachments={output.attachments}
                  base={activityHistory.base}
                  token={activityHistory.authToken}
                />
              ) : (
                <p className="office-text">{t("连接中…")}</p>
              )}
            </div>
          ) : null}
        </>
      )}
      {task && steps && steps.length ? (
        <TraceLog key={task.id} invocation={task} steps={steps} renderText={renderStepText} />
      ) : (
        !output && !request && <p className="office-text">{t("（暂无输出）")}</p>
      )}
    </AppDialog>,
    document.body,
  );
}

// 初次进入、退出放大、全景档再次复位共用同一个取景位置。矮屏可以向上滚动看窗景。
function fitOverview(area: HTMLElement) {
  const frame = roomFrame(area);
  const level = area.querySelector<HTMLElement>(".office-level");
  const levelRect = level?.getBoundingClientRect();
  const frameRect = frame.getBoundingClientRect();
  if (levelRect && levelRect.width > 0 && frameRect.width > 0) {
    const targetLeft = frameRect.left + (frameRect.width - levelRect.width) / 2;
    area.scrollLeft = Math.max(0, area.scrollLeft + levelRect.left - targetLeft);
  } else {
    area.scrollLeft = Math.max(0, (area.scrollWidth - area.clientWidth) / 2);
  }
  // 单层画面在取景框内放得下时，直接按首层画面在取景框中垂直居中（兼顾空房、有平移留白与多层大厅首层）。
  if (
    levelRect &&
    levelRect.height > 0 &&
    frameRect.height > 0 &&
    levelRect.height <= frameRect.height + 2
  ) {
    const targetTop = frameRect.top + (frameRect.height - levelRect.height) / 2;
    area.scrollTop = Math.max(0, area.scrollTop + levelRect.top - targetTop);
    return;
  }
  const first = area.querySelector<HTMLElement>(".office-station .office-art");
  const height = area.clientHeight;
  if (!first?.offsetHeight) {
    area.scrollTop = Math.max(0, (area.scrollHeight - height) / 2);
    return;
  }
  // 工作室的首席可能在圆桌侧面。按实际可见的名牌和整组工位居中，不把下方的名单算进来。
  if (area.closest('.agent-room[data-hall="false"][data-directory="false"]')) {
    const origin = area.getBoundingClientRect().top - area.scrollTop;
    let top = Infinity;
    let bottom = 0;
    for (const station of area.querySelectorAll(".office-station")) {
      const art = station.querySelector(".office-art")?.getBoundingClientRect();
      if (!art?.height) continue;
      const tag = station.querySelector(".office-tag")?.getBoundingClientRect();
      // 名牌收紧时仍为电脑上方留出一行空间，避免整排电脑移到原先的名牌处。
      const clearance = tag?.height && station.getAttribute("data-mode") === "desk" ? 15 : 0;
      top = Math.min(top, art.top - clearance, tag?.height ? tag.top : art.top);
      bottom = Math.max(bottom, art.bottom);
    }
    area.scrollTop = Math.max(0, Math.min(top - 3, (top + bottom - height) / 2) - origin);
    return;
  }
  const y = first.getBoundingClientRect().top - area.getBoundingClientRect().top + area.scrollTop;
  area.scrollTop =
    height < 225 || y + first.offsetHeight > height
      ? y - Math.max(23, (height - first.offsetHeight) / 2)
      : 0;
}

/** 场景里选着的入口、它在哪里 */
function focusedControl(area: HTMLElement, canvasAgent?: string) {
  const control = area.ownerDocument.activeElement;
  if (!(control instanceof HTMLButtonElement) || !area.contains(control)) return;
  const keyboard = control.matches(":focus-visible");
  // 窄屏下场景里的电脑和下方名单共用一个按钮，触屏回到实际点开的入口。
  const art =
    !keyboard && canvasAgent && control.dataset.agentId === canvasAgent
      ? control.querySelector(".office-art")?.getBoundingClientRect()
      : undefined;
  return { control, keyboard, rect: art?.height ? art : control.getBoundingClientRect() };
}

function revealFloorControl(area: HTMLElement, reason: "focus" | "restore", canvasAgent?: string) {
  const focused = focusedControl(area, canvasAgent);
  if (!focused) return;
  const { control, keyboard, rect } = focused;
  // 指针按下时不要挪动目标。转屏重新取景或弹窗关闭后，才检查原入口是否还点得到。
  if (!keyboard && reason === "focus") return;
  // 电视、便签、白板等也在浮层下，和工位一样要把键盘焦点移到可见范围内。
  const station = control.closest(".office-station");
  const frame = roomFrame(area);
  // 点选的看得见中心就行，露出来的一截放不下整个入口也按这一截算。
  const { x, y } = visibleFrame(area, keyboard ? rect : undefined);
  const height = y.end - y.start;
  // 浮层之间露出的入口可以直接点开。返回时如果原位仍能点到，就不必把它移回取景框。
  if (!keyboard && frame !== area) {
    const hit = area.ownerDocument.elementFromPoint(
      rect.left + rect.width / 2,
      rect.top + rect.height / 2,
    );
    if (hit && (station ?? control).contains(hit)) return;
  }
  // 原生 Tab 允许只露出一个角。键盘操作时还需保留底部短线和能放下的名牌。
  const tag = keyboard ? station?.querySelector(".office-tag")?.getBoundingClientRect() : undefined;
  const top =
    tag?.height && rect.bottom - tag.top <= height - 8 ? Math.min(tag.top, rect.top) : rect.top;
  const offset = (start: number, end: number, length: number) => {
    if (!keyboard) {
      const center = (start + end) / 2;
      if (center >= 0 && center < length) return 0;
      if (end - start > length - 8) return center - length / 2;
    }
    return end > length - 4 || end - start > length - 8 ? end - length + 4 : Math.min(0, start - 4);
  };
  area.scrollLeft += offset(rect.left - x.start, rect.right - x.start, x.end - x.start);
  area.scrollTop += offset(top - y.start, rect.bottom - y.start, height);
  // 全景时场景自己没得滚，放得很大时又比露出来的高：还在屏幕外的由外层补上。
  const outer = area.closest("#root");
  const now = outer && focusedControl(area, canvasAgent)?.rect;
  if (!now) return;
  outer.scrollLeft += offset(now.left, now.right, outer.clientWidth);
  outer.scrollTop += offset(now.top, now.bottom, outer.clientHeight);
}

// 记住放大时所选工位在场地里的位置。人自己平移后，按最新滚动量判断它在重排前
// 是否还露在取景框里，不等可能迟一帧的滚动事件，也不追着已经滚走的工位跑。
function deskPosition(area: HTMLElement) {
  const control = area.ownerDocument.activeElement;
  const station = control?.closest(".office-station");
  if (!control || !station || !area.contains(station)) return;
  const frame = roomFrame(area).getBoundingClientRect();
  const box = control.getBoundingClientRect();
  return {
    control,
    left: box.left - frame.left + area.scrollLeft,
    right: box.right - frame.left + area.scrollLeft,
    top: box.top - frame.top + area.scrollTop,
    bottom: box.bottom - frame.top + area.scrollTop,
    width: frame.width,
    height: frame.height,
  };
}

function scrolledAway(area: HTMLElement, desk: ReturnType<typeof deskPosition>) {
  return (
    desk &&
    desk.control === area.ownerDocument.activeElement &&
    (desk.right <= area.scrollLeft ||
      desk.left >= area.scrollLeft + desk.width ||
      desk.bottom <= area.scrollTop ||
      desk.top >= area.scrollTop + desk.height)
  );
}

// 视口、工位跨度或显示选项变化时才重算全景，不随任务进度或悬浮对话尺寸重置。
function useCamera(
  inlineNames: boolean,
  span: number,
  query: string,
  large: boolean,
  dense: boolean,
  fallback: boolean,
  dock: { on: boolean; scope: string },
) {
  const floor = useRef<HTMLDivElement>(null);
  const canvasAgent = useRef<string | undefined>(undefined);
  const [layout, setLayout] = useState<"wide" | "compact" | "short">("wide");
  const [minZoom, setMinZoom] = useState(0);
  const [finePointer, setFinePointer] = useState(
    () => window.matchMedia?.("(any-pointer: fine)").matches ?? false,
  );
  const { on: docked, scope } = dock;
  const {
    zoom,
    panned,
    autoFit,
    moved,
    changeZoom,
    resetZoom,
    markPanned,
    restorePanned,
    recordScroll,
    isExpectedScroll,
  } = useRoomZoom(floor, fitOverview, query, large, fallback, minZoom, scope);
  const autoFitRef = useRef(autoFit);
  autoFitRef.current = autoFit;
  const [cramped, setCramped] = useState(false);
  const [showLabels, setLabels] = useState(true);
  const labels = fallback || showLabels;
  // 矮屏全景里的密集工位只有二十多像素高。展开姓名时用名单，避免盖住后一排屏幕。
  const directory =
    fallback ||
    (zoom === 0 &&
      labels &&
      ((!inlineNames && layout === "compact") || (dense && layout === "short")));
  const pannable = !directory && !fallback && (docked || (finePointer && layout !== "short"));
  const canPanRef = useRef(pannable || zoom !== 0);
  canPanRef.current = pannable || zoom !== 0;
  const { panning, onPointerDown: startPan } = useRoomPan(
    floor,
    pannable || zoom !== 0,
    panned,
    markPanned,
    restorePanned,
  );
  const desk = useRef<ReturnType<typeof deskPosition>>(undefined);
  const lastZoom = useRef(zoom);
  function focusFloor(area: HTMLElement) {
    revealFloorControl(area, "focus");
    desk.current = zoom > 0 ? deskPosition(area) : undefined;
  }
  // 进展列往下最多排到对话窗口。长稿或用户拉高窗口后放不下两行，就换成右上角的提醒。
  // 换回来要多空出 8px。窗口上沿逐像素变化时会来回差不到 1px，没有余量就会反复切换。
  const crowd = useCallback(() => {
    const room = floor.current?.parentElement;
    const chat = room?.querySelector(".office-dock > .studio-chat")?.getBoundingClientRect();
    if (!room || !chat?.height) return setCramped(false);
    const free = chat.top - room.getBoundingClientRect().top;
    setCramped((was) => free < (was ? 176 : 168));
  }, []);
  const uncover = useCallback(() => uncoverEntry(floor.current?.closest(".chat-main")), []);
  useLayoutEffect(() => {
    const chat = floor.current?.parentElement?.querySelector(".office-dock > .studio-chat");
    if (!docked || !chat || typeof ResizeObserver === "undefined") return;
    crowd();
    const observer = new ResizeObserver(() => {
      crowd();
      uncover();
    });
    observer.observe(chat, { box: "border-box" });
    return () => observer.disconnect();
  }, [docked, scope, crowd, uncover]);
  /** 人把选着的入口滚出去了 */
  const away = useRef(false);
  useLayoutEffect(() => {
    const area = floor.current;
    if (!area) return;
    const pointer = window.matchMedia?.("(any-pointer: fine)");
    const frame = area.parentElement?.querySelector<HTMLElement>(".office-viewfinder");
    const stage = area.closest(".chat-views") ?? area.parentElement;
    const outer = area.closest("#root");
    if (!frame || !stage) return;
    let screen = screenOf(area);
    /** 选着的入口现在露着没有，露一点也算 */
    const shown = () => {
      const rect = focusedControl(area, canvasAgent.current)?.rect;
      if (!rect) return true;
      const { x, y } = visibleFrame(area);
      return rect.right > x.start && rect.left < x.end && rect.bottom > y.start && rect.top < y.end;
    };
    const scrolled = (event: Event) => {
      // 窗口正在变时，滚动位置是浏览器跟着挪的，不是人滚的
      if (JSON.stringify(screen) === JSON.stringify(screenOf(area))) away.current = !shown();
      if (event.currentTarget === area && !isExpectedScroll(area) && canPanRef.current) {
        markPanned();
      }
    };
    const arrive = () => {
      away.current = false;
    };
    // 选着入口时窗口、输入栏（说话的提示、出错的原因）又变大变小：原来看得见的留在看得见的地方，
    // 人自己滚走的不拉回来，横着滚走、竖着滚走都算。
    const follow = () => {
      const before = visibleFrame(area, undefined, screen);
      const { frame } = screen;
      screen = screenOf(area);
      if (away.current) {
        // 窗口变大，又露出来了，以后接着跟
        away.current = !shown();
        return;
      }
      const focused = focusedControl(area, canvasAgent.current);
      if (!focused) return;
      const now = visibleFrame(area, undefined, screen);
      const { left, right, top, bottom } = focused.rect;
      // 人滚回一截就恢复跟随。这时短线、甚至中心可能本来就在外面，
      // 窗口再缩小时也要认出刚丢了中心、或最后一截也看不见的情况。
      const lost = (axis: "x" | "y", start: number, end: number) => {
        const was = before[axis].end;
        const limit = now[axis].end;
        const center = (start + end) / 2;
        return (
          (start < was && start >= limit) ||
          (center < was && center >= limit) ||
          (focused.keyboard && end <= was + 1 && end > limit)
        );
      };
      if (
        frame.width !== screen.frame.width ||
        frame.height !== screen.frame.height ||
        lost("x", left, right) ||
        lost("y", top, bottom)
      ) {
        revealFloorControl(area, "restore", canvasAgent.current);
        recordScroll(area);
      }
    };
    const fit = () => {
      const house = area.querySelector<HTMLElement>(".office-house");
      const beforeHouse = !autoFitRef.current ? house?.getBoundingClientRect() : undefined;
      const beforeCenter =
        beforeHouse && beforeHouse.width > 0 && beforeHouse.height > 0
          ? {
              x: beforeHouse.left + beforeHouse.width / 2,
              y: beforeHouse.top + beforeHouse.height / 2,
            }
          : undefined;
      const bounds = stage.getBoundingClientRect();
      const inner = frame.getBoundingClientRect();
      const edges = [
        Math.max(0, inner.top - bounds.top),
        Math.max(0, bounds.right - inner.right),
        Math.max(0, bounds.bottom - inner.bottom),
        Math.max(0, inner.left - bounds.left),
      ];
      area.style.setProperty("--frame-insets", edges.map((n) => n + "px").join(" "));
      area.style.setProperty("--frame-top", edges[0] + "px");
      area.style.setProperty("--frame-right", edges[1] + "px");
      area.style.setProperty("--frame-bottom", edges[2] + "px");
      area.style.setProperty("--frame-left", edges[3] + "px");
      const frameWidth = frame.clientWidth || Math.max(0, bounds.width - edges[1]! - edges[3]!);
      const frameHeight = frame.clientHeight || Math.max(0, bounds.height - edges[0]! - edges[2]!);
      if (frameWidth > 0) area.style.setProperty("--frame-width", frameWidth + "px");
      else area.style.removeProperty("--frame-width");
      if (frameHeight > 0) area.style.setProperty("--frame-height", frameHeight + "px");
      else area.style.removeProperty("--frame-height");
      area.style.setProperty("--stage-width", bounds.width + "px");
      area.style.setProperty("--stage-height", bounds.height + "px");
      const across = frameWidth;
      const short = frameHeight < 225;
      const compact = across < (large ? 640 : 500);
      const fine = Boolean(pointer?.matches);
      setFinePointer(fine);
      const nextPannable = !directory && !fallback && (docked || (fine && !short));
      const pad = panPadding(frameWidth, frameHeight, nextPannable);
      area.style.setProperty("--pan-pad-x", pad.x + "px");
      area.style.setProperty("--pan-pad-y", pad.y + "px");
      // 桌面全景两侧都留出缩放空间。小画幅和纯触屏保留原下限，避免缩小工位点击区。
      setMinZoom(fine && !short && across >= 640 ? -1 : 0);
      setLayout(short ? "short" : compact ? "compact" : "wide");
      if (docked) crowd();
      // 缩放切换名单时会重新订阅，初次回调不能用先前的焦点覆盖手势落点。
      if (autoFitRef.current) {
        fitOverview(area);
        recordScroll(area);
        screen = screenOf(area);
        revealFloorControl(area, "restore", canvasAgent.current);
        recordScroll(area);
        desk.current = undefined;
      } else {
        if (beforeCenter && house) {
          const afterHouse = house.getBoundingClientRect();
          if (afterHouse.width > 0 && afterHouse.height > 0) {
            const dx = afterHouse.left + afterHouse.width / 2 - beforeCenter.x;
            const dy = afterHouse.top + afterHouse.height / 2 - beforeCenter.y;
            if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
              area.scrollLeft += dx;
              area.scrollTop += dy;
              recordScroll(area);
            }
          }
        }
        const { width, height } = screen.frame;
        follow();
        // 工位数量改变也会重新订阅。保留重排前的位置，供下一个布局效果判断是否要补滚。
        if (desk.current && (width !== screen.frame.width || height !== screen.frame.height))
          desk.current = deskPosition(area);
      }
      if (docked) uncover();
    };
    fit();
    const observe = (update: () => void, ...targets: (Element | null)[]) => {
      if (typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(update);
      for (const target of targets) if (target) observer.observe(target);
      return observer;
    };
    const observers = [
      observe(fit, frame, stage),
      // 矮到最小高度以下时，取景框不再跟着变，只有外层变小
      observe(follow, area.querySelector(".office-clearance"), outer),
    ];
    area.addEventListener("focusin", arrive);
    for (const scroller of [area, outer]) scroller?.addEventListener("scroll", scrolled);
    pointer?.addEventListener?.("change", fit);
    return () => {
      for (const observer of observers) observer?.disconnect();
      area.removeEventListener("focusin", arrive);
      for (const scroller of [area, outer]) scroller?.removeEventListener("scroll", scrolled);
      pointer?.removeEventListener?.("change", fit);
    };
  }, [
    query,
    large,
    directory,
    fallback,
    span,
    labels,
    docked,
    crowd,
    uncover,
    markPanned,
    recordScroll,
    isExpectedScroll,
  ]);
  // 有人开工、离开或缩放后工位会挪位，选中的那个可能刚好挪到窗口后面。
  useLayoutEffect(() => {
    const area = floor.current;
    const before = desk.current;
    const after = area && zoom > 0 ? deskPosition(area) : undefined;
    // 捏合、滚轮缩放以手势的落点为准。同一档下位置确实改变了才补滚。
    if (
      area &&
      before &&
      after &&
      lastZoom.current === zoom &&
      before.control === after.control &&
      (Math.abs(before.left - after.left) > 1 || Math.abs(before.top - after.top) > 1) &&
      !scrolledAway(area, before)
    ) {
      revealFloorControl(area, "restore", canvasAgent.current);
      recordScroll(area);
    }
    desk.current = after;
    lastZoom.current = zoom;
    if (docked) uncover();
  });
  return {
    floor,
    focusFloor,
    canvasAgent,
    zoom,
    minZoom,
    moved,
    pannable,
    panning,
    startPan,
    changeZoom,
    resetZoom,
    directory,
    cramped,
    labels,
    setLabels,
  };
}

// 停靠时的占位框按设定的尺寸摆放，取景只看它。长稿把窗口撑高时不会跟着挪动房间。
function ChatPlace({ docked, children }: { docked: boolean; children: ReactNode }) {
  return docked ? <div className="office-dock">{children}</div> : children;
}

export default function AgentRoom(props: RoomProps) {
  const {
    roomId,
    sessionId,
    username,
    isOwner,
    participants,
    messages,
    invocations,
    tasks,
    busyElsewhere,
    pendingApprovals,
    onMessage,
    onLocateMessage,
    onTask,
    traces,
  } = props;

  const locale = getLocale();
  const index = useMemo(
    () => indexSceneMessages({ roomId, sessionId, messages, pendingApprovals }),
    [roomId, sessionId, messages, pendingApprovals],
  );
  const { seats, singles, tables, waiting, details, hasAgents } = useMemo(
    () =>
      roomScene(
        {
          roomId,
          sessionId,
          username,
          isOwner,
          participants,
          messages,
          invocations,
          tasks,
          busyElsewhere,
          pendingApprovals,
        },
        index,
      ),
    [
      index,
      roomId,
      sessionId,
      username,
      isOwner,
      participants,
      messages,
      invocations,
      tasks,
      busyElsewhere,
      pendingApprovals,
      locale,
    ],
  );
  const chatScope = JSON.stringify([props.activityScope, roomId, sessionId, username]);
  const roomRef = useRef<HTMLElement>(null);
  const chat = useStudioChat(chatScope, roomRef);
  const docked = chat.wide && Boolean(onLocateMessage);
  const [query, setQuery] = useState("");
  const [id, setId] = useState<string>();
  const [outputLeft, setOutputLeft] = useState(false);
  const [resultId, setResultId] = useState<string>();
  const [visibleOutput, setVisibleOutput] = useState<string>();
  const { completed, badges, acknowledge, restoring, restoreFailed, retryRestore } =
    useRoomActivity(props, index, id, details, resultId, visibleOutput);
  // 同一个人多条完成结果只保留一个工位。新工作优先，旧结果仍可从电视逐条查看。
  const held = new Map(completed.map((s) => [s.agent.id, s] as const).reverse());
  for (const seat of seats) held.delete(seat.agent.id);
  const [activityOpen, setActivityOpen] = useState(false);
  const [appearance, setAppearance] = useState<string>();
  const editing = appearance ? (details.get(appearance) ?? held.get(appearance)) : undefined;
  const [menu, setMenu] = useState<MemberPoint>();
  const member = menu
    ? (seats.find((s) => s.agent.id === menu.id) ?? held.get(menu.id))
    : undefined;
  const longPress = useLongPress();
  const hold = useRef<ReactPointerEvent<HTMLDivElement> | null>(null);
  const { choices, save } = useDeskLooks(
    "superhive.desk." + JSON.stringify([props.activityScope, roomId, username]),
  );
  const activityButton = useRef<HTMLButtonElement>(null);
  const activityOrigin = useRef<HTMLButtonElement | null>(null);
  const lighting = useRoomLighting(
    Boolean(
      props.messageOpen || id || resultId || activityOpen || editing || (chat.open && !chat.wide),
    ),
    roomRef,
  );
  const [pendingOpen, setPendingOpen] = useState(false);
  const pendingButton = useRef<HTMLButtonElement>(null);
  const key = query.trim().toLocaleLowerCase();
  const matches = (seat: Seat) => seat.agent.username.toLocaleLowerCase().includes(key);
  const filtered = [...singles, ...held.values()].filter(matches);
  const visibleTables = tables.flatMap((table) => {
    const seats = table.seats.filter(matches);
    return seats.length
      ? [{ ...table, seats, speech: seats.some((seat) => seat.speaker) ? table.speech : undefined }]
      : [];
  });
  const { large, dense, levels } = floorPlan(visibleTables, filtered);
  const span = large ? 0 : studioSpan(levels[0]!);
  const { scene, failed, retry } = useScenery(lighting.dark, large, props.initialActors);
  const {
    floor,
    focusFloor,
    canvasAgent,
    zoom,
    minZoom,
    moved,
    pannable,
    panning,
    startPan,
    changeZoom,
    resetZoom,
    directory,
    cramped,
    labels,
    setLabels,
  } = useCamera(
    visibleTables.length
      ? visibleTables.length === 1 && !filtered.length && visibleTables[0]!.seats.length <= 3
      : filtered.length <= 4,
    span,
    key,
    large,
    dense,
    failed && !scene,
    { on: docked, scope: chatScope },
  );
  // 左上角的进展已经包含各种提醒。对话收起或窗口太高时没有这一列，提醒改用右上角的按钮。
  const tracking = docked && chat.open && !cramped;
  if (pendingOpen && (!waiting.length || tracking)) setPendingOpen(false);
  const result = resultId ? completed.find((s) => s.task.id === resultId) : undefined;
  const selected = resultId ? result : id ? details.get(id) : undefined;
  const recent = completed[0];
  const overviewButton = useRef<HTMLButtonElement>(null);
  const focusedEntry = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const entry = focusedEntry.current;
    if (!entry || entry.isConnected) return;
    focusedEntry.current = null;
    // 尚未打开就被另一端处理掉时，回到全景按钮，不把下一次回车交给另一个人。
    if (
      !pendingOpen &&
      !selected &&
      !activityOpen &&
      !editing &&
      document.activeElement === document.body
    ) {
      returnFocus(overviewButton.current);
    }
  }, [
    seats,
    waiting,
    pendingOpen,
    selected,
    activityOpen,
    editing,
    completed,
    restoreFailed,
    tracking,
  ]);
  const openedFrom = useReturnFocusOnClose(
    pendingOpen || activityOpen || Boolean(selected || editing || props.messageOpen),
    (agent) =>
      (agent === "activity"
        ? activityOrigin.current?.isConnected
          ? activityOrigin.current
          : activityButton.current
        : null) ??
      (!agent ? pendingButton.current : null) ??
      [...(floor.current?.querySelectorAll<HTMLElement>(".office-screen") ?? [])].find(
        (el) => el.dataset.agentId === agent,
      ) ??
      pendingButton.current ??
      // 从待处理列表打开的请求结束后，别因聚焦无关工位把镜头拉走。
      (agent ? floor.current?.querySelector<HTMLElement>(".office-screen") : null) ??
      floor.current?.parentElement?.querySelector<HTMLElement>(
        ".office-camera button:enabled, .office-retry button",
      ) ??
      floor.current?.closest(".chat-panel")?.querySelector<HTMLElement>(".room-view-toggle"),
  );
  useEffect(() => {
    if (id && !selected) setId(undefined);
    if (resultId && !result) setResultId(undefined);
    if (appearance && !editing) setAppearance(undefined);
    if (menu && !member) setMenu(undefined);
  }, [id, selected, resultId, result, appearance, editing, menu, member]);
  // AppDialog 可能已经自行还焦点。等两种回焦路径都结束后，按实际焦点检查位置。
  useEffect(() => {
    if (!id && !activityOpen && floor.current) {
      revealFloorControl(floor.current, "restore", canvasAgent.current);
    }
  }, [floor, canvasAgent, id, activityOpen]);

  // 结果行只能向上借用场地高度，不能越过工具栏。筛选、提醒和终端都会改变可用空间。
  const hasReplay = Boolean(recent || restoring || restoreFailed);
  useLayoutEffect(() => {
    const area = floor.current;
    const main = area?.closest<HTMLElement>(".chat-main");
    if (!hasReplay || !area || !main) return;
    const viewport = roomFrame(area);
    const measure = () =>
      main.style.setProperty("--studio-floor-height", `${viewport.clientHeight}px`);
    // 首次立即限高。后续调整放在观察回调之外，避免同轮触发更浅层的输入栏观察器。
    measure();
    let frame = 0;
    const resize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    observer?.observe(viewport);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      main.style.removeProperty("--studio-floor-height");
    };
  }, [floor, hasReplay]);

  function locate(seat: Seat) {
    if (seat.request) onMessage(seat.request);
    else if (seat.task) onTask(seat.task);
  }
  const inspect = useCallback(
    (agent: string, fromCanvas: boolean, screen: HTMLElement) => {
      canvasAgent.current = fromCanvas ? agent : undefined;
      // 打开时选另一侧，之后席位重排不挪动读到一半的面板。
      const rect = screen.getBoundingClientRect();
      setOutputLeft(rect.left + rect.width / 2 > window.innerWidth / 2);
      openedFrom(agent);
      setId(agent);
    },
    [canvasAgent, openedFrom],
  );
  function showActivity(trigger: HTMLButtonElement) {
    activityOrigin.current = trigger;
    openedFrom("activity");
    setActivityOpen(true);
  }
  function openResult(seat: CompletedSeat) {
    openedFrom("activity");
    setActivityOpen(false);
    setResultId(seat.task.id);
    setOutputLeft(false);
  }
  const restoreMenuFocus = useCallback(() => {
    returnFocus(menu?.anchor.isConnected ? menu.anchor : overviewButton.current);
  }, [menu]);
  const inspectResult = (agent: string, fromCanvas: boolean, screen: HTMLElement) => {
    const item = held.get(agent);
    if (!item) return;
    canvasAgent.current = fromCanvas ? agent : undefined;
    const rect = screen.getBoundingClientRect();
    activityOrigin.current = activityButton.current;
    openResult(item);
    setOutputLeft(rect.left + rect.width / 2 > window.innerWidth / 2);
  };
  // 场景筛选只隐藏工位，不应让成员列表把待查看结果替换成无关的最近发言。
  const { onDesks } = props;
  const lookFor = (agent: Seat["agent"]) => choices.get(agent.id) ?? automaticLook(agent);
  const deskRows =
    onDesks &&
    JSON.stringify(
      [...seats.filter(matches), ...held.values()].map(({ agent }) => [agent.id, lookFor(agent)]),
    );
  const atlas = scene?.atlas.src;
  useLayoutEffect(() => {
    if (!onDesks || !deskRows) return;
    onDesks({ atlas, rows: new Map(JSON.parse(deskRows)) });
    return () => onDesks(undefined);
  }, [onDesks, deskRows, atlas]);
  useImperativeHandle(props.openDeskRef, () => (agent) => {
    const screen = Array.from(
      floor.current?.querySelectorAll<HTMLButtonElement>(".office-screen") ?? [],
    ).find((el) => el.dataset.agentId === agent);
    if (!screen) {
      const item = held.get(agent);
      if (!item) return false;
      // 与底部待查看入口相同，按实际交付打开，不修改场景筛选。
      activityOrigin.current = activityButton.current;
      openResult(item);
      return true;
    }
    if (held.has(agent)) inspectResult(agent, true, screen);
    else inspect(agent, true, screen);
    return true;
  });
  const station = ({ seat, spot: [x, bottom, size], mirror, nearSide }: PlacedSeat) => (
    <Station
      key={seat.agent.id}
      agent={seat.agent}
      mode={seat.mode}
      label={seat.label}
      error={seat.error}
      attention={seat.attention}
      speaker={seat.speaker}
      working={seat.working}
      x={x}
      bottom={bottom}
      size={size}
      mirror={mirror}
      nearSide={nearSide}
      directory={directory}
      {...lighting}
      atlas={scene?.atlas}
      locate={seat.attention ? () => locate(seat) : undefined}
      inspect={held.has(seat.agent.id) ? inspectResult : inspect}
      menu={setMenu}
      longPress={longPress}
      update={held.has(seat.agent.id) ? "done" : badges.get(seat.agent.id)}
      appearance={lookFor(seat.agent)}
    />
  );
  const tableArt = (spot: Spot) => (
    <div className="office-coffee" style={place(spot)}>
      <Artwork {...lighting} atlas={scene?.atlas} part="table" />
    </div>
  );
  // 停靠时放到右上角，挨着工具条。其他布局仍在输入栏上方。
  const replay = (
    <>
      {restoreFailed ? (
        <Button size="sm" className="office-replay office-restore-retry" onClick={retryRestore}>
          {t("重试加载待查看的结果")}
        </Button>
      ) : restoring ? (
        <span className="office-replay" role="status">
          {t("正在加载待查看的结果…")}
        </span>
      ) : null}
      {recent && !tracking && (
        <Button
          size="sm"
          className="office-replay"
          aria-haspopup="dialog"
          onClick={(e) => {
            activityOrigin.current = activityButton.current;
            if (completed.length > 1) showActivity(e.currentTarget);
            else openResult(recent);
          }}
        >
          <Icon name="check" size={14} />
          <bdi>{recent.agent.username}</bdi>
          {t("{0} 个结果待查看", { 0: completed.length })}
        </Button>
      )}
    </>
  );
  const labelsButton = (
    <IconButton
      key="labels"
      size={docked ? "md" : "sm"}
      label={labels ? t("隐藏名牌") : t("显示名牌")}
      onClick={() => setLabels(!labels)}
    >
      <Icon name={labels ? "eye" : "eye-off"} size={docked ? 18 : 16} />
    </IconButton>
  );
  const zoomOut = (
    <IconButton
      key="out"
      size={docked ? "md" : "sm"}
      label={t("缩小")}
      disabled={zoom === minZoom}
      onClick={() => changeZoom(Math.ceil(zoom) - 1)}
    >
      <Icon name="minus" size={docked ? 18 : 16} />
    </IconButton>
  );
  const overview = (
    <IconButton
      key="fit"
      ref={overviewButton}
      size={docked ? "md" : "sm"}
      className="office-reset"
      data-moved={moved || undefined}
      label={t("房间全景")}
      onClick={resetZoom}
    >
      <Icon name="maximize" size={docked ? 17 : 15} />
    </IconButton>
  );
  const zoomIn = (
    <IconButton
      key="in"
      size={docked ? "md" : "sm"}
      label={t("放大")}
      disabled={zoom === 3}
      onClick={() => changeZoom(Math.floor(zoom) + 1)}
    >
      <Icon name="plus" size={docked ? 18 : 16} />
    </IconButton>
  );
  return (
    <section
      ref={roomRef}
      aria-label={t("3D 房间")}
      className="agent-room"
      onFocusCapture={({ target }) => {
        focusedEntry.current =
          target === pendingButton.current ||
          target.closest(
            ".office-station,.office-replay,.office-object,.office-restore-retry,.office-tracker",
          )
            ? target
            : null;
      }}
      onBlurCapture={({ target }) => {
        if (target.isConnected) focusedEntry.current = null;
      }}
      aria-busy={!scene && !failed}
      data-directory={directory}
      data-desks={!visibleTables.length ? filtered.length : undefined}
      data-hall={large}
      data-dense={dense}
      data-labels={labels}
      data-zoom={zoom}
      data-zoomed={zoom > 0 ? "" : undefined}
      data-pannable={pannable || undefined}
      data-panning={panning || undefined}
      data-dock={docked ? (chat.open ? "open" : "folded") : undefined}
      data-scenery={scene ? "ready" : failed ? "error" : "loading"}
    >
      <style>
        {roomStyles}
        {panelStyles}
        {extras}
        {chatStyles}
        {dockStyles}
      </style>
      <div className="office-tools">
        {waiting.length > 0 && !tracking && (
          <Button
            ref={pendingButton}
            size="sm"
            aria-expanded={pendingOpen}
            aria-haspopup="dialog"
            onClick={() => {
              if (!pendingOpen) openedFrom("");
              setPendingOpen(!pendingOpen);
            }}
          >
            <Icon name="bell" size={14} />
            {t("{0} 个待处理", { 0: waiting.length })}
          </Button>
        )}
        {pendingOpen && (
          <PendingTasks
            waiting={waiting}
            anchor={pendingButton}
            close={() => setPendingOpen(false)}
            locate={(seat) => {
              setPendingOpen(false);
              locate(seat);
            }}
            inspect={(agent) => {
              setPendingOpen(false);
              setOutputLeft(false);
              setId(agent);
            }}
          />
        )}
        {(seats.length + held.size > SELECT_FILTER_THRESHOLD || query) && (
          <Input
            size="sm"
            type="search"
            value={query}
            prefix={<Icon name="search" size={14} />}
            aria-label={t("筛选 Agent")}
            placeholder={t("筛选 Agent")}
            onClear={() => setQuery("")}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
        {docked && replay}
        {/* 停靠时三组入口合成右侧一条，其他布局仍按原来的顺序排在顶部。 */}
        <div className="office-bar" data-tooltip-side={docked ? "left" : undefined}>
          {props.navigation && (
            <nav className="studio-rail" aria-label={t("快捷操作")}>
              {props.navigation}
            </nav>
          )}
          <div className="office-actions">
            <span className="office-counter">
              <IconButton
                size={docked ? "md" : "sm"}
                className="office-pulse"
                ref={activityButton}
                label={t("房间动态")}
                aria-haspopup="dialog"
                onClick={(e) => showActivity(e.currentTarget)}
              >
                <Icon name="tv" size={docked ? 18 : 16} />
              </IconButton>
              {(completed.length > 0 || badges.size > 0) && (
                <span className="office-count">{completed.length + badges.size}</span>
              )}
            </span>
            {onLocateMessage && chat.trigger}
            {docked && (!failed || scene) && labelsButton}
          </div>
          {(!failed || scene) && (
            <div className="office-camera">
              {!docked && labelsButton}
              {/* 竖排时放大在上、缩小在下，焦点顺序跟着画面走。 */}
              {docked ? [zoomIn, overview, zoomOut] : [zoomOut, overview, zoomIn]}
            </div>
          )}
        </div>
      </div>
      {tracking && (
        <StudioTracker
          waiting={waiting.filter(matches)}
          completed={completed.filter(matches)}
          seats={seats.filter(matches)}
          messages={index.byId}
          atlas={atlas}
          lookFor={lookFor}
          locate={locate}
          read={openResult}
          inspect={(seat) => {
            openedFrom(seat.agent.id);
            setOutputLeft(false);
            setId(seat.agent.id);
          }}
        />
      )}
      {onLocateMessage && (docked || chat.open) && (
        <ChatPlace docked={docked}>
          <StudioChat
            key={chatScope}
            chat={chat}
            roomId={roomId}
            sessionId={sessionId}
            messages={messages}
            participants={participants}
            username={username}
            atlas={atlas}
            choices={choices}
            onLocate={onLocateMessage}
          />
        </ChatPlace>
      )}
      {failed && (
        <div role="alert" className="office-retry">
          {t("3D 房间加载失败，请重试")}
          <Button size="sm" onClick={retry}>
            {t("重试")}
          </Button>
        </div>
      )}
      {!scene && !failed && (
        <span className="office-loading" role="status">
          {t("正在加载 3D 房间")}
        </span>
      )}
      <div className="office-viewfinder" aria-hidden="true" />
      <div
        className="office-floor"
        ref={floor}
        onPointerDownCapture={(event) => {
          if (event.pointerType !== "touch") return;
          // 第二根手指可能按在背景上，不能在捏合到一半时打开第一根手指下面的菜单。
          if (event.isPrimary) hold.current = event;
          else if (hold.current) longPress.onPointerCancel(hold.current);
        }}
        onPointerUpCapture={() => {
          hold.current = null;
        }}
        onPointerCancelCapture={() => {
          hold.current = null;
        }}
        onFocus={(event) => focusFloor(event.currentTarget)}
        onPointerDown={startPan}
      >
        <div className="office-canvas">
          <div
            className="office-levels"
            style={{ "--studio-span": span || undefined, "--room-zoom": zoom } as CSSProperties}
          >
            {levels.map((level, index) => (
              <div className="office-level" key={index}>
                <div className="office-layout">
                  <div
                    className="office-house"
                    aria-hidden="true"
                    style={{ backgroundImage: scene ? 'url("' + scene.room.src + '")' : undefined }}
                  />
                  {!large && scene && (
                    <div className="office-objects">
                      <RoomObjects
                        open={showActivity}
                        board={props.onBoard}
                        count={completed.length + badges.size}
                      />
                    </div>
                  )}
                  {level.coffee && tableArt(level.coffee)}
                  {level.meetings.map(({ table, stations }) => (
                    <div className="office-meeting" key={stations[0]!.seat.agent.id}>
                      {stations.map(station)}
                      {tableArt(table)}
                      <span
                        className="office-table-note"
                        style={{
                          width: table[2] / 10 + "cqw",
                          left: table[0] / 10 + "cqw",
                          top: (table[1] - table[2] * 0.45) / 10 + "cqw",
                        }}
                      >
                        <span className="office-discussion">
                          <span>{t("讨论中 · {0} 人", { 0: stations.length })}</span>
                          <span>{t("讨论中")}</span>
                          <Icon name="message" size={10} />
                        </span>
                      </span>
                    </div>
                  ))}
                  {level.stations.map(station)}
                </div>
                {level.meetings.map(
                  ({ speech }) =>
                    speech && (
                      <Button
                        key={speech.id}
                        size="sm"
                        className="office-speech"
                        onClick={() => onMessage(speech)}
                      >
                        <Icon name="message" size={14} />
                        <span>
                          <b>{speech.senderName}</b>{" "}
                          {plainPreview(visibleText(speech)).slice(0, 160)}
                        </span>
                      </Button>
                    ),
                )}
              </div>
            ))}
            <div className="office-clearance" aria-hidden="true" />
          </div>
        </div>
      </div>
      {!docked && replay}
      {menu && member && (
        <ContextMenu
          menu={{
            ...menu,
            title: member.agent.username,
            keepFocusOnBlank: true,
            scrollable: true,
            onReturnFocus: restoreMenuFocus,
            items: [
              {
                label: t("查看输出"),
                onSelect: () =>
                  (held.has(menu.id) ? inspectResult : inspect)(menu.id, false, menu.anchor),
              },
              {
                label: t("更换工位形象…"),
                onSelect: () => {
                  openedFrom(menu.id);
                  setAppearance(menu.id);
                },
              },
              ...(props.memberActions?.(member.agent) ?? []),
            ],
          }}
          onClose={() => setMenu(undefined)}
        />
      )}
      {editing && (
        <DeskAppearance
          seat={editing}
          key={editing.agent.id}
          atlas={scene?.atlas}
          choice={choices.get(editing.agent.id)}
          save={save}
          close={() => setAppearance(undefined)}
        />
      )}
      {activityOpen && (
        <StudioActivity
          seats={seats}
          completed={completed}
          badges={badges}
          restoring={restoring}
          retry={restoreFailed ? retryRestore : undefined}
          read={openResult}
          close={() => setActivityOpen(false)}
          inspect={(seat) => {
            setActivityOpen(false);
            setOutputLeft(false);
            setId(seat.agent.id);
          }}
          board={
            props.onBoard
              ? (page) => {
                  if (activityButton.current) {
                    setActivityOpen(false);
                    props.onBoard?.(page, activityButton.current);
                  }
                }
              : undefined
          }
        />
      )}
      {!filtered.length && !visibleTables.length && !restoring && !restoreFailed && (
        <p className="office-empty" role="status">
          {key
            ? t("没有匹配的 Agent")
            : hasAgents
              ? t("当前没有 Agent 在工作")
              : t("房间里还没有 Agent")}
        </p>
      )}
      {selected && (
        <Output
          seat={selected}
          left={outputLeft}
          activityHistory={props.activityHistory}
          traces={traces}
          onMessage={onMessage}
          onLocateMessage={onLocateMessage}
          onTask={onTask}
          onVisible={setVisibleOutput}
          close={() => {
            if (result && result.output.id === visibleOutput) acknowledge(result);
            setVisibleOutput(undefined);
            setResultId(undefined);
            setId(undefined);
          }}
        />
      )}
    </section>
  );
}
