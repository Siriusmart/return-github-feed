import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Seat } from "./agent-room-state";
import { automaticLook, deskLogo, LOOK_COUNT, matchLook } from "./agent-room-looks";
import { DeskPortrait } from "./agent-room-members";
import { ProviderLogo } from "./provider-logos";
import type { CompletedSeat } from "./agent-room-activity";
import { AppDialog } from "./app-dialog";
import { Icon } from "./app-icons";
import { Button } from "./button";
import { Input } from "./input";
import { Pressable } from "./pressable";
import { Tooltip } from "./tooltip";
import { t } from "./i18n";
import { plainPreview } from "./activity";
import { stripLeadingQuote } from "./message-quote";
import { messageBodyContent } from "./server-text";
import { SELECT_FILTER_THRESHOLD } from "./select";

export type OpenBoard = (page: "board" | "todos", trigger: HTMLButtonElement) => void;

export function RoomObjects({
  open,
  board,
  count,
}: {
  open: (el: HTMLButtonElement) => void;
  board?: OpenBoard;
  count: number;
}) {
  return (
    <>
      <Tooltip content={t("房间动态")}>
        <Pressable
          className="office-object office-tv"
          aria-label={t("电视 · 房间动态")}
          aria-haspopup="dialog"
          onClick={(e) => open(e.currentTarget)}
        >
          <span aria-hidden="true">{count || <Icon name="activity" size={14} />}</span>
        </Pressable>
      </Tooltip>
      {board && (
        <>
          <Tooltip content={t("待办")}>
            <Pressable
              className="office-object office-pinboard"
              aria-label={t("墙上便签 · 待办")}
              onClick={(e) => board("todos", e.currentTarget)}
            >
              <Icon name="check" size={12} />
            </Pressable>
          </Tooltip>
          <Tooltip content={t("白板")}>
            <Pressable
              className="office-object office-notes"
              aria-label={t("墙上白板")}
              onClick={(e) => board("board", e.currentTarget)}
            >
              <Icon name="board" size={12} />
            </Pressable>
          </Tooltip>
        </>
      )}
    </>
  );
}

export function badgeName(value?: "output" | "progress") {
  if (value === "output") return t("新输出");
  if (value === "progress") return t("新进展");
}

export function StudioActivity({
  seats,
  completed,
  badges,
  restoring,
  retry,
  inspect,
  read,
  board,
  close,
}: {
  seats: readonly Seat[];
  completed: readonly CompletedSeat[];
  badges: ReadonlyMap<string, "output" | "progress">;
  restoring?: boolean;
  retry?: () => void;
  inspect: (seat: Seat) => void;
  read: (seat: CompletedSeat) => void;
  board?: (page: Parameters<OpenBoard>[0]) => void;
  close: () => void;
}) {
  const [query, setQuery] = useState("");
  const matches = ({ agent }: Seat) =>
    agent.username.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  const results = completed.filter(matches);
  const active = seats.filter(matches);
  const total = seats.length + completed.length;
  const dialog = useRef<HTMLDivElement>(null);
  // 任务结束、撤回或权限变更会移除键盘正在操作的行。
  useLayoutEffect(() => {
    if (document.activeElement === document.body) dialog.current?.focus({ preventScroll: true });
  }, [seats, completed, retry]);
  return createPortal(
    <AppDialog
      title={t("房间动态")}
      className="office-overview"
      dialogRef={dialog}
      size="sm"
      onClose={close}
      tabThroughButtons
      toolbar={
        (total > SELECT_FILTER_THRESHOLD || query) && (
          <Input
            type="search"
            value={query}
            aria-label={t("查找成员")}
            placeholder={t("查找成员")}
            onChange={(e) => setQuery(e.target.value)}
            onClear={() => setQuery("")}
          />
        )
      }
      footer={
        board && (
          <div className="dialog-actions">
            <Button onClick={() => board("todos")}>
              <Icon name="check" size={14} />
              {t("待办")}
            </Button>
            <Button onClick={() => board("board")}>
              <Icon name="board" size={14} />
              {t("白板")}
            </Button>
          </div>
        )
      }
    >
      {retry ? (
        <Button className="office-restore-retry" onClick={retry}>
          {t("重试加载待查看的结果")}
        </Button>
      ) : restoring ? (
        <p className="office-quiet" role="status">
          {t("正在加载待查看的结果…")}
        </p>
      ) : null}
      {results.length > 0 && (
        <>
          <h3>
            {t("待查看的结果")} · {results.length}
          </h3>
          {results.map((seat) => (
            <Pressable className="office-result" key={seat.task.id} onClick={() => read(seat)}>
              <span>
                <bdi>{seat.agent.username}</bdi>
                <small>#{seat.output.seq}</small>
              </span>
              <span>
                {plainPreview(stripLeadingQuote(messageBodyContent(seat.output))).slice(0, 160) ||
                  t("查看输出")}
              </span>
            </Pressable>
          ))}
        </>
      )}
      {active.length > 0 && (
        <>
          <h3>
            {t("工作中")} · {active.length}
          </h3>
          {active.map((seat) => (
            <Pressable className="office-result" key={seat.agent.id} onClick={() => inspect(seat)}>
              <span>
                <bdi>{seat.agent.username}</bdi>
                <small>{badgeName(badges.get(seat.agent.id)) ?? seat.label}</small>
              </span>
            </Pressable>
          ))}
        </>
      )}
      {!active.length && !results.length && !restoring && !retry && (
        <p className="office-quiet">{total ? t("没有匹配的 Agent") : t("暂无工作动态")}</p>
      )}
    </AppDialog>,
    document.body,
  );
}

