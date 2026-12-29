import type { Seat } from "./agent-room-state";

// Blender 固定机位烘焙的六列动作图集。工位和圆桌使用不同姿态，
// 最后一格是圆桌。房间只解码当前光照的一份图集，不需要 WebGL 上下文。
function tile(c: CanvasRenderingContext2D, atlas: HTMLImageElement, row: number, col: number) {
  const side = atlas.naturalWidth / 6;
  c.drawImage(atlas, col * side + 1, row * side + 1, side - 2, side - 2, 0, 0, 1, 1);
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
  if (atlas) tile(c, atlas, 7, 5);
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
const talking = [0, 1, 2, 1, 0, 4, 0, 4];
const listening = [1, 2, 3, 2, 1, 5, 4, 5];
export function deskSeed(name: string) {
  let value = 0;
  for (const ch of name) value = (value * 31 + ch.charCodeAt(0)) >>> 0;
  return value;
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
) {
  if (!atlas) return;
  const seed = deskSeed(name);
  // 图集第六行第一格是盖毯睡觉，剩余五格留给圆桌近侧朝向桌心的听众。
  const facingAway = nearSide && !speaker;
  const rows = {
    desk: appearance ?? seed % 3,
    meeting: speaker ? 7 : facingAway ? 5 : 6,
  };
  const row = rows[mode];
  const frames = speaker ? talking : facingAway ? listening : cycle;
  const speed = working || speaker ? 8 : 3.6;
  let last = -1;
  const draw = (seconds: number) => {
    const time = seconds + (seed % 317) / 37;
    const tick = working ? Math.floor(time * 7) : 0;
    const blink = !facingAway && seconds > 0 && time % 4.33 < 0.164;
    const pose = blink ? 3 : frames[Math.floor(time * speed) % frames.length]!;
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
    tile(c, atlas, row, pose);
    if (mode === "desk")
      terminal(c, tick, attention ? "?" : error ? "!" : working ? "" : "…", mirror);
    c.restore();
  };
  draw(0);
  return draw;
}
