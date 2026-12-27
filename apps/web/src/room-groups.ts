import { useCallback, useState } from "react";
import type { RoomGroupPinId } from "@superhive/protocol";
import { storedRoomGroupsCollapsedKey } from "./app-storage";
import { sortRunningAgents, type RunningAgentItem } from "./room-running";

/**
 * 侧栏里按 IM 平台分的组。现在只有飞书能把群绑到房间（微信是私聊，不绑房间），
 * 房间摘要上的 imGroups 就是绑了几个飞书群；以后接了别的平台，在这里加一项、在 roomGroupOf 里认出来，
 * 置顶顺序里的写法加到 protocol 的 roomGroupPinIdSchema。
 */
export type RoomGroupKey = "feishu";

const GROUP_KEYS: readonly RoomGroupKey[] = ["feishu"];

/** 这个房间归哪一组：绑了飞书群的归「飞书」，没绑的不分组 */
export function roomGroupOf(room: { imGroups?: number }): RoomGroupKey | undefined {
  return room.imGroups ? "feishu" : undefined;
}

/** 整组置顶时，组在置顶顺序里的写法（和房间 ID 排在同一份顺序里，存在服务端） */
export function roomGroupPinId(key: RoomGroupKey): RoomGroupPinId {
  return `group:${key}`;
}

type GroupableRoom = { id: string; pinned?: number; imGroups?: number; groupPinned?: number };

/** 侧栏列表里的一项：一个房间，或一整组房间 */
export type SidebarEntry<T> =
  | { kind: "room"; id: string; room: T }
  | { kind: "group"; id: RoomGroupPinId; key: RoomGroupKey; rooms: T[] };

/**
 * 把排好的房间排成侧栏的一项项。不置顶的按传进来的先后（最近活跃，或鼠标停着时冻结的顺序）排，
 * 绑了同一个平台的合成一组：组当成一个整体，排在组里最活跃那个房间本来的位置，组里照旧按这个先后。
 * 整组置顶的组进置顶区，和单独置顶的房间按置顶区里的位置排在一起。
 * 单独置顶的房间（不管绑没绑群）只在置顶区里单独出现，不进组。
 */
export function sidebarEntries<T extends GroupableRoom>(rooms: {
  pinned: readonly T[];
  others: readonly T[];
}): { pinned: SidebarEntry<T>[]; others: SidebarEntry<T>[] } {
  const others: SidebarEntry<T>[] = [];
  const groups = new Map<RoomGroupKey, Extract<SidebarEntry<T>, { kind: "group" }>>();
  /** 组在置顶区里的位置：组里各房间摘要带的应该一样，推送没到齐时取最前的那个，整组不会拆开 */
  const groupPinned = new Map<RoomGroupKey, number>();
  for (const room of rooms.others) {
    const key = roomGroupOf(room);
    if (!key) {
      others.push({ kind: "room", id: room.id, room });
      continue;
    }
    let group = groups.get(key);
    if (!group) {
      group = { kind: "group", id: roomGroupPinId(key), key, rooms: [] };
      groups.set(key, group);
      others.push(group);
    }
    group.rooms.push(room);
    if (room.groupPinned !== undefined) {
      groupPinned.set(key, Math.min(groupPinned.get(key) ?? room.groupPinned, room.groupPinned));
    }
  }
  const pinned = [
    ...rooms.pinned.map((room, index) => ({
      at: room.pinned ?? index,
      entry: { kind: "room", id: room.id, room } as SidebarEntry<T>,
    })),
    ...[...groupPinned].map(([key, at]) => ({ at, entry: groups.get(key)! as SidebarEntry<T> })),
  ]
    .sort((a, b) => a.at - b.at || a.entry.id.localeCompare(b.entry.id))
    .map((item) => item.entry);
  return {
    pinned,
    others: others.filter((entry) => entry.kind === "room" || !groupPinned.has(entry.key)),
  };
}

