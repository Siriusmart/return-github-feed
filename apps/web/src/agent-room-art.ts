import type { Seat } from "./agent-room-state";

// 一把椅子一个局部坐标系。x 跨过桌面，y 朝座位前方，z 是距地高度。
// 正交相机下平行线不汇聚，三面用各自的基向量画，照明、遮挡顺序在建模时确定。
// 这样显示器、键盘和机器人的大小不受房间人数影响，也不需要常驻 WebGL 上下文。
type Brush = CanvasRenderingContext2D;
type Ink = string | CanvasGradient;

function tile(c: Brush, x: number, y: number, w: number, h: number, color: Ink, r = 0) {
  c.fillStyle = color;
  c.beginPath();
  if (r && c.roundRect) c.roundRect(x, y, w, h, r);
  else c.rect(x, y, w, h);
  c.fill();
}

function oval(c: Brush, x: number, y: number, w: number, h: number, color: Ink, rotation = 0) {
  c.fillStyle = color;
  c.beginPath();
  c.ellipse(x, y, w, h, rotation, 0, 2 * Math.PI);
  c.fill();
}

function shade(c: Brush, y: number, h: number, a: string, b: string) {
  const g = c.createLinearGradient(0, y, 0, y + h);
  g.addColorStop(0, a);
  g.addColorStop(1, b);
  return g;
}

function shadow(c: Brush, x: number, y: number, radius: number, height: number) {
  c.save();
  c.translate(x, y);
  c.scale(radius, height);
  const g = c.createRadialGradient(0, 0, 0, 0, 0, 1);
  g.addColorStop(0, "#20313f66");
  g.addColorStop(1, "#24334900");
  oval(c, 0, 0, 1, 1, g);
  c.restore();
}

function model(c: Brush, yaw: number) {
  const s = Math.sin(yaw),
    a = Math.cos(yaw);
  const depth = 0.46,
    up = Math.sqrt(1 - depth ** 2);
  // 在模型的前面、上面或左侧面贴图。局部原点取各面的左上角。
  function face(
    plane: "front" | "top" | "side",
    x: number,
    y: number,
    z: number,
    paint: () => void,
  ) {
    c.save();
    c.translate(a * x + s * y, depth * (a * y - s * x) - up * z);
    if (plane === "side") c.transform(s, depth * a, 0, up, 0, 0);
    else if (plane === "top") c.transform(a, -s * depth, s, a * depth, 0, 0);
    else c.transform(a, -s * depth, 0, up, 0, 0);
    paint();
    c.restore();
  }
  function box(
    x: number,
    y: number,
    z: number,
    w: number,
    d: number,
    h: number,
    top: string,
    front: string,
    side: string,
  ) {
    face("side", x, y, z + h, () => tile(c, 0, 0, d + 0.35, h, side));
    face("front", x, y + d, z + h, () => tile(c, -0.25, 0, w + 0.25, h, front));
    face("top", x, y, z + h, () => tile(c, 0, 0, w, d + 0.6, top));
  }
  return { face, box };
}

const accents = ["#ef824f", "#38bbaf", "#6d99fc", "#aa87eb", "#e99a27", "#e77895", "#6aba6d"];
function seedOf(name: string) {
  let seed = 0;
  for (const ch of name) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  return seed;
}

function plant(c: Brush, x: number, y: number, scale: number) {
  c.save();
  c.translate(x, y);
  c.scale(scale, scale);
  shadow(c, 2, 0, 30, 8);
  tile(c, -13, -24, 26, 24, shade(c, -24, 24, "#acb6b5", "#fdf6e9"), 6);
  oval(c, 0, -23, 14, 5, "#fff9ed");
  oval(c, 0, -23, 11, 3.5, "#624736");
  for (let i = -2; i <= 2; i++) {
    c.save();
    c.translate(0, -24);
    c.rotate(i * 0.54);
    const h = 24 - Math.abs(i) * 4;
    oval(c, 0, -h, 8, h, i % 2 ? "#197967" : "#37a979");
    oval(c, 2, -h - 3, 4.5, h - 3, i % 2 ? "#48ba82" : "#7ccf84");
    c.restore();
  }
  c.restore();
}

function cup(c: Brush, x: number, y: number) {
  oval(c, x, y, 8, 3, "#55342a44");
  oval(c, x + 5, y - 6, 4.5, 4, "#f6f4ea");
  oval(c, x + 5, y - 6, 2.6, 2, "#a68269");
  tile(c, x - 5, y - 11, 11, 11, shade(c, y - 11, 11, "#ffffff", "#d7dbe1"), 3);
  oval(c, x + 0.5, y - 10, 5.5, 2.3, "#fff");
  oval(c, x + 0.5, y - 10, 4, 1.6, "#764a38");
}

