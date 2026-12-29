import type { Seat, Table } from "./agent-room-state";

// 固定机位。按 1000px 画幅宽度标记家具落地的位置，避开后墙书架、窗下书桌和前景沙发。
export type Spot = [x: number, bottom: number, size: number];
export type Station = { seat: Seat; spot: Spot; mirror: boolean; nearSide?: boolean };
type Meeting = { table: Spot; stations: Station[]; speech: Table["speech"] };
type Level = { meetings: Meeting[]; stations: Station[]; coffee?: Spot };

// 按在场人数布置工位。独处时桌面与窗边书桌等宽，两人相向，三、四人让出中间过道。
const smallTeams: Spot[][] = [
  [],
  [[500, 450, 230]],
  [
    [385, 451, 202],
    [615, 451, 202],
  ],
  [
    [500, 393, 178],
    [289, 469, 178],
    [711, 469, 178],
  ],
  [
    [404, 380, 155],
    [596, 380, 155],
    [256, 474, 155],
    [744, 474, 155],
  ],
];
const team: Spot[] = [
  [242, 462, 130],
  [368, 372, 124],
  [500, 350, 122],
  [632, 372, 124],
  [758, 462, 130],
  [414, 492, 116],
  [586, 492, 116],
];
const seminar: Spot[] = [
  [225, 465, 125],
  [353, 486, 110],
  [647, 486, 110],
  [775, 465, 125],
  [483, 469, 99],
];
const full: Spot[] = [
  [383, 362, 104],
  [496, 340, 106],
  [603, 369, 103],
  // 两翼的前席放在后排两个屏幕之间，缩到横屏全景时名牌仍能点到本人。
  [180, 439, 110],
  [286, 415, 101],
  [242, 520, 104],
  [820, 439, 105],
  [707, 415, 103],
  [758, 520, 100],
  [401, 475, 98],
  [502, 471, 99],
  [597, 465, 93],
];
const clusters: Spot[] = [
  [490, 373, 148],
  [254, 505, 139],
  [748, 479, 139],
  [499, 489, 144],
];
const sideSeats: Spot[] = [
  [215, 459, 115],
  [771, 451, 116],
  [285, 377, 99],
  [700, 373, 101],
  [317, 514, 100],
  [675, 514, 100],
];

function around({ seats, speech }: Table, table: Spot, compact = false): Meeting {
  const [x, y, size] = table;
  if (seats.length >= 4) {
    // 大圆桌前后各摆一对座位，左右留给靠走道的两只蜂。
    const spots: Spot[] = [
      [x - 108, y - 19, 103],
      [x + 108, y - 19, 103],
      [x - 51, y - 85, 101],
      [x + 51, y - 85, 101],
      [seats.length === 5 ? x : x - 50, y + 42, 96],
      [x + 50, y + 42, 96],
    ];
    return {
      table,
      stations: seats.map((seat, i) => ({ ...place(seat, spots[i]!), nearSide: i >= 4 })),
      speech,
    };
  }
  const stations = seats.map((seat, i): Station => {
    // 中间的蜂在圆桌后方，左右两席相向而坐。
    const side = seats.length === 1 ? 0 : i === 0 ? -1 : i === 1 ? 1 : 0;
    // 小圆桌的后席再向后挪一点，避开左右两席的名牌。
    const depth = side ? 0.108 : compact ? 0.48 : 0.375;
    const spot: Spot = [x + side * size * 0.466, y - size * depth, size * 0.644];
    return { seat, spot, mirror: side > 0 };
  });
  return { table, stations, speech };
}

function place(seat: Seat, spot: Spot): Station {
  return { seat, spot, mirror: spot[0] > 500 };
}

// 取景至少容纳后排头顶到前排电脑。脚下留四分之一工位可裁，名牌像素由样式另留。
export function studioSpan(level: Level): number {
  const stations = [...level.stations, ...level.meetings.flatMap((table) => table.stations)];
  if (!stations.length) return 0;
  const back = Math.min(...stations.map(({ spot: [, y, size] }) => y - size));
  const front = Math.max(...stations.map(({ spot: [, y, size] }) => y - size / 4));
  return (front - back) / 1000;
}

