import type { Participant } from "@superhive/protocol";
import { useLayoutEffect, useRef, useState } from "react";
import { Icon } from "./app-icons";
import { LOOK_COUNT } from "./agent-room-looks";
import { t } from "./i18n";
import { Input } from "./input";
import { SELECT_FILTER_THRESHOLD } from "./select";

// 从场景接收当前工位的形象索引，复用正在显示的日夜图集，不创建第二套动画。
export type StudioDesks = {
  atlas: string | undefined;
  rows: ReadonlyMap<string, number>;
};

export function DeskPortrait({ atlas, row }: { atlas: string; row: number }) {
  // 头像在最后一行的上半格。按半格计图集为 18×20，裁去透明边缘，给鲸尾留出上沿。
  const columns = LOOK_COUNT * 2;
  const crop = 0.78;
  const left = (row + 0.11) / (columns - crop);
  const top = (18 + 0.07) / (20 - crop);
  return (
    <span
      aria-hidden="true"
      className="studio-portrait"
      data-look={row}
      style={{
        backgroundImage: 'url("' + atlas + '")',
        backgroundSize: (100 * columns) / crop + "% " + 2000 / crop + "%",
        backgroundPosition: 100 * left + "% " + 100 * top + "%",
      }}
    />
  );
}

// 只对侧栏已经可见的成员按姓名筛选。任务排序、移除状态和操作权限仍由 SidePanel 处理。
export function useStudioMembers(
  room: string | undefined,
  online: Participant[],
  offline: Participant[],
) {
  const list = useRef<HTMLDivElement>(null);
  // 聚焦过后即使人数降至阈值也保留搜索框，避免输入到一半丢失焦点。
  const [query, setQuery] = useState<string>();
  useLayoutEffect(() => setQuery(undefined), [room]);
  const key = room && query?.trim().toLocaleLowerCase();
  const matches = (members: Participant[]) =>
    key ? members.filter((member) => member.username.toLocaleLowerCase().includes(key)) : members;
  const present = matches(online);
  const away = matches(offline);
  const search = (value: string) => {
    setQuery(value);
    if (list.current) list.current.scrollTop = 0;
  };
  return {
    list,
    online: present,
    offline: away,
    search: room &&
      (query !== undefined || online.length + offline.length > SELECT_FILTER_THRESHOLD) && (
        <div className="studio-member-search">
          <Input
            type="search"
            aria-label={t("查找成员")}
            aria-controls="side-panel-members"
            placeholder={t("查找成员")}
            prefix={<Icon name="search" size={14} />}
            value={query ?? ""}
            onFocus={() => setQuery((current) => current ?? "")}
            onChange={(event) => search(event.target.value)}
            onClear={() => search("")}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !query || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.stopPropagation();
              search("");
            }}
          />
        </div>
      ),
    empty: key && !present.length && !away.length && (
      <p className="studio-member-empty" role="status">
        {t("没有找到匹配的成员")}
      </p>
    ),
  };
}