/** 164 × 136。相机绕角色的偏转角按座位变化。 */
export function drawSeat(
  c: Brush,
  name: string,
  mode: Seat["mode"],
  attention: boolean,
  speaker: boolean,
  error: boolean,
  dark: boolean,
  mirror: boolean,
  arrival = 0,
) {
  const seed = seedOf(name);
  const offline = mode === "offline",
    desk = mode === "desk",
    meeting = mode === "meeting";
  const accent = offline ? "#95a4af" : accents[seed % accents.length]!;
  const light = attention ? "#ffbd3d" : error ? "#ff8065" : "#7cfff2";
  const yaw = meeting ? 0.63 : desk ? 0.43 : 0.32;
  const { face, box } = model(c, yaw);
  c.translate(82, 105);
  if (mirror) c.scale(-1, 1);
  shadow(c, 0, 6, 78, 23);
  if (attention || speaker) {
    const glow = c.createRadialGradient(0, -52, 0, 0, -52, 62);
    glow.addColorStop(0, attention ? "#ffb23599" : "#46c9ff88");
    glow.addColorStop(1, "#fff0");
    oval(c, 0, -52, 62, 62, glow);
  }
  if (desk) c.translate(-22, 0);
  // 转椅 / 休息区软座 / 离线充电座
  if (offline) {
    oval(c, 0, 0, 35, 15, "#46566d");
    oval(c, 0, -5, 35, 15, dark ? "#728194" : "#e6ebef");
    tile(c, -6, 11, 12, 2, "#8493a7", 1);
    c.translate(0, 12);
  } else if (desk || meeting) {
    box(-14, -14, 1, 31, 26, 4, "#586779", "#374457", "#303c51");
    box(-4, -7, 4, 8, 8, 16, "#93a5ae", "#617187", "#405068");
    box(-20, -23, 17, 40, 39, 7, "#62728b", "#475571", "#344559");
    box(-22, -26, 20, 44, 9, 42, "#72849d", "#465570", "#303e54");
  } else {
    box(-31, -25, 1, 62, 47, 16, "#83b5af", "#418987", "#306b71");
    box(-32, -27, 14, 64, 14, 26, "#95ccc1", "#549996", "#3c7a7c");
    box(-32, -16, 16, 64, 40, 6, "#8fc8bb", "#6baeaa", "#4a9190");
  }
  // 工作时坐下，发言时转向同桌。只移动机器人，桌椅和屏幕仍在原位。
  c.save();
  c.translate(-12 * arrival, -6 * arrival);
  const robot = model(c, yaw - 0.2 * arrival);
  // 身体、鞋子和手臂
  robot.box(-15, -14, 23, 30, 26, 29, accent, accent, "#4c607f");
  robot.face("front", -15, 13, 49, () => {
    tile(c, 4, 5, 22, 19, "#f7f9fa", 6);
    tile(c, 10, 10, 10, 4, "#344661", 2);
    tile(c, 12, 11, 4, 2, light, 1);
  });
  for (const x of [-14, 4]) {
    robot.box(x, 9, 9, 12, 12, 16, "#8092ac", "#50627d", "#394862");
    robot.box(x - 2, 11, 5, 16, 17, 9, "#f1f5fa", "#c7d1dd", "#9ca9be");
  }
  // 带圆角的陶瓷外壳，前后两层之间留出厚度和高光。
  c.save();
  if (offline) c.translate(0, 6);
  const shell = offline ? "#c3cdd4" : "#f9fbff";
  robot.face("front", -24, 15, 88, () => {
    const inset = meeting ? 19 : desk ? 12 : 9;
    tile(c, -inset, -7, 48, 38, "#a4b4ca", 11);
    tile(c, -inset, -7, 48 + inset, 39, shade(c, -7, 39, shell, "#95a6bc"), 12);
    tile(c, -inset - 3, 6, 10, 21, "#435776", 5);
    tile(c, -inset - 4, 7, 8, 17, accent, 4);
    tile(c, 0, 0, 48, 36, shade(c, 0, 36, "#ffffff", "#c8d3df"), 11);
    tile(c, 5, 5, 40, 25, shade(c, 5, 25, "#101e35", "#314765"), 9);
    tile(c, 8, 6, 30, 2, "#ffffff33", 1);
    for (const x of [16, 33]) {
      if (offline) tile(c, x - 4, 18, 8, 2, "#778aa4", 1);
      else {
        tile(c, x - 2, 12, 5, 10, light, 2.5);
        tile(c, x - 1, 12, 3, 3, "#fff", 1.5);
      }
    }
    if (speaker) oval(c, 25, 23, 3, 2.5, light);
    else if (!offline) tile(c, 22, 22, 6, 1.6, light, 1);
    // 不同成员保留稳定的配件和配色。
    if (seed % 3 === 0) tile(c, 0, -4, 39, 5, accent, 2);
    else if (seed % 3 === 1) {
      for (const x of [5, 32]) tile(c, x, -5, 8, 5, accent, 2);
    }
    tile(c, 13, -15, 3, 10, "#435672", 1);
    oval(c, 14.5, -16, 5, 5, accent);
    oval(c, 13.5, -17.5, 2, 1.6, "#ffffff9c");
    if (speaker)
      for (let i = 0; i < 3; i++) {
        tile(c, 51 + i * 5, 12 - i * 3, 3, 8 + i * 4, "#3ba7ff", 1.5);
      }
  });
  c.restore();
  c.restore();
  if (desk) {
    // 工位、显示器和键盘，屏幕在角色侧前方，面朝看房间的人。
    for (const x of [-21, 58]) box(x, 5, 0, 6, 33, 30, "#fff", "#8291a8", "#536377");
    box(-24, 1, 29, 94, 40, 6, dark ? "#be8f68" : "#ffdb9c", "#ca8954", "#af6c47");
    box(36, 8, 35, 23, 16, 2, "#62738a", "#33415b", "#182434");
    box(44, 11, 37, 6, 6, 13, "#526484", "#516378", "#34445d");
    box(23, 6, 45, 49, 5, 34, "#66778a", "#263448", "#111f36");
    face("front", 23, 11, 79, () => {
      tile(c, 2, 2, 45, 29, "#101e35", 2);
      tile(c, 3, 3, 43, 5, "#2b4561", 1);
      for (let i = 0; i < 3; i++)
        oval(c, 6 + 4 * i, 5.5, 1, 1, ["#ff9475", "#ffe196", "#64dbb5"][i]!);
      for (let i = 0; i < 5; i++) {
        const w = 7 + ((seed >> (i * 2)) & 7);
        const x = i % 3 === 0 ? 6 : 10;
        tile(c, x, 10 + i * 4, w, 2, i % 2 ? "#b997ff" : light, 1);
        tile(c, x + w + 2, 10 + i * 4, 12, 2, "#749dc6", 1);
      }
      if (attention || error) tile(c, 0, 31, 49, 3, light, 1);
    });
    box(-8, 20, 35, 39, 15, 2, "#526178", "#37445c", "#293753");
    face("top", -8, 20, 37, () => {
      for (let i = 0; i < 3; i++)
        for (let j = 0; j < 8; j++) tile(c, 2 + j * 4.6, 2 + i * 4, 3.6, 3, "#cdd6e4", 0.5);
    });
    cup(c, 64, -28);
  } else if (!meeting && !offline) {
    if (seed % 2 === 0) plant(c, 50, 6, 0.69);
    else {
      box(39, -1, 0, 25, 22, 19, "#ffcc91", "#d78d63", "#a56847");
      cup(c, 54, -23);
    }
  }
  for (const x of [-18, 14]) {
    robot.face("front", x - 12 * arrival, 20, 43 + arrival * 5, () => {
      tile(c, -5, 0, 12, 15, shade(c, 0, 15, "#ffffff", "#bdcad9"), 6);
      tile(c, -4, 9, 10, 5, accent, 2.5);
    });
  }
}