function readLooks(key: string) {
  const choices = new Map<string, number>();
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(data))
      for (const pair of data) {
        if (
          Array.isArray(pair) &&
          typeof pair[0] === "string" &&
          Number.isInteger(pair[1]) &&
          pair[1] >= 0 &&
          pair[1] < LOOK_COUNT
        )
          choices.set(pair[0], pair[1]);
      }
  } catch {
    /* 不能访问本机存储时沿用自动形象。 */
  }
  return { key, choices };
}

export function useDeskLooks(key: string) {
  const [state, setState] = useState(() => readLooks(key));
  if (state.key !== key) setState(readLooks(key));
  function save(id: string, look?: number) {
    const choices = readLooks(key).choices;
    if (look === undefined) choices.delete(id);
    else choices.set(id, look);
    try {
      if (choices.size) localStorage.setItem(key, JSON.stringify([...choices]));
      else localStorage.removeItem(key);
      setState({ key, choices });
      return true;
    } catch {
      return false;
    }
  }
  return { choices: state.choices, save };
}

export function DeskAppearance({
  seat,
  atlas,
  choice,
  save,
  close,
}: {
  seat: Seat;
  atlas?: HTMLImageElement;
  choice?: number;
  save: (id: string, look?: number) => boolean;
  close: () => void;
}) {
  const [draft, setDraft] = useState(choice);
  const [query, setQuery] = useState("");
  const logo = deskLogo(seat.agent);
  const selected = draft ?? automaticLook(seat.agent);
  const names = [
    t("耳机"),
    t("眼镜"),
    t("花朵"),
    t("星航员"),
    t("赤狐"),
    t("星术师"),
    t("蓝鲸"),
    t("飞行员"),
    t("蜂王"),
  ];
  const options = names
    .map((name, n) => ({ name, n }))
    .filter(({ name, n }) => matchLook(name, n, query));
  const [failed, setFailed] = useState(false);
  return createPortal(
    <AppDialog
      className="office-appearance"
      size="sm"
      title={t("{0} 的工位形象", { 0: seat.agent.username })}
      onClose={close}
      tabThroughButtons
      onKeyDown={(event) => {
        if (event.key === "Escape" && query && !event.nativeEvent.isComposing) {
          event.preventDefault();
          setQuery("");
        }
      }}
      toolbar={
        names.length > SELECT_FILTER_THRESHOLD && (
          <Input
            type="search"
            prefix={<Icon name="search" size={14} />}
            value={query}
            aria-label={t("搜索形象或标识")}
            placeholder={t("搜索形象或标识")}
            onChange={(event) => setQuery(event.target.value)}
            onClear={() => setQuery("")}
          />
        )
      }
      footer={
        <div className="dialog-actions">
          <Button
            variant="ghost"
            onClick={() => {
              setDraft(undefined);
              setQuery("");
            }}
            aria-pressed={draft === undefined}
          >
            {t("恢复自动")}
          </Button>
          <Button
            variant="primary"
            onClick={() => (save(seat.agent.id, draft) ? close() : setFailed(true))}
          >
            {t("保存")}
          </Button>
        </div>
      }
    >
      <p className="office-match" aria-live="polite">
        {logo && <ProviderLogo provider={logo} />}
        {draft === undefined
          ? logo
            ? t("按标识自动匹配 · {0}", { 0: names[selected]! })
            : t("按名字自动匹配 · {0}", { 0: names[selected]! })
          : t("手动选择 · {0}", { 0: names[selected]! })}
      </p>
      <div className="office-presets">
        {options.map(({ name, n }) => (
          <Pressable
            key={n}
            className="office-look"
            aria-pressed={selected === n}
            onFocus={({ currentTarget }) => {
              // 浏览器认为露出一角就足够。只为键盘滚到最近边缘，不挪动手指下的选项。
              if (currentTarget.matches(":focus-visible"))
                currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" });
            }}
            onClick={() => setDraft(n)}
          >
            {atlas && <DeskPortrait atlas={atlas.src} row={n} />}
            {selected === n && <Icon name="check" size={15} />}
            {name}
          </Pressable>
        ))}
      </div>
      {options.length === 0 && (
        <p role="status" className="office-quiet">
          {t("没有匹配的形象")}
        </p>
      )}
      <p className="office-quiet">{t("工位和圆桌共用，选择仅保存在本机。")}</p>
      {failed && <p role="alert">{t("无法保存工位形象，请检查本机存储权限")}</p>}
    </AppDialog>,
    document.body,
  );
}