function studio(groups: Table[], members: Seat[]): Level {
  const small = groups.length === 0 && smallTeams[members.length];
  const smallGroup = groups.length === 1 && members.length <= seminar.length;
  let spots = full.slice(groups.length * 3);
  if (small) spots = small;
  else if (smallGroup) spots = seminar;
  else if (!groups.length && members.length <= team.length)
    spots = members.length === 6 ? [...team.slice(0, 5), [500, 469, 115]] : team;
  return {
    meetings: groups.map((table, j) =>
      around(
        table,
        smallGroup ? (members.length ? [500, 377, 181] : [500, 418, 245]) : clusters[j]!,
        !smallGroup,
      ),
    ),
    stations: members.map((seat, j) => place(seat, spots[j]!)),
    coffee: small && !members.length ? [500, 442, 224] : undefined,
  };
}

// 大厅的可用地面呈菱形，每组三席也可以摆一张会议桌。从后向前放整桌，
// 再沿过道安放独立工位。这样筛选和持续的任务进度不需要做碰撞检测。
function hall(groups: Table[], members: Seat[]): Level {
  const count = groups.length * 3 + members.length;
  const { rows, gap, back, front } =
    count <= 18
      ? { rows: [3, 6, 6, 3], gap: 106, back: 327, front: 611 }
      : count <= 30
        ? { rows: [3, 6, 9, 6, 6], gap: 84, back: 319, front: 606 }
        : { rows: [3, 6, 9, 12, 9, 6, 3], gap: 66, back: 302, front: 613 };
  const meetings: Meeting[] = [];
  const stations: Station[] = [];
  for (const [row, columns] of rows.entries()) {
    const bottom = back + ((front - back) * row) / (rows.length - 1);
    const remaining = (groups.length - meetings.length) * 3 + members.length - stations.length;
    if (!remaining) break;
    // 圆桌占三格。末排混有散席时仍按整桌对齐，否则后席会压到上一排工位中心。
    const slots = groups.length > meetings.length ? Math.ceil(remaining / 3) * 3 : remaining;
    const occupied = Math.min(slots, columns);
    for (let i = 0; i < columns; i += 3) {
      const mid = 500 + (i + 1 - (occupied - 1) / 2) * gap;
      const group = groups[meetings.length];
      if (group) {
        meetings.push(around(group, [mid, bottom + gap * 0.06, gap * 1.41]));
      } else {
        for (const side of [-1, 0, 1]) {
          const seat = members[stations.length];
          if (!seat) break;
          const x = mid + side * gap;
          const y = bottom + Math.abs(x - 500) * 0.024;
          stations.push(place(seat, [x, y, gap * 0.81]));
        }
      }
    }
  }
  return { meetings, stations };
}

export function floorPlan(
  tables: Table[],
  singles: Seat[],
): { large: boolean; dense: boolean; levels: Level[] } {
  const only = tables.length === 1 ? tables[0] : undefined;
  if (
    only &&
    only.seats.length >= 4 &&
    only.seats.length <= 6 &&
    singles.length <= sideSeats.length
  ) {
    return {
      large: false,
      dense: false,
      levels: [
        {
          meetings: [around(only, [495, 420, 232])],
          stations: singles.map((seat, i) => place(seat, sideSeats[i]!)),
        },
      ],
    };
  }
  const groups: Table[] = [];
  for (const table of tables) {
    const { seats, speech } = table;
    // 四人讨论分成两对，避免最后一人单独成桌。
    for (let i = 0; i < seats.length;) {
      const size = seats.length - i === 4 ? 2 : 3;
      const part = seats.slice(i, i + size);
      i += size;
      groups.push({
        id: table.id,
        seats: part,
        speech: part.some((s) => s.speaker) ? speech : undefined,
      });
    }
  }
  const count = groups.length * 3 + singles.length;
  const large = count > full.length;
  if (!large) return { large, dense: false, levels: [studio(groups, singles)] };
  const levels: Level[] = [];
  let offset = 0;
  for (let i = 0; i < groups.length || offset < singles.length; i += 16) {
    const batch = groups.slice(i, i + 16);
    const members = singles.slice(offset, offset + 48 - batch.length * 3);
    offset += members.length;
    levels.push(hall(batch, members));
  }
  return { large, dense: count > 30, levels };
}