/** 一张贯穿整组的会议桌，左右座位朝中间。 */
export function drawTable(c: Brush, w: number, dark: boolean) {
  shadow(c, w / 2, 46, w * 0.47, 16);
  for (const x of [w * 0.26, w * 0.74]) tile(c, x - 9, 26, 18, 23, "#53667a", 4);
  tile(c, 19, 10, w - 38, 33, "#ac6e47", 17);
  tile(
    c,
    19,
    4,
    w - 38,
    33,
    shade(c, 4, 33, dark ? "#bd8a66" : "#ffdfa4", dark ? "#e9b17b" : "#f6bd80"),
    17,
  );
  tile(c, 39, 5, w - 78, 1.5, "#ffffff99", 1);
  for (let x = 74; x < w - 50; x += 140) {
    if (Math.abs(x - w / 2) < 40) continue;
    c.save();
    c.translate(x, 19);
    c.transform(1, 0.1, -0.35, 0.55, 0, 0);
    tile(c, -11, -14, 22, 28, "#fff", 1);
    for (let n = 0; n < 3; n++) tile(c, -8, -9 + n * 5, 14, 2, "#81aacd", 1);
    tile(c, 14, -11, 3, 23, "#31556d", 1);
    c.restore();
    cup(c, x - 24, 23);
  }
  plant(c, w / 2, 24, 0.42);
}

