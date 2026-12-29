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

const cycle = [0, 1, 2, 1, 0, 5, 4, 5];
const talking = [0, 1, 3, 1, 0, 3, 0, 1];
const listening = [0, 1, 0, 3, 0, 3, 1, 0];
const turned = [0, 1, 2, 1, 0, 3, 2, 3];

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
) {
  if (!atlas) return;
  const seed = deskSeed(name);
  const look = appearance ?? seed % LOOK_COUNT;
  const facingAway = mode === "meeting" && nearSide && !speaker;
  const frames = mode === "desk" ? cycle : speaker ? talking : facingAway ? turned : listening;
  const blinkPose = mode === "desk" ? 3 : 2;
  const speed = working || speaker ? 8 : 3.6;
  let last = -1;
  const draw = (seconds: number) => {
    const time = seconds + (seed % 317) / 37;
    const tick = working ? Math.floor(time * 7) : 0;
    const blink = !facingAway && seconds > 0 && time % 4.33 < 0.164;
    const pose = blink ? blinkPose : frames[Math.floor(time * speed) % frames.length]!;
    const key = tick * 6 + pose;
    if (key === last) return;
    if (last !== -1) c.clearRect(0, 0, 1, 1);
    last = key;
    c.save();
    if (mirror) {
      c.translate(1, 0);
      c.scale(-1, 1);
    }
    ground(c, mode);
    if (mode === "desk") {
      tile(c, atlas, look, pose);
      terminal(c, tick, attention ? "?" : error ? "!" : working ? "" : "…", mirror);
    } else {
      const row = speaker ? 7 : facingAway ? 8 : 6;
      tile(c, atlas, look + (pose % 2) / 2, row + Math.floor(pose / 2) / 2, 0.5);
    }
    c.restore();
  };
  draw(0);
  return draw;
}
