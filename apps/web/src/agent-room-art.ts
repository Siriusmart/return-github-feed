import { seatMotion } from "./agent-room-motion";
import type { Seat } from "./agent-room-state";
import { deskSeed, LOOK_COUNT } from "./agent-room-looks";

// 每列一款。前六行是打字，第 7–9 行依次为圆桌听众、发言者、近侧听众，
// 圆桌动作按 2×2 排列。末行左边是半格头像，最右一格是桌子。
function tile(
  c: CanvasRenderingContext2D,
  atlas: HTMLImageElement,
  x: number,
  y: number,
  scale = 1,
) {
  const side = atlas.naturalWidth / LOOK_COUNT;
  const size = side * scale - 2;
  c.drawImage(atlas, x * side + 1, y * side + 1, size, size, 0, 0, 1, 1);
}

// 长边工位的桌脚、椅脚在去掉一像素留边后的图格中的位置和阴影半径。
const contactShadows = [
  [0.216, 0.733, 0.075],
  [0.429, 0.661, 0.075],
  [0.571, 0.938, 0.075],
  [0.784, 0.866, 0.075],
  [0.152, 0.868, 0.045],
  [0.287, 0.823, 0.045],
  [0.264, 0.932, 0.045],
  [0.398, 0.887, 0.045],
] as const;

function ground(c: CanvasRenderingContext2D, mode: Seat["mode"]) {
  c.save();
  if (mode === "desk" && c.canvas.width > 160) {
    const shadow = c.createRadialGradient(0, 0, 0, 0, 0, 1);
    shadow.addColorStop(0, "#361b09a0");
    shadow.addColorStop(1, "#53280e00");
    c.fillStyle = shadow;
    for (const [x, y, radius] of contactShadows) {
      c.save();
      c.translate(x, y);
      c.scale(radius, radius * 0.3);
      c.fillRect(-1, -1, 2, 2);
      c.restore();
    }
  }
  if (mode === "desk") {
    c.translate(0.456, 0.804);
    c.scale(0.475, 0.19);
  } else {
    c.translate(0.5, 0.864);
    c.scale(0.26, 0.142);
  }
  const shade = c.createRadialGradient(0, 0, 0, 0, 0, 1);
  shade.addColorStop(0, "#48240e88");
  shade.addColorStop(0.6, "#6535164a");
  shade.addColorStop(1, "#6b3b2000");
  c.fillStyle = shade;
  c.fillRect(-1, -1, 2, 2);
  c.restore();
}

export function drawTable(c: CanvasRenderingContext2D, atlas: HTMLImageElement | undefined) {
  if (atlas) tile(c, atlas, 8, 9);
}

const code = ["#ffd6a1", "#a3d6fd", "#70efca", "#fff5de", "#ebaeec"];
// 将显示内容投到模型的屏幕四角。小屏只表示状态，实际输出始终由弹窗按权限显示。
function terminal(c: CanvasRenderingContext2D, tick: number, symbol: string, mirror: boolean) {
  c.save();
  // 屏幕上边向量、左边向量和左上角随整套工位一起镜像。
  c.transform(0.201966, 0.116183, -0.021324, 0.180889, 0.452459, 0.211061);
  // 保留图集中屏幕的日夜反光。下半部两侧有帽檐和绿植，给它们留出空间。
  if (symbol) {
    if (mirror) {
      c.translate(1, 0);
      c.scale(-1, 1);
    }
    c.scale(0.004, 0.0056);
    c.font = "bold 128px sans-serif";
    c.textAlign = "center";
    c.fillStyle = "#ffda73";
    c.fillText(symbol, 125, 132);
  } else {
    for (let i = 0; i < 5; i++) {
      const n = i + Math.floor(tick / 5);
      c.fillStyle = code[n % code.length]!;
      const indent = i >= 3 || n % 3 ? 0.21 : 0.11;
      const width = 0.29 + ((n * 13) % 5) * 0.06;
      const end = i === 4 ? width * (((tick % 5) + 1) / 5) : width;
      c.fillRect(indent, 0.1 + i * 0.18, end, 0.077);
      if (i === 4) c.fillRect(indent + end + 0.025, 0.804, 0.038, 0.11);
    }
  }
  c.restore();
}

