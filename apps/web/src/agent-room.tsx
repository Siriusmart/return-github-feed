import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChatMessage, Invocation, TraceStep } from "@superhive/protocol";
import {
  indexSceneMessages,
  roomScene,
  type RoomSceneData,
  type Seat,
  type Table,
} from "./agent-room-state";
import { drawSeat, drawTable, drawWall } from "./agent-room-art";
import { Icon } from "./app-icons";
import { AppDialog } from "./app-dialog";
import { AvatarGlyph } from "./avatar";
import { Button } from "./button";
import { useReturnFocusOnClose } from "./focus-return";
import { getLocale, t } from "./i18n";
import { Input } from "./input";
import { TraceLog } from "./live-trace";
import { stripLeadingQuote } from "./message-quote";
import { Pressable } from "./pressable";
import { SELECT_FILTER_THRESHOLD } from "./select";
import { messageBodyContent } from "./server-text";
import { Tooltip } from "./tooltip";
// 与按需加载的模块一起交付。单独预加载的样式失败后，Vite 重试可能跳过该请求。
import roomStyles from "./styles/agent-room.css?inline";

type RoomProps = RoomSceneData & {
  traces?: ReadonlyMap<string, TraceStep[]>;
  onMessage: (message: ChatMessage) => void;
  onTask: (task: Invocation) => void;
};

const darkTheme = () => document.documentElement.dataset.theme === "dark";
const visibleText = (message: ChatMessage) => stripLeadingQuote(messageBodyContent(message));

// 每个房间一只时钟，用可见的动态席位数限频。进度事件和打字不经过动画循环。
type DrawFrame = (seconds: number, visible: number) => void;
function createClock() {
  const active = new Set<DrawFrame>();
  let timer: number;
  function next() {
    timer = window.setTimeout(
      () => {
        if (!document.hidden) {
          const seconds = performance.now() / 1000;
          for (const draw of active) draw(seconds, active.size);
        }
        if (active.size) next();
      },
      active.size > 24 ? 125 : active.size > 12 ? 90 : 65,
    );
  }
  return (draw: DrawFrame) => {
    if (!active.size) next();
    active.add(draw);
    return () => {
      active.delete(draw);
      if (!active.size) window.clearTimeout(timer);
    };
  };
}

const allowMotion = () =>
  document.documentElement.dataset.reduceMotion !== "true" &&
  window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches;