/**
 * 本地先按新的置顶顺序改好房间摘要，和服务端随后推来的一样：pinned 是房间自己在置顶区的位置，
 * groupPinned 是它所在的组整组置顶时组的位置
 */
export function applyPinOrder<T extends GroupableRoom>(
  rooms: readonly T[],
  order: readonly string[],
): T[] {
  const index = new Map(order.map((id, position) => [id, position]));
  return rooms.map((room) => {
    const pinned = index.get(room.id);
    const key = roomGroupOf(room);
    const groupPinned = key ? index.get(roomGroupPinId(key)) : undefined;
    if (pinned === room.pinned && groupPinned === room.groupPinned) return room;
    const { pinned: _pinned, groupPinned: _groupPinned, ...rest } = room;
    void _pinned;
    void _groupPinned;
    return {
      ...rest,
      ...(pinned === undefined ? {} : { pinned }),
      ...(groupPinned === undefined ? {} : { groupPinned }),
    } as T;
  });
}

/** 折叠的组只留当前打开的那个房间，免得找不到自己在哪；展开时全部显示 */
export function visibleGroupRooms<T extends { id: string }>(
  rooms: readonly T[],
  collapsed: boolean,
  currentRoomId: string,
): T[] {
  return collapsed ? rooms.filter((room) => room.id === currentRoomId) : [...rooms];
}

/** 房间行右边那几个状态：转圈（进行中）、要处理的计数、做完没看的 ✓、未读蓝点 */
export type RoomRowStatus = {
  running: number;
  /** 正在运行的任务对应的 Agent（按开始先后排），用于转圈内嵌图标、轮播与悬停名单 */
  runningAgents?: readonly RunningAgentItem[];
  attention: number;
  unseenDone: number;
  /** 做完没看的是哪些 Agent 做的：每条一个名字，最早做完的在前，✓ 的悬停说明用 */
  unseenAgents?: readonly string[];
  unread: boolean;
};

/** 折叠后藏起来的那些房间合起来的状态，显示在组头上；unread 是有未读的房间个数 */
export function summarizeRoomGroup(statuses: readonly RoomRowStatus[]): {
  running: number;
  runningAgents: RunningAgentItem[];
  attention: number;
  unseenDone: number;
  unseenAgents: string[];
  unread: number;
} {
  const summary = {
    running: 0,
    runningAgents: [] as RunningAgentItem[],
    attention: 0,
    unseenDone: 0,
    unseenAgents: [] as string[],
    unread: 0,
  };
  for (const status of statuses) {
    summary.running += status.running;
    summary.runningAgents.push(...(status.runningAgents ?? []));
    summary.attention += status.attention;
    summary.unseenDone += status.unseenDone;
    summary.unseenAgents.push(...(status.unseenAgents ?? []));
    if (status.unread) summary.unread += 1;
  }
  summary.runningAgents = sortRunningAgents(summary.runningAgents);
  return summary;
}

function readCollapsed(): RoomGroupKey[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storedRoomGroupsCollapsedKey) ?? "[]");
    return Array.isArray(parsed)
      ? GROUP_KEYS.filter((key) => (parsed as unknown[]).includes(key))
      : [];
  } catch {
    return [];
  }
}

/** 哪些组折叠着：存在这台设备上，刷新后保持；默认都展开 */
export function useCollapsedRoomGroups() {
  const [collapsed, setCollapsed] = useState<RoomGroupKey[]>(readCollapsed);
  const toggle = useCallback((key: RoomGroupKey) => {
    setCollapsed((current) => {
      const next = current.includes(key)
        ? current.filter((item) => item !== key)
        : [...current, key];
      try {
        localStorage.setItem(storedRoomGroupsCollapsedKey, JSON.stringify(next));
      } catch {
        // 存不上（隐私模式、配额满）只影响刷新后的状态
      }
      return next;
    });
  }, []);
  const isCollapsed = useCallback((key: RoomGroupKey) => collapsed.includes(key), [collapsed]);
  return { isCollapsed, toggle };
}