export function drawSeat(
  c: CanvasRenderingContext2D,
  atlas: HTMLImageElement | undefined,
  {
    name,
    appearance,
    mode,
    attention,
    speaker,
    error,
    mirror,
    nearSide,
    working,
  }: Pick<Seat, "mode" | "attention" | "speaker" | "error" | "working"> & {
    name: string;
    appearance?: number | undefined;
    mirror: boolean;
    nearSide: boolean;
  },
  elapsed = 0,
) {
  if (!atlas) return;
  const look = appearance ?? deskSeed(name) % LOOK_COUNT;
  const facingAway = mode === "meeting" && nearSide && !speaker;
  const role =
    mode === "desk"
      ? working
        ? "typing"
        : "resting"
      : speaker
        ? "speaking"
        : facingAway
          ? "turned"
          : "listening";
  const motion = seatMotion(role, name);
  const row = speaker ? 7 : facingAway ? 8 : 6;
  const frame = (pose: number) => {
    if (mode === "desk") tile(c, atlas, look, pose);
    else tile(c, atlas, look + (pose % 2) / 2, row + Math.floor(pose / 2) / 2, 0.5);
  };

  // 先放好桌椅及接触阴影。此后只清除角色和屏幕内容，不让静物跟随动作。
  const size = mode === "desk" ? 334 : 166;
  const layer = makeLayer(c, size, frame);
  const distant = c.canvas.width <= 160;
  const steps = distant ? 4 : 32;
  let lastTick = -1;
  let lastKey = -1;
  const draw = (seconds: number) => {
    const { from, to, t, tick } = motion(seconds);
    // 大厅里击键只移动约 2 像素，跳过显示上无法分辨的中间帧。
    const blend = Math.round(t * steps) / steps;
    const key = blend === 1 ? to : blend === 0 ? from : 6 + from * 6 + to + blend;
    if (key === lastKey && tick === lastTick) return;
    c.save();
    if (mirror) {
      c.translate(1, 0);
      c.scale(-1, 1);
    }
    if (lastKey === -1) {
      ground(c, mode);
      frame(0);
    }
    // 初始中性姿态已由整格给出，无需再逐层贴回同一张图。
    if (lastKey === -1 && key === 0) {
      if (mode === "desk")
        terminal(c, tick, attention ? "?" : error ? "!" : working ? "" : "…", mirror);
    } else if (mode === "desk") {
      if (distant) {
        layer(distantBody, from, to, blend);
      } else {
        if (lastTick !== -1 && lastTick !== tick) layer(monitor, 0, 0, 0);
        layer(body, from, to, blend);
        layer(helmet, from, to, blend);
        layer(hand, from, to, blend);
      }
      if (lastTick !== tick || distant)
        terminal(c, tick, attention ? "?" : error ? "!" : working ? "" : "…", mirror);
    } else {
      layer(facingAway ? rear : speaker ? speaking : listening, from, to, blend);
    }
    c.restore();
    lastTick = tick;
    lastKey = key;
  };
  draw(elapsed);
  return draw;
}

// 对齐的是 Blender 各姿态在图格内的投影锚点，单位为去掉留边后的像素。
// 前两项为位移，第三项为旋转（弧度）。只做刚体变换，不拉伸眼睛和帽子。
// 头、翅、手的转轴不同，直接淡入整张姿态会同时看到两只打字的手。
type Anchor = [x: number, y: number, roll: number];
type Layer = {
  bounds: [left: number, top: number, right: number, bottom: number];
  pivot?: [x: number, y: number];
  anchors?: Anchor[];
};
const monitor: Layer = { bounds: [145, 65, 222, 171] };
const body: Layer = { bounds: [27, 147, 171, 218] };
const distantBody: Layer = { bounds: [15, 10, 223, 218] };
const helmet: Layer = {
  bounds: [16, 10, 140, 174],
  pivot: [92, 132],
  anchors: [
    [0, 0, 0],
    [-3.5, -4.6, -0.085],
    [-3.8, -5.4, -0.075],
    [-0.4, 0.6, -0.013],
    [1.2, 3.1, 0.05],
    [0.8, 1.8, 0.035],
  ],
};
const hand: Layer = {
  bounds: [145, 154, 168, 184],
  pivot: [157, 163],
  anchors: [
    [0, 0, 0],
    [1, 10, 0.23],
    [0, 0, 0],
    [0, 10, 0.23],
    [-1, 0, 0],
    [-1, 10, 0.23],
  ],
};
const listening: Layer = {
  bounds: [28, 1, 142, 98],
  pivot: [89, 66],
  anchors: [
    [0, 0, 0],
    [1, -4, -0.026],
    [0, 0.65, -0.006],
    [-1.5, 2.5, 0.033],
  ],
};
const speaking: Layer = {
  ...listening,
  anchors: [
    [0, 0, 0],
    [2.3, -2.7, -0.044],
    [0, 0.65, -0.006],
    [-1.5, 2.5, 0.033],
  ],
};
const rear: Layer = {
  ...listening,
  anchors: [
    [0, 0, 0],
    [0.8, -2.4, -0.082],
    [-1, 2.5, 0.07],
    [-0.6, 1.7, 0.045],
  ],
};

function makeLayer(c: CanvasRenderingContext2D, size: number, frame: (pose: number) => void) {
  // 以画布实际像素对齐分界，160px 的大厅画布也不会留下半透明接缝。
  const edge = (value: number) => Math.round((value / size) * c.canvas.width) / c.canvas.width;
  return ({ bounds, pivot, anchors }: Layer, from: number, to: number, t: number) => {
    const x = edge(bounds[0]),
      y = edge(bounds[1]),
      w = edge(bounds[2]) - x,
      h = edge(bounds[3]) - y;
    c.clearRect(x, y, w, h);
    c.save();
    c.beginPath();
    c.rect(x, y, w, h);
    c.clip();
    if (t === 0 || t === 1) {
      frame(t === 1 ? to : from);
    } else {
      const weight = (t * t) / (t * t + (1 - t) * (1 - t));
      const a = anchors?.[from],
        b = anchors?.[to];
      // 清空区域里按预乘透明度相加，两个权重之和为 1。
      // 连续两次 source-over 会在中点只剩 75% 不透明度。
      if (pivot && a && b) {
        c.translate(
          (pivot[0] + a[0] + (b[0] - a[0]) * t) / size,
          (pivot[1] + a[1] + (b[1] - a[1]) * t) / size,
        );
      }
      c.save();
      c.globalAlpha = 1 - weight;
      if (pivot && a && b) {
        c.rotate((b[2] - a[2]) * t);
        c.translate(-(pivot[0] + a[0]) / size, -(pivot[1] + a[1]) / size);
      }
      frame(from);
      c.restore();
      c.globalCompositeOperation = "lighter";
      c.globalAlpha = weight;
      if (pivot && a && b) {
        c.rotate((a[2] - b[2]) * (1 - t));
        c.translate(-(pivot[0] + b[0]) / size, -(pivot[1] + b[1]) / size);
      }
      frame(to);
    }
    c.restore();
  };
}