function useRoomLighting(covered: boolean) {
  const [clock] = useState(createClock);
  const [dark, setDark] = useState(darkTheme);
  const [motion, setMotion] = useState(allowMotion);
  const [hidden, setHidden] = useState(document.hidden);
  useEffect(() => {
    const update = () => {
      setDark(darkTheme());
      setMotion(allowMotion());
      setHidden(document.hidden);
    };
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
      theme.disconnect();
      media?.removeEventListener?.("change", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return { dark, hidden, animate: !covered && motion ? clock : undefined };
}

const Artwork = memo(function Artwork({
  part,
  dark,
  hidden,
  animate,
  working = false,
  name = "",
  attention = false,
  speaker = false,
  error = false,
  mirror = false,
}: {
  part: Seat["mode"] | "wall" | "table";
  working?: boolean;
  name?: string;
  attention?: boolean;
  speaker?: boolean;
  error?: boolean;
  mirror?: boolean;
} & ReturnType<typeof useRoomLighting>) {
  const ref = useRef<HTMLCanvasElement>(null);
  const painted = useRef<{ key: string; draw?: DrawFrame } | undefined>(undefined);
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
    const wide = part === "wall" || part === "table";
    let stop: (() => void) | undefined;
    let disposed = false;
    let observer: IntersectionObserver | ResizeObserver | undefined;
    const paint = () => {
      if (disposed || document.hidden) return;
      const w = wide ? canvas.clientWidth : 164;
      const h = part === "wall" ? 118 : part === "table" ? 62 : 136;
      const key = [part, dark, attention, speaker, error, mirror, working, w, name].join("/");
      const last = painted.current;
      if (!w || last?.key === key) return;
      const c = canvas.getContext("2d");
      if (!c) return;
      const ratio = Math.min(2, Math.max(1.5, window.devicePixelRatio));
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
      c.scale(ratio, ratio);
      if (part === "wall") drawWall(c, w, dark);
      else if (part === "table") drawTable(c, w, dark);
      else {
        const draw = drawSeat(c, name, part, attention, speaker, error, dark, mirror, working);
        painted.current = { key, draw };
        return;
      }
      painted.current = { key };
    };
    const show = (visible: boolean) => {
      stop?.();
      stop = undefined;
      if (!visible || disposed || document.hidden) return;
      paint();
      const draw = painted.current?.draw;
      if (draw && animate) stop = animate(draw);
    };
    // 第一次进视口才分配像素，滚出视口就从时钟取消订阅。
    if (!wide && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(([entry]) => show(Boolean(entry?.isIntersecting)), {
        root: canvas.closest(".office-floor"),
      });
      observer.observe(canvas);
    } else if (wide && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(paint);
      observer.observe(canvas);
    } else show(true);
    return () => {
      disposed = true;
      observer?.disconnect();
      stop?.();
    };
  }, [part, dark, hidden, animate, name, attention, speaker, error, mirror, working]);
  return (
    <canvas ref={ref} width={1} height={1} className={`office-art ${part}`} aria-hidden="true" />
  );
});

function nameTag(seat: Seat) {
  const { agent, label } = seat;
  return (
    <>
      <span className="office-avatar" aria-hidden="true">
        <AvatarGlyph
          type="agent"
          name={agent.username}
          provider={agent.provider}
          avatar={agent.avatar}
        />
      </span>
      <b>{agent.username}</b>
      <span className="office-state">
        {seat.attention || seat.error ? "! " : ""}
        {label}
      </span>
    </>
  );
}

function Station({
  seat,
  lighting,
  mirror,
  inspect,
  locate,
}: {
  seat: Seat;
  lighting: ReturnType<typeof useRoomLighting>;
  mirror: boolean;
  inspect: () => void;
  locate: () => void;
}) {
  const { agent, mode, label, attention, speaker, error } = seat;
  const action = t("查看 {0} 的输出", { 0: agent.username });
  const status = agent.username + " · " + label;
  return (
    <div
      className="office-station"
      data-mode={mode}
      data-state={attention ? "attention" : error ? "error" : speaker ? "speaker" : undefined}
    >
      {attention && (
        <Tooltip content={status}>
          <Pressable className="office-tag" aria-label={status} onClick={locate}>
            {nameTag(seat)}
          </Pressable>
        </Tooltip>
      )}
      <Tooltip content={action}>
        <Pressable
          className="office-screen"
          aria-haspopup="dialog"
          aria-label={action + " · " + label}
          data-agent-id={agent.id}
          onClick={inspect}
        >
          {!attention && <span className="office-tag">{nameTag(seat)}</span>}
          <Artwork
            {...lighting}
            part={mode}
            working={seat.working}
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
}

function Output({
  seat,
  traces,
  locate,
  onMessage,
  onTask,
  close,
}: Pick<RoomProps, "traces" | "onMessage" | "onTask"> & {
  seat: Seat;
  locate: () => void;
  close: () => void;
}) {
  const { agent, output, task, request, attention } = seat;
  const steps = task && !task.messageRecalled && traces?.get(task.id);
  const dialog = useRef<HTMLDivElement>(null);
  // 撤回消息、替换步骤或收回查看权限都可能移除焦点所在的控件。
  useLayoutEffect(() => {
    if (document.activeElement === document.body) dialog.current?.focus({ preventScroll: true });
  }, [output, task, request, attention, steps]);
  return createPortal(
    <AppDialog
      dialogRef={dialog}
      tabThroughButtons
      size="sm"
      title={t("{0} 的输出", { 0: agent.username })}
      onClose={close}
      footer={
        (attention || task || output) && (
          <>
            {attention ? (
              <Button variant="primary" onClick={locate}>
                {seat.label}
              </Button>
            ) : task ? (
              <Button onClick={() => onTask(task)}>{t("查看任务")}</Button>
            ) : null}
            {output && (
              <Button onClick={() => onMessage(output)}>
                {t("查看消息 #{0}", { 0: output.seq })}
              </Button>
            )}
          </>
        )
      }
    >
      {request && <p className="office-text">{visibleText(request)}</p>}
      {output && (
        <>
          <strong className="office-caption">
            {t("最近发言")} #{output.seq}
          </strong>
          <p className="office-text">{visibleText(output)}</p>
          {output.attachments?.map((file) => (
            <p className="office-text" key={file.id}>
              {file.name}
            </p>
          ))}
        </>
      )}
      {task && steps && steps.length ? (
        <TraceLog key={task.id} invocation={task} steps={steps} />
      ) : (
        !output && !request && <p className="office-text">{t("（暂无输出）")}</p>
      )}
    </AppDialog>,
    document.body,
  );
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
    onTask,
    traces,
  } = props;

  const [epoch, refresh] = useState(0);
  const locale = getLocale();
  const index = useMemo(
    () => indexSceneMessages({ roomId, sessionId, messages, pendingApprovals }),
    [roomId, sessionId, messages, pendingApprovals],
  );
  const { seats, singles, tables, expires } = useMemo(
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
        Date.now(),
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
      epoch,
      locale,
    ],
  );
  useEffect(() => {
    if (!Number.isFinite(expires)) return;
    const timer = window.setTimeout(() => refresh((n) => n + 1), Math.max(0, expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expires, epoch]);

  const [query, setQuery] = useState("");
  const [id, setId] = useState<string>();
  const lighting = useRoomLighting(Boolean(id));
  const floor = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const area = floor.current;
    if (!area) return;
    setWidth(area.clientWidth || 760);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(area.clientWidth));
    observer.observe(area);
    return () => observer.disconnect();
  }, []);
  const waiting = seats.filter((seat) => seat.attention);
  const idle = singles.filter((seat) => seat.mode === "lounge");
  const [filter, setFilter] = useState<"all" | "waiting" | "idle">("all");
  const pendingOnly = filter === "waiting";
  const idleOnly = filter === "idle";
  if ((pendingOnly && !waiting.length) || (idleOnly && !idle.length)) setFilter("all");
  const key = query.trim().toLocaleLowerCase();
  useLayoutEffect(() => {
    if (floor.current) floor.current.scrollTop = 0;
  }, [filter, key]);
  const matches = (seat: Seat) =>
    (!pendingOnly || seat.attention) &&
    (!idleOnly || seat.mode === "lounge") &&
    seat.agent.username.toLocaleLowerCase().includes(key);
  const filtered = singles.filter(matches);
  const visibleTables = tables.flatMap((table) => {
    const seats = table.seats.filter(matches);
    return seats.length
      ? [{ ...table, seats, speech: seats.some((seat) => seat.speaker) ? table.speech : undefined }]
      : [];
  });
  const count = visibleTables.reduce((total, table) => total + table.seats.length, filtered.length);
  const limit = Math.min(
    8,
    Math.max(width < 268 ? 1 : width >= 316 && count > 4 ? 3 : 2, Math.floor((width - 18) / 146)),
  );
  // 保留前排的花圃，在大量工作席和离线成员前也能看到空闲蜂。
  const garden = filtered.findIndex((seat) => seat.mode === "lounge");
  if (garden > 0 && count > 2) filtered.unshift(...filtered.splice(garden, 1));
  // 少量成员在最后一排落单时，把每排人数摊匀。
  const cols = count ? Math.ceil(count / Math.ceil(count / limit)) : 1;
  const selected = seats.find((seat) => seat.agent.id === id);
  const openedFrom = useReturnFocusOnClose(
    Boolean(selected),
    (agent) =>
      [...(floor.current?.querySelectorAll<HTMLElement>(".office-screen") ?? [])].find(
        (el) => el.dataset.agentId === agent,
      ) ??
      floor.current?.parentElement?.querySelector<HTMLElement>(
        '.office-tools [aria-pressed="true"], .office-screen',
      ) ??
      floor.current?.closest(".chat-panel")?.querySelector<HTMLElement>(".room-view-toggle"),
  );
  useEffect(() => {
    if (id && !selected) setId(undefined);
  }, [id, selected]);

  function locate(seat: Seat) {
    if (seat.request) onMessage(seat.request);
    else if (seat.task) onTask(seat.task);
  }
  const station = (seat: Seat, mirror: boolean) => (
    <Station
      key={seat.agent.id}
      seat={seat}
      lighting={lighting}
      mirror={mirror}
      locate={() => locate(seat)}
      inspect={() => {
        openedFrom(seat.agent.id);
        setId(seat.agent.id);
      }}
    />
  );
  const meeting = ({ id, seats, speech }: Table) => {
    const span = Math.min(seats.length, cols);
    const capacity = span === cols && cols <= 3 && width >= 298 ? 3 : span;
    const columns = Math.ceil(seats.length / Math.ceil(seats.length / capacity));
    const rows = [];
    for (let i = 0; i < seats.length; i += columns) {
      const row = seats.slice(i, i + columns);
      rows.push(
        <div key={i} className="office-meeting-row">
          {row.map((seat, index) => station(seat, index >= row.length / 2))}
          <Artwork {...lighting} part="table" />
        </div>,
      );
    }
    return (
      <div key={id} className="office-meeting" style={{ gridColumn: `span ${span}` }}>
        {rows}
        {speech && (
          <Button size="sm" className="office-speech" onClick={() => onMessage(speech)}>
            <Icon name="message" size={14} />
            <span>
              <b>{speech.senderName}</b> {visibleText(speech).slice(0, 160)}
            </span>
          </Button>
        )}
      </div>
    );
  };
  return (
    <section aria-label={t("3D 房间")} className="agent-room">
      <style>{roomStyles}</style>
      {(seats.length > SELECT_FILTER_THRESHOLD ||
        query ||
        waiting.length > 0 ||
        idle.length > 0) && (
        <div className="office-tools">
          {waiting.length > 0 && (
            <Button
              size="sm"
              variant={pendingOnly ? "primary" : "secondary"}
              aria-pressed={pendingOnly}
              onClick={() => {
                setFilter(pendingOnly ? "all" : "waiting");
                setQuery("");
              }}
            >
              <Icon name="bell" size={14} />
              {t("{0} 个待处理", { 0: waiting.length })}
            </Button>
          )}
          {idle.length > 0 && (
            <Button
              size="sm"
              aria-pressed={idleOnly}
              variant={idleOnly ? "primary" : "secondary"}
              onClick={() => {
                setFilter(idleOnly ? "all" : "idle");
                setQuery("");
              }}
            >
              {t("{0} 个空闲", { 0: idle.length })}
            </Button>
          )}
          {(seats.length > SELECT_FILTER_THRESHOLD || query) && (
            <Input
              size="sm"
              type="search"
              value={query}
              prefix={<Icon name="search" size={14} />}
              aria-label={t("筛选 Agent")}
              placeholder={t("筛选 Agent")}
              onClear={() => setQuery("")}
              onChange={(event) => {
                setFilter("all");
                setQuery(event.target.value);
              }}
            />
          )}
        </div>
      )}
      <div className="office-floor" ref={floor}>
        <Artwork {...lighting} part="wall" />
        {count === 0 ? (
          <p className="office-empty" role="status">
            {seats.length ? t("没有匹配的 Agent") : t("房间里还没有 Agent")}
          </p>
        ) : (
          width > 0 && (
            <div
              className="office-layout"
              style={{
                gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
                maxWidth: cols * (count <= 4 ? 242 : 198),
              }}
            >
              {visibleTables.map(meeting)}
              {filtered.map((seat, i) => station(seat, i % cols >= cols / 2))}
            </div>
          )
        )}
      </div>
      {selected && (
        <Output
          seat={selected}
          traces={traces}
          onMessage={onMessage}
          onTask={onTask}
          locate={() => locate(selected)}
          close={() => setId(undefined)}
        />
      )}
    </section>
  );
}