/** 后墙和窗外街景，按整间房的宽度绘制一次。 */
export function drawWall(c: Brush, w: number, dark: boolean) {
  const mid = w / 2;
  const pad = Math.min(38, w * 0.06);
  const bay = Math.min(108, w * 0.17);
  const frame = dark ? "#52637e" : "#faf7ed";
  tile(
    c,
    0,
    0,
    w,
    104,
    shade(c, 0, 100, dark ? "#253048" : "#afd4d6", dark ? "#43566e" : "#d9e9dd"),
  );
  tile(c, 0, 92, w, 12, dark ? "#263343" : "#8b9b95");
  tile(c, 0, 92, w, 4, frame);
  tile(c, 0, 104, w, 14, shade(c, 104, 14, "#16274133", "#16274100"));
  for (const x of [pad, mid + bay]) {
    const width = mid - bay - pad;
    tile(c, x - 5, -12, width + 10, 92, dark ? "#18263d" : "#91acb4", 4);
    tile(
      c,
      x,
      -10,
      width,
      82,
      shade(c, 0, 68, dark ? "#182553" : "#87d1fb", dark ? "#947b99" : "#fff5ce"),
    );
    c.save();
    c.beginPath();
    c.rect(x, 0, width, 71);
    c.clip();
    if (x < mid) {
      oval(c, x + width * 0.29, 22, 12, 12, dark ? "#fff9d9" : "#fffbe5");
      if (dark) oval(c, x + width * 0.29 + 5, 18, 11, 11, "#3f4470");
    }
    for (let i = 0; i < width; i += 19) {
      const h = 12 + Math.abs(Math.round(Math.cos(i) * 22));
      tile(c, x + i, 73 - h, 17, h, dark ? "#314267" : "#abc9d5");
      for (let r = 0; r < h - 5; r += 6) {
        tile(c, x + i + 3, 76 - h + r, 4, 3, dark && r % 4 ? "#ffcc77" : "#ffffff55");
        tile(c, x + i + 10, 76 - h + r, 4, 3, "#ffffff44");
      }
      oval(c, x + i, 73, 20, 9 + (h % 10), dark ? "#1e3650" : "#70b8a5");
    }
    c.restore();
    for (let i = 0; i < width - 16; i += 78) tile(c, x + i, 0, 5, 72, frame);
    tile(c, x + width - 5, 0, 5, 72, frame);
    tile(c, x, 32, width, 3, frame);
    tile(c, x - 9, 75, width + 18, 6, dark ? "#263854" : "#afb7ac", 1);
    tile(c, x - 9, 70, width + 18, 6, frame, 2);
    if (width > 112) plant(c, x + width - 26, 71, 0.48);
  }
  // 立体蜂巢灯牌与木质矮柜
  tile(c, mid - bay + 6, 0, bay * 2 - 12, 98, dark ? "#26354e" : "#436370");
  for (let x = mid - bay + 12; x < mid + bay - 8; x += 9) tile(c, x, 0, 2, 96, "#101c3626");
  c.save();
  c.translate(mid, 33);
  c.lineWidth = 3;
  c.lineJoin = "round";
  c.strokeStyle = "#ffd06a";
  for (const r of [19, 10]) {
    c.beginPath();
    for (let i = 0; i < 6; i++)
      c.lineTo(r * Math.sin((i * Math.PI) / 3), r * Math.cos((i * Math.PI) / 3));
    c.closePath();
    c.stroke();
  }
  oval(c, 0, 0, 3, 3, "#fff6c5");
  c.restore();
  const left = mid - bay + 13;
  const span = 2 * (bay - 13);
  shadow(c, mid, 105, bay, 12);
  tile(c, left + 6, 87, span - 12, 19, "#715848", 2);
  tile(c, left, 78, span, 23, "#ac754e", 2);
  for (let i = 0; i < 3; i++) {
    const x = left + (i * span) / 3;
    tile(c, x + 1, 78, span / 3 - 2, 22, "#d69c6a", 2);
    tile(c, x + span / 6 - 5, 83, 10, 2, "#785d44", 1);
  }
  tile(c, left - 2, 72, span + 4, 7, "#ffe0ac", 2);
  plant(c, mid + span * 0.33, 73, 0.54);
  for (let i = 0; i < 4; i++) tile(c, left + 5 + i * 5, 56 + i, 4, 17 - i, accents[i]!);
  if (w > 460) {
    plant(c, pad, 105, 1);
    plant(c, w - pad, 105, 1.12);
  }
}
