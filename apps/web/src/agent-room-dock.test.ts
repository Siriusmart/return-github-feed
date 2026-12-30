import { describe, expect, it } from "vitest";
import { dockedView } from "./agent-room-dock";
import { floorPlan } from "./agent-room-layout";
import type { Seat, Table } from "./agent-room-state";

const seat = (id: string) => ({ agent: { id, username: id } }) as Seat;
const people = (count: number, from = "") =>
  Array.from({ length: count }, (_, i) => seat(from + i));
const tables = (count: number): Table[] =>
  Array.from({ length: count }, (_, i) => ({ id: "t" + i, seats: people(3, `t${i}-`) }));

const screens = [
  { width: 1738, height: 970 },
  { width: 1378, height: 802 },
  { width: 1218, height: 622 },
  { width: 962, height: 602 },
  { width: 898, height: 380 },
];
const docks = [
  { width: 0.36, height: 0.46 },
  { width: 0.3, height: 0.9 },
  { width: 0.6, height: 0.35 },
  { width: 0.36, height: 0.12 },
];

describe("停靠时的房间全景", () => {
  it("任何人数、圆桌数和窗口大小，工位和电视都不在对话窗口底下，也不越过工具条", () => {
    for (const groups of [0, 1, 2, 3, 5]) {
      for (const members of [0, 1, 2, 3, 4, 6, 7, 9, 12, 18, 30, 48]) {
        const { levels, large } = floorPlan(tables(groups), people(members));
        const seats = levels.flatMap((level) => [
          ...level.stations,
          ...level.meetings.flatMap((table) => table.stations),
        ]);
        for (const screen of screens) {
          for (const shape of docks) {
            const dock = {
              right: Math.max(360, screen.width * shape.width) + 24,
              top: screen.height * (1 - shape.height) - 24,
            };
            const scrolls = levels.length > 1;
            const { size, left } = dockedView({ ...screen, dock, large, caption: 14, scrolls });
            const x = left + (screen.width - left - size) / 2;
            const y = (screen.height - 14 - size * (large ? 0.85 : 0.72)) / 2;
            const name = JSON.stringify({ groups, members, screen, shape, size, left });
            expect(size, name).toBeGreaterThan(300);
            expect(x + size, name).toBeLessThanOrEqual(screen.width + 1);
            const free = (edge: number, bottom: number) =>
              x + (edge * size) / 1000 >= dock.right - 1 ||
              (!scrolls && y >= 0 && y + (bottom * size) / 1000 <= dock.top + 1);
            // 工位宽度是 spot 的第三项，画面以中点定位，桌腿落在 bottom。
            for (const { spot } of seats)
              expect(free(spot[0] - spot[2] / 2, spot[1]), name + JSON.stringify(spot)).toBe(true);
            if (!large) expect(free(355, 565), name).toBe(true);
          }
        }
      }
    }
  });

  it("窗口收起或变矮后房间放大，窗口变宽后房间让开", () => {
    const room = { width: 1738, height: 970, large: false, caption: 14 };
    const open = dockedView({ ...room, dock: { right: 672, top: 500 } });
    const folded = dockedView({ ...room, dock: { right: 672, top: 848 } });
    const wide = dockedView({ ...room, dock: { right: 1000, top: 500 } });
    expect(folded.size).toBeGreaterThan(open.size);
    expect(wide.size).toBeLessThan(open.size);
    // 收起后居中，左右留白一样宽。
    expect(folded.left).toBe(0);
  });
});
