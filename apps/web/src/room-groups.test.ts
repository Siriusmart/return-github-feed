import { describe, expect, it } from "vitest";
import {
  applyPinOrder,
  sidebarEntries,
  summarizeRoomGroup,
  type RoomRowStatus,
  type SidebarEntry,
} from "./room-groups";
import { orderRooms, sortRoomsForSidebar } from "./room-reorder";

type Room = {
  id: string;
  createdAt: string;
  lastActivityAt?: string;
  pinned?: number;
  groupPinned?: number;
  imGroups?: number;
};

const at = (minute: number) => `2026-12-02T10:${String(minute).padStart(2, "0")}:00.000Z`;
const room = (id: string, minute: number, patch: Partial<Room> = {}): Room => ({
  id,
  createdAt: at(0),
  lastActivityAt: at(minute),
  ...patch,
});

/** 一项项写成 ID，组写成 group:feishu(房间…) */
const ids = (entries: SidebarEntry<Room>[]) =>
  entries.map((entry) =>
    entry.kind === "room"
      ? entry.id
      : `${entry.id}(${entry.rooms.map((item) => item.id).join(",")})`,
  );

const entriesOf = (rooms: Room[], frozen?: string[]) => {
  const sorted = sortRoomsForSidebar(rooms);
  return sidebarEntries(
    frozen ? { pinned: sorted.pinned, others: orderRooms(sorted.others, frozen) } : sorted,
  );
};

describe("侧栏分组排位", () => {
  const rooms = [
    room("build", 50),
    room("frontend", 40, { imGroups: 1 }),
    room("autoclaw", 30),
    room("ddd", 20, { imGroups: 1 }),
    room("docs", 10),
  ];

  it("整组当成一项，排在组里最活跃那个房间的位置；组里照旧按活跃度", () => {
    const { pinned, others } = entriesOf(rooms);
    expect(pinned).toEqual([]);
    expect(ids(others)).toEqual(["build", "group:feishu(frontend,ddd)", "autoclaw", "docs"]);
  });

  it("组里有房间来了新消息，整组往上挪到它的位置", () => {
    const busy = rooms.map((item) =>
      item.id === "ddd" ? { ...item, lastActivityAt: at(55) } : item,
    );
    expect(ids(entriesOf(busy).others)).toEqual([
      "group:feishu(ddd,frontend)",
      "build",
      "autoclaw",
      "docs",
    ]);
  });

  it("鼠标停在列表上冻结时，组和组里的房间都不跳", () => {
    const frozen = sortRoomsForSidebar(rooms).others.map((item) => item.id);
    const busy = rooms.map((item) =>
      item.id === "ddd" ? { ...item, lastActivityAt: at(55) } : item,
    );
    expect(ids(entriesOf(busy, frozen).others)).toEqual([
      "build",
      "group:feishu(frontend,ddd)",
      "autoclaw",
      "docs",
    ]);
  });

  it("整组置顶后进置顶区，和置顶的房间按置顶顺序排；不再出现在下面", () => {
    const pinned = applyPinOrder(
      [...rooms, room("general", 5)],
      ["general", "group:feishu", "docs"],
    );
    const entries = entriesOf(pinned);
    expect(ids(entries.pinned)).toEqual(["general", "group:feishu(frontend,ddd)", "docs"]);
    expect(ids(entries.others)).toEqual(["build", "autoclaw"]);
    // 换个顺序（拖动、上移下移写回的整份）
    const moved = entriesOf(applyPinOrder(pinned, ["group:feishu", "general", "docs"]));
    expect(ids(moved.pinned)).toEqual(["group:feishu(frontend,ddd)", "general", "docs"]);
  });

  it("取消整组置顶后回到按活跃度的位置", () => {
    const pinned = applyPinOrder(rooms, ["group:feishu"]);
    expect(ids(entriesOf(pinned).pinned)).toEqual(["group:feishu(frontend,ddd)"]);
    const unpinned = applyPinOrder(pinned, []);
    expect(unpinned.some((item) => "groupPinned" in item || "pinned" in item)).toBe(false);
    expect(ids(entriesOf(unpinned).others)).toEqual([
      "build",
      "group:feishu(frontend,ddd)",
      "autoclaw",
      "docs",
    ]);
  });

  it("单独置顶的飞书房间只在置顶区单独出现，不进组，整组置顶时也一样", () => {
    const entries = entriesOf(applyPinOrder(rooms, ["ddd", "group:feishu"]));
    expect(ids(entries.pinned)).toEqual(["ddd", "group:feishu(frontend)"]);
    expect(ids(entries.others)).toEqual(["build", "autoclaw", "docs"]);
    const roomOnly = entriesOf(applyPinOrder(rooms, ["ddd"]));
    expect(ids(roomOnly.pinned)).toEqual(["ddd"]);
    expect(ids(roomOnly.others)).toEqual(["build", "group:feishu(frontend)", "autoclaw", "docs"]);
  });

  it("推送没到齐、组里房间带的位置不一样时，整组不拆开", () => {
    const partial = rooms.map((item) =>
      item.id === "frontend" ? { ...item, groupPinned: 0 } : item,
    );
    const entries = entriesOf(partial);
    expect(ids(entries.pinned)).toEqual(["group:feishu(frontend,ddd)"]);
    expect(ids(entries.others)).toEqual(["build", "autoclaw", "docs"]);
  });

  it("没绑群的房间不带组的位置；本地改好的和服务端推来的一样", () => {
    const pinned = applyPinOrder(rooms, ["docs", "group:feishu"]);
    expect(pinned.find((item) => item.id === "docs")).toMatchObject({ pinned: 0 });
    expect(pinned.find((item) => item.id === "docs")).not.toHaveProperty("groupPinned");
    expect(pinned.find((item) => item.id === "frontend")).toMatchObject({ groupPinned: 1 });
    expect(pinned.find((item) => item.id === "frontend")).not.toHaveProperty("pinned");
    // 没变的房间原样返回，不触发重渲染
    expect(applyPinOrder(pinned, ["docs", "group:feishu"])[0]).toBe(pinned[0]);
  });

  it("summarizeRoomGroup 聚合运行任务时按任务开始先后稳定排序，不受房间活跃顺序翻转影响", () => {
    const early: RoomRowStatus = {
      running: 1,
      runningAgents: [
        {
          id: "inv-a",
          name: "Gemini",
          logo: "gemini",
          startedAt: "2026-12-28T03:00:01.000Z",
        },
      ],
      attention: 0,
      unseenDone: 0,
      unread: false,
    };
    const late: RoomRowStatus = {
      running: 1,
      runningAgents: [
        {
          id: "inv-b",
          name: "Deepseek",
          logo: "deepseek",
          startedAt: "2026-12-28T03:00:02.000Z",
        },
      ],
      attention: 0,
      unseenDone: 0,
      unread: false,
    };
    expect(summarizeRoomGroup([early, late]).runningAgents.map((item) => item.name)).toEqual([
      "Gemini",
      "Deepseek",
    ]);
    expect(summarizeRoomGroup([late, early]).runningAgents.map((item) => item.name)).toEqual([
      "Gemini",
      "Deepseek",
    ]);
  });
});
