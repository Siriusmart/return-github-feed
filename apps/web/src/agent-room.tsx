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
import "./styles/agent-room.css";

type RoomProps = RoomSceneData & {
  traces?: ReadonlyMap<string, TraceStep[]>;
  onMessage: (message: ChatMessage) => void;
  onTask: (task: Invocation) => void;
};

const darkTheme = () => document.documentElement.dataset.theme === "dark";
const visibleText = (message: ChatMessage) => stripLeadingQuote(messageBodyContent(message));

function useRoomLighting() {
  const [dark, setDark] = useState(darkTheme);
  const [hidden, setHidden] = useState(document.hidden);
  useEffect(() => {
    const theme = new MutationObserver(() => setDark(darkTheme()));
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const update = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => {
      theme.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return { dark, hidden };
}

// 画布只收影响外观的标量。输入草稿、心跳、进度文字和过程步骤均不触发重绘。
// 只在画布出现或形状变化时绘制，后台积累的变更回到前台再一次画完。
const Artwork = memo(function Artwork({
  part,
  dark,
  hidden,
  name = "",
  attention = false,
  speaker = false,
  error = false,
  mirror = false,
}: {
  part: Seat["mode"] | "wall" | "table";
  dark: boolean;
  hidden: boolean;
  name?: string;
  attention?: boolean;
  speaker?: boolean;
  error?: boolean;
  mirror?: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const painted = useRef<{ key: string; part: string; speaker: boolean } | undefined>(undefined);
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
    let frame: number | undefined;
    let disposed = false;
    let observer: IntersectionObserver | ResizeObserver | undefined;
    const paint = () => {
      if (disposed || document.hidden) return;
      const w = wide ? canvas.clientWidth : 164;
      const h = part === "wall" ? 118 : part === "table" ? 62 : 136;
      const key = [part, dark, attention, speaker, error, mirror, w, name].join("/");
      const last = painted.current;
      if (!w || last?.key === key) return;
      const c = canvas.getContext("2d");
      if (!c) return;
      const ratio = Math.min(2, Math.max(1.5, window.devicePixelRatio));
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
      c.scale(ratio, ratio);
      const commit = () => {
        painted.current = { key, part, speaker };
      };
      if (part === "wall") drawWall(c, w, dark);
      else if (part === "table") drawTable(c, w, dark);
      else {
        const moving =
          last &&
          ((part === "desk" && last.part !== part) || (speaker && !last.speaker)) &&
          document.documentElement.dataset.reduceMotion !== "true" &&
          window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches;
        if (moving) {
          // 仅状态切换的这个座位短暂重绘。首次打开、静止及减弱动态效果时没有帧循环。
          painted.current = undefined;
          const start = performance.now();
          const step = (now: number) => {
            if (disposed || document.hidden) return;
            const remain = Math.max(0, 1 - (now - start) / 240);
            c.clearRect(0, 0, w, h);
            c.save();
            drawSeat(c, name, part, attention, speaker, error, dark, mirror, remain * remain);
            c.restore();
            if (remain > 0) frame = requestAnimationFrame(step);
            else commit();
          };
          step(start);
          return;
        }
        drawSeat(c, name, part, attention, speaker, error, dark, mirror);
      }
      commit();
    };
    // 只为可见座位及即将滑入的一排分配像素。滚动不需要逐帧更新相机。
    if (!wide && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(
        ([entry]) => {
          if (!entry?.isIntersecting) return;
          observer?.disconnect();
          paint();
        },
        { root: canvas.closest(".office-floor"), rootMargin: "140px 0px" },
      );
      observer.observe(canvas);
    } else if (wide && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(paint);
      observer.observe(canvas);
    } else paint();
    return () => {
      disposed = true;
      observer?.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [part, dark, hidden, name, attention, speaker, error, mirror]);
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
  return createPortal(
    <AppDialog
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
  const lighting = useRoomLighting();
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
  const [pendingOnly, setPendingOnly] = useState(false);
  useEffect(() => {
    if (waiting.length === 0) setPendingOnly(false);
  }, [waiting.length]);
  const key = query.trim().toLocaleLowerCase();
  const matches = (seat: Seat) =>
    (!pendingOnly || seat.attention) && seat.agent.username.toLocaleLowerCase().includes(key);
  const filtered = singles.filter(matches);
  const visibleTables = tables.filter((table) => table.seats.some(matches));
  const count = visibleTables.reduce((total, table) => total + table.seats.length, filtered.length);
  const limit = Math.min(8, Math.max(width < 268 ? 1 : 2, Math.floor((width - 18) / 146)));
  // 少量成员在最后一排落单时，把每排人数摊匀。
  const cols = count ? Math.ceil(count / Math.ceil(count / limit)) : 1;
  const selected = seats.find((seat) => seat.agent.id === id);
  const openedFrom = useReturnFocusOnClose(Boolean(selected), (agent) =>
    [...(floor.current?.querySelectorAll<HTMLElement>(".office-screen") ?? [])].find(
      (el) => el.dataset.agentId === agent,
    ),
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
      {(seats.length > SELECT_FILTER_THRESHOLD || query || waiting.length > 0) && (
        <div className="office-tools">
          {waiting.length > 0 && (
            <Button
              size="sm"
              variant={pendingOnly ? "primary" : "secondary"}
              aria-pressed={pendingOnly}
              onClick={() => {
                setPendingOnly(!pendingOnly);
                setQuery("");
              }}
            >
              <Icon name="bell" size={14} />
              {t("{0} 个待处理", { 0: waiting.length })}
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
                setPendingOnly(false);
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
