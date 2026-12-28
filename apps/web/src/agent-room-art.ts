import type { Seat } from "./agent-room-state";

// 一把椅子一个局部坐标系。x 跨过桌面，y 朝座位前方，z 是距地高度。
// 正交相机下平行线不汇聚，三面用各自的基向量画，照明、遮挡顺序在建模时确定。
// 这样显示器、键盘和蜜蜂的大小不受房间人数影响，也不需要常驻 WebGL 上下文。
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

const accents = ["#ec6546", "#14ac9f", "#548af5", "#915cec", "#10acbb", "#f95b89", "#55b749"];
function seedOf(name: string) {
  let seed = 0;
  for (const ch of name) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  return seed;
}

const ink = "#36241c";

function hex(c: Brush, x: number, y: number, w: number, h: number, color: Ink) {
  c.beginPath();
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI * i) / 3;
    c.lineTo(x + w * Math.cos(a), y + h * Math.sin(a));
  }
  c.closePath();
  c.fillStyle = color;
  c.fill();
}

function flower(c: Brush, x: number, y: number, r: number, color: string) {
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI * i) / 3;
    oval(c, x + r * Math.cos(a), y + r * Math.sin(a), r * 0.86, r * 0.61, color, a);
  }
  oval(c, x, y, r * 0.78, r * 0.78, "#e9890a");
  oval(c, x, y - 1, r * 0.6, r * 0.6, "#ffdc53");
}

function jar(c: Brush, x: number, y: number) {
  oval(c, x, y, 12, 3, "#6a351d4d");
  tile(c, x - 9, y - 17, 18, 17, shade(c, y - 17, 17, "#ffee89", "#b95211"), 5);
  tile(c, x - 8, y - 19, 16, 5, "#8d4524", 2);
  oval(c, x, y - 19, 8, 2, "#ffcc88");
  tile(c, x - 7, y - 13, 2, 9, "#fffbdabf", 1);
  hex(c, x + 1, y - 8, 5, 5, "#fff0b4");
}

// 翅膀以胸部为轴，脸随身体倾斜，触角、护目镜和耳机跟随头部。
function bee(
  c: Brush,
  seed: number,
  mode: Seat["mode"],
  speaker: boolean,
  time: number,
  flight: number,
) {
  const idle = mode === "lounge";
  const asleep = mode === "offline";
  const accent = accents[Math.floor(seed / 7) % accents.length]!;
  const phase = time + (seed % 59);
  const lift = idle
    ? 1.75 - flight * (1.36 + Math.sin(phase * 2.75))
    : speaker
      ? Math.sin(phase * 6) * 0.5
      : 0;
  const beat = Math.sin(phase * 18);
  c.save();
  c.translate(idle ? Math.sin(phase * 1.45) * 8 * flight : 0, lift * 5);
  c.rotate(asleep ? -0.2 : idle ? -0.11 + 0.065 * Math.sin(phase * 3) : speaker ? lift * 0.13 : 0);
  for (const side of [-1, 1]) {
    c.save();
    c.translate(0, 11);
    c.scale(side, 1);
    c.rotate(asleep ? 0.52 : idle ? 0.12 + flight * (beat * 0.42 - 0.23) : -0.12);
    oval(c, 26, -6, 22, 10, "#4b7e9c", -0.55);
    oval(c, 26, -7, 21, 9, shade(c, -19, 21, "#ffffff", "#a6f2ff"), -0.55);
    oval(c, 27, -5, 18, 5, "#89d7f4aa", -0.55);
    oval(c, 34, -14, 7, 1.5, "#fff", -0.45);
    oval(c, 25, 5, 16, 7, "#4b7e9c", 0.3);
    oval(c, 25, 4, 15, 6, "#d0f7ff", 0.3);
    c.restore();
    oval(c, side * 10, 34, 5, 7, ink, -side * 0.5);
  }
  oval(c, 0, 15, 21, 22, ink);
  c.save();
  c.clip();
  for (const y of [27, 14]) {
    oval(c, 2, y, 24, 9, "#d37c06");
    oval(c, 2, y - 2, 24, 8, "#ffd638");
    oval(c, 2, y - 8, 24, 8, ink);
  }
  const body = c.createRadialGradient(-5, 21, 6, 0, 17, 22);
  body.addColorStop(0, "#fff2c122");
  body.addColorStop(0.6, "#f5b40000");
  body.addColorStop(1, "#802400b3");
  oval(c, 0, 15, 21, 22, body);
  c.restore();
  if (mode !== "desk") {
    oval(c, -20, 13, 5, 9, ink, -0.45);
    oval(c, 21, speaker ? 2 : 13, 5, 9, ink, 0.6);
  }
  for (const side of [-1, 1]) {
    c.beginPath();
    c.moveTo(side * 10, -27);
    c.quadraticCurveTo(side * 10, -40, side * 19, -43);
    c.strokeStyle = ink;
    c.lineWidth = 3;
    c.stroke();
    oval(c, 19 * side, -43, 4, 4, ink);
    oval(c, 19 * side, -44, 1.7, 1.4, "#ffe7a19c");
  }
  const skin = c.createRadialGradient(-6, -26, 3, 0, -14, 29);
  skin.addColorStop(0, "#fff395");
  skin.addColorStop(0.58, "#ffcb2b");
  skin.addColorStop(0.89, "#e57d11");
  skin.addColorStop(1, "#ffbf34");
  oval(c, 1, -11, 29, 25, "#763915");
  oval(c, 1, -12, 28, 24, skin);
  oval(c, -8, -30, 9, 2, "#fff9c9a8", -0.23);
  const gaze = idle ? 1 : 6;
  const blink = asleep || (time > 0 && flight > 0 && phase % 4.1 < 0.16);
  for (const side of [-1, 1]) {
    const x = gaze + 10 * side;
    oval(c, x + side * 5, -5, 4.4, 2.6, "#ff8559");
    if (blink) tile(c, x - 4, -11, 8, 2.4, ink, 1.2);
    else {
      oval(c, x, -12, 4.4, 6, shade(c, -18, 12, "#1a1416", "#653323"));
      oval(c, x - 1, -9, 1, 0.75, "#ffdb9b");
      oval(c, x + 1, -14, 1.55, 1.9, "white");
    }
    if (seed % 4 === 1) {
      c.lineWidth = 2;
      c.strokeStyle = "#4a3123";
      c.beginPath();
      c.arc(x, -12, 8.5, 0, Math.PI * 2);
      c.stroke();
      tile(c, gaze - 2, -13, 4, 2, ink);
    }
  }
  if (speaker || asleep) oval(c, gaze, -3, 3.3, asleep ? 2 : 3 + 1.6 * beat, ink);
  else {
    c.beginPath();
    c.arc(gaze, -6, 4, 0.35, Math.PI - 0.35);
    c.lineWidth = 2;
    c.strokeStyle = ink;
    c.stroke();
  }
  switch (seed % 4) {
    case 0:
      flower(c, -19, -29, 6, "#fffaf0");
      break;
    case 2:
      oval(c, 0, -31, 24, 9, shade(c, -41, 17, accent, "#573126"));
      oval(c, -4, -34, 18, 5, accent);
      oval(c, -10, -36, 5, 1.2, "#ffffff6c");
      oval(c, 13, -28, 21, 4, "#773617");
      oval(c, 13, -29, 21, 3.7, accent);
      break;
    case 3:
      oval(c, -25, -11, 8, 11, ink);
      oval(c, -27, -12, 6, 9, shade(c, -20, 18, accent, "#46223a"));
      oval(c, -28, -13, 4, 6, accent);
      c.beginPath();
      c.moveTo(-27, -11);
      c.quadraticCurveTo(-23, 3, -9, 0);
      c.strokeStyle = ink;
      c.stroke();
      oval(c, -8, 0, 4, 3, ink);
      break;
  }
  c.restore();
}

// 屏幕表示工作状态。行宽随输入变化，不把真实消息画在缩略图上。
function monitor(c: Brush, time: number, working: boolean, attention: boolean, error: boolean) {
  tile(c, 0, 0, 53, 38, "#152237", 3);
  for (let i = 0; i < 3; i++)
    oval(c, 6 + i * 5, 5, 1.5, 1.5, ["#ff8462", "#ffd964", "#57deb6"][i]!);
  if (!working) {
    const color = error ? "#ff988b" : attention ? "#ffd55a" : "#95b2c6";
    oval(c, 26, 22, 11, 11, color);
    c.font = "900 18px sans-serif";
    c.fillStyle = ink;
    c.fillText(error ? "×" : attention ? "?" : "Ⅱ", 20, 28);
    return;
  }
  const pos = time * 1.7;
  for (let i = 0; i < 5; i++) {
    const row = (Math.floor(pos) + i) % 5;
    const indent = row % 2 ? 6 : 0;
    const width = (11 + row * 3) * (i === 4 ? pos % 1 : 1);
    const y = 10 + i * 5.5;
    tile(c, 5 + indent, y, 7, 2.6, "#ca9bff", 1);
    tile(c, 14 + indent, y, width, 2.6, row % 2 ? "#78e7d4" : "#ffcb52", 1);
    if (i === 4) tile(c, 16 + indent + width, y - 1, 2.2, 4.5, "white");
  }
}

function workbench(
  c: Brush,
  working: boolean,
  attention: boolean,
  error: boolean,
  seed: number,
  mirror: boolean,
) {
  const { box, face } = model(c, 0.41);
  c.save();
  c.translate(90, 113);
  for (const x of [-54, 42]) box(x, -14, -3, 12, 35, 27, "#cc8350", "#a55b31", "#783c27");
  box(-60, -24, 20, 120, 51, 9, "#ffdf8c", "#c37536", "#9d552e");
  box(-60, -24, 27, 120, 51, 4, "#ffdf93", "#ffb748", "#ec8e27");
  box(16, -11, 31, 32, 16, 3, "#617481", "#374255", "#242d44");
  box(27, -9, 33, 9, 5, 13, "#5e6876", "#445666", "#24354d");
  box(2, -12, 41, 60, 6, 45, "#51627a", "#39465e", "#202c43");
  face("front", -60, 27, 31, () => {
    tile(c, 0, 0, 120, 1.5, "#fff3b6");
    tile(c, 0, 8, 120, 2, "#7e421a66");
    for (const x of [7, 113]) hex(c, x, 5, 2.3, 2.3, "#ffd476");
  });
  c.restore();
  const draw = (t: number) => {
    const time = t + (seed % 57);
    c.save();
    c.translate(90, 113);
    face("front", 5, -6, 83, () => {
      if (mirror) {
        c.translate(53, 0);
        c.scale(-1, 1);
      }
      monitor(c, time, working, attention, error);
    });
    face("top", -49, -2, 32, () => {
      tile(c, 0, -5, 58, 32, "#483227", 3);
      for (let j = 0; j < 3; j++)
        for (let i = 0; i < 10; i++)
          tile(c, 3 + i * 5.3, 3 + j * 7, 4, 5, j === 2 ? "#ffc157" : "#fff8d6", 0.8);
      for (const i of [0, 1]) {
        const lift = working ? Math.sin(time * 16 + i * Math.PI) * 5 : 0;
        oval(c, 14 + 27 * i, 7 + lift * 0.5, 6, 11 + lift * 0.5, ink, -0.18);
        oval(c, 16 + 27 * i, 14 + lift, 7, 6, "#7e4d28");
        oval(c, 16 + 27 * i, 12 + lift, 7, 6, ink);
      }
    });
    c.restore();
  };
  return draw;
}

// 每个座位 164 × 136，返回局部更新函数。大多数帧只需要更新显示器和键盘。
export function drawSeat(
  c: Brush,
  name: string,
  mode: Seat["mode"],
  attention: boolean,
  speaker: boolean,
  error: boolean,
  dark: boolean,
  mirror: boolean,
  working: boolean,
) {
  const seed = seedOf(name);
  const desk = mode === "desk",
    idle = mode === "lounge",
    offline = mode === "offline";
  if (mirror && !offline) {
    c.translate(164, 0);
    c.scale(-1, 1);
  }
  const base = () => {
    shadow(c, 82, 111, 78, 21);
    if (idle || offline) {
      hex(c, 82, 112, 67, 21, "#794529");
      hex(c, 82, 108, 67, 21, offline ? "#d99431" : "#508c50");
      hex(
        c,
        82,
        104,
        67,
        21,
        offline
          ? "#ffd05f"
          : shade(c, 85, 38, dark ? "#abdb77" : "#eaff8f", dark ? "#308c60" : "#72c158"),
      );
      if (idle) {
        for (const side of [-1, 1]) {
          const x = 82 + side * 48;
          oval(c, x - 6, 95, 6, 14, "#277a55", -0.65);
          oval(c, x + 5, 98, 5, 12, "#389661", 0.82);
          flower(c, x, 89, 6, side === 1 ? "#fffcef" : accents[seed % accents.length]!);
          flower(c, x - side * 19, 109, 4, "#fffbe4");
          oval(c, x - side * 11, 100, 6, 2.5, "#389661", -0.6 * side);
          oval(c, x - side * 30, 112, 2, 1.6, "#ffffaf");
        }
      } else {
        c.fillStyle = dark ? "#d0daf8" : "#6a462e";
        c.font = "bold 16px sans-serif";
        c.fillText("z", 116, 42);
        c.font = "bold 21px sans-serif";
        c.fillText("z", 127, 29);
      }
    } else {
      hex(c, desk ? 51 : 82, 104, 34, 15, "#76391c");
      hex(c, desk ? 51 : 82, 98, 34, 14, "#cf731c");
      hex(c, desk ? 51 : 82, 95, 34, 14, "#ffe59d");
    }
  };
  base();
  const character = (time: number, flight = 1, lean = 0) => {
    c.save();
    c.translate(desk ? 50 : 82, idle ? 55 : offline ? 73 : desk ? 50 : 56);
    if (lean) {
      c.translate(4 * lean, 4 * lean);
      c.rotate(0.15 * lean);
    }
    if (attention || speaker) {
      const glow = c.createRadialGradient(0, 0, 14, 0, 0, 51);
      glow.addColorStop(0, attention ? "#ffae13" : "#4ad3ff");
      glow.addColorStop(1, "#fff0");
      oval(c, 0, 0, 51, 51, glow);
    }
    bee(c, seed, mode, speaker, time, flight);
    c.restore();
  };
  character(0);
  if (desk) {
    const deskArt = () => workbench(c, working, attention, error, seed, mirror);
    const update = deskArt();
    update(0);
    if (!working) return;
    // 偶尔探身看屏幕。其它帧只重画屏幕和两只手，桌椅和角色不动。
    let leaning = false;
    return (time: number, visible: number) => {
      const phase = (time + (seed % 59) * 0.23) % 4.6;
      const lean = visible <= 24 && phase < 1 ? Math.sin(phase * Math.PI) : 0;
      if (lean || leaning) {
        c.clearRect(0, 0, 164, 136);
        base();
        character(lean ? time : 0, 1, lean);
        deskArt();
        leaning = Boolean(lean);
      }
      update(time);
    };
  }
  if (!idle && !speaker) return;
  // 人多时错开采蜜和停歇，落在花上的蜂不参与重绘。
  let resting = false;
  return (time: number, visible: number) => {
    let flight = 1;
    if (idle && visible > 12) {
      const phase = (time + (seed % 97) * 0.31) % 6;
      flight = Math.max(0, Math.min(1, (3.25 - phase) * 2, phase * 2));
      if (resting && !flight) return;
      resting = !flight;
    } else resting = false;
    c.clearRect(0, 0, 164, 136);
    base();
    character(time, flight);
  };
}

export function drawTable(c: Brush, w: number, dark: boolean) {
  const width = w - 24;
  c.translate(w / 2, 0);
  shadow(c, 0, 50, width / 2, 12);
  const top = (y: number, fill: Ink) => {
    c.beginPath();
    for (const side of [-1, 1]) {
      c.lineTo(side * (width / 2 - 18), y + 17 - side * 17);
      c.lineTo((side * width) / 2, y + 17);
      c.lineTo(side * (width / 2 - 18), y + 17 + side * 17);
    }
    c.fillStyle = fill;
    c.fill();
  };
  top(24, "#743813");
  top(21, "#ffb838");
  top(20, "#925025");
  top(17, "#cf7827");
  top(15, "#fff3ab");
  top(14, shade(c, 14, 34, dark ? "#e08a38" : "#eba23b", "#ffe7a2"));
  for (const side of [-1, 1]) {
    c.save();
    c.translate(side * width * 0.31, 30);
    c.transform(1, side * 0.08, -0.48, 0.66, 0, 0);
    tile(c, -13, -16, 25, 32, "#cf9147", 2);
    tile(c, -13, -18, 25, 32, "#fffbec", 2);
    for (let i = 0; i < 4; i++) tile(c, -9, -12 + i * 6, i === 3 ? 11 : 17, 2, "#87a1be");
    tile(c, 15, -15, 4, 28, "#257892", 2);
    c.restore();
  }
  if (w > 240) {
    blossom(c, -28, 34, 0.58, "#fff5df");
    jar(c, 0, 30);
    jar(c, 20, 33);
  } else jar(c, 0, 30);
}

// 窗外按远近叠放天空、云、山坡和花田。夜间改用月光与琥珀吊灯。
function meadow(c: Brush, w: number, dark: boolean) {
  tile(c, 0, 0, w, 93, shade(c, 0, 84, dark ? "#171939" : "#43b6e5", dark ? "#ed8b93" : "#ffefaf"));
  const x = w < 495 ? w * 0.165 : Math.min(w * 0.29, w / 2 - 148);
  glow(c, x, 38, 72, dark ? "#e5c1ff9c" : "#fffad7");
  oval(c, x, 38, 17, 17, dark ? "#fff3c5" : "#fffde5");
  if (dark) {
    oval(c, x + 7, 32, 15, 15, "#443666");
    for (let i = 0; i < w / 14; i++) oval(c, i * 14, (i * 43) % 57, i % 2 ? 1 : 0.6, 1, "#fff6d1");
  } else {
    for (let x = -30; x < w; x += 149) {
      const y = 26 + ((x + 91) % 23);
      const whites = shade(c, y - 11, 22, "#fff", "#ffefdb91");
      for (let i = -1; i <= 1; i++)
        oval(c, x + 18 * i, y + Math.abs(i) * 4, 22, 13 - Math.abs(i) * 6, whites);
    }
  }
  for (let i = 0; i < 3; i++) {
    const y = 48 + i * 12;
    const paint = dark ? ["#535085", "#3b416f", "#213254"] : ["#76bdba", "#489995", "#548c49"];
    const hills = shade(c, y, 28, paint[i]!, dark ? "#cc7e8d" : "#d9e88d");
    for (let x = 0; x < w + 190; x += 167) {
      oval(c, x - i * 65, y + 27, 120, 20 + ((x * 5) % 12), hills);
    }
  }
  for (let i = 0; i < w / 7; i++) {
    const x = 7 * i,
      y = 74 + ((i * 23) % 15);
    if (dark) {
      if (i % 5) continue;
      glow(c, x, y - 5, 7, "#ffb939");
      oval(c, x, y - 5, 1.4, 1.4, "#fff8a9");
    } else oval(c, x, y, 1.8, 1.5, i % 3 ? "#ffe698" : "#fff8f3");
  }
}

function glow(c: Brush, x: number, y: number, r: number, color: string) {
  const g = c.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color);
  g.addColorStop(1, color.slice(0, 7) + "00");
  oval(c, x, y, r, r, g);
}

function blossom(c: Brush, x: number, y: number, scale: number, hue: string) {
  c.save();
  c.translate(x, y);
  c.scale(scale, scale);
  shadow(c, 0, 0, 26, 6);
  for (let i = -2; i <= 2; i++) {
    const h = 17 - Math.abs(i) * 3;
    oval(
      c,
      i * 8,
      -h,
      6,
      h + 3,
      shade(c, -28, 25, i % 2 ? "#d1ed77" : "#83df9a", "#14724f"),
      0.45 * i,
    );
  }
  flower(c, -5, -22, 6, hue);
  flower(c, 10, -11, 4, "#fffde8");
  c.restore();
}

function emblem(c: Brush, x: number, y: number, r: number) {
  c.save();
  c.translate(x, y);
  c.rotate(Math.PI / 2);
  for (const size of [1, 0.8, 0.56, 0.35, 0.16])
    hex(c, 0, 0, r * size, r * size, size === 0.8 || size === 0.35 ? ink : "#ffc638");
  c.restore();
}

export function drawWall(c: Brush, w: number, dark: boolean) {
  const trim = dark ? "#a55b36" : "#eaaa52";
  const wood = dark ? "#4c2a30" : "#935023";
  c.save();
  c.beginPath();
  c.rect(0, 0, w, 94);
  c.clip();
  meadow(c, w, dark);
  // 六边形窗棂和蜂房连为一体。
  for (const side of [-1, 1]) {
    c.save();
    c.translate(w / 2, 0);
    c.scale(side, 1);
    for (let x = 84; x < w / 2 - 12; x += 193) {
      c.beginPath();
      c.moveTo(x, 0);
      c.lineTo(x + 27, 44);
      c.lineTo(x, 92);
      c.moveTo(x + 27, 44);
      c.lineTo(x + 84, 44);
      c.lineTo(x + 111, 0);
      c.moveTo(x + 84, 44);
      c.lineTo(x + 111, 92);
      c.strokeStyle = wood;
      c.lineWidth = 6;
      c.stroke();
      c.strokeStyle = trim;
      c.lineWidth = 3.5;
      c.stroke();
    }
    c.restore();
  }
  tile(c, 0, 0, w, 17, shade(c, 0, 17, "#5420004d", "#54200000"));
  const rim = shade(c, 0, 88, dark ? "#925134" : "#ffd87c", trim);
  for (const edge of [0, w]) {
    const side = edge === 0 ? 1 : -1;
    const count = w < 465 ? 1 : w < 650 ? 2 : 3;
    for (let i = 0; i < count; i++)
      for (let j = -1; j < 3; j++) {
        const x = edge + side * (i * 36 + 5),
          y = 17 + j * 41.6 + (i % 2) * 20.8;
        hex(c, x, y, 24.5, 24.5, rim);
        hex(c, x, y, 21, 21, wood);
        hex(
          c,
          x,
          y + 2,
          19.5,
          18.5,
          shade(c, y - 16, 34, (i + j) % 2 ? "#833e1c" : "#b25008", dark ? "#e78716" : "#ffbd33"),
        );
        if (j === 0 && i === 1) jar(c, x, y + 12);
        else oval(c, x + 2, y + 12, 9, 1.1, "#ffec9a73");
      }
    if (w > 535) {
      const x = edge + side * (w < 650 ? 100 : 133);
      tile(c, x - 1, 0, 2, 22, wood);
      hex(c, x, 29, 13, 13, wood);
      hex(c, x, 29, 11, 10, "#ffb928");
      glow(c, x, 30, 38, dark ? "#ff9911d1" : "#ffd3698c");
      oval(c, x, 30, 6, 7, "#fff7b7");
    }
  }
  c.restore();
  tile(c, 0, 85, w, 15, wood);
  tile(c, 0, 86, w, 9, shade(c, 86, 9, trim, "#ffe1a1"));
  tile(c, 0, 100, w, 17, shade(c, 100, 17, "#5827185c", "#58271800"));
  tile(c, 0, 0, w, 5, trim);
  const center = w / 2;
  for (const side of [-1, 1]) {
    const x = side * (w / 2 - 31) + center;
    blossom(c, x, 97, 1.2, "#fffbed");
    if (w > 545) blossom(c, x - side * 46, 96, 0.85, "#ff9490");
    if (w > 360) {
      jar(c, center + side * 106, 94);
      blossom(c, center + side * 132, 96, 0.78, "#fff2b8");
    }
    tile(c, center + side * 70 - 3, 0, 6, 27, "#553523");
    tile(c, center + side * 70 - 1.5, 0, 2, 27, "#eabb79");
  }
  // 屋檐下挂一块有厚度的木招牌，使用客户端的双层蜂巢印记。
  shadow(c, center, 90, 115, 12);
  c.save();
  c.translate(center, 44);
  if (w < 420) c.scale(0.82, 0.82);
  tile(c, -102, -27, 204, 64, "#6c2f16", 17);
  tile(c, -102, -30, 204, 62, shade(c, -30, 62, "#ffed99", "#ed942b"), 16);
  tile(c, -98, -26, 196, 54, shade(c, -26, 54, "#3c1e17", "#673821"), 13);
  for (let i = 0; i < 8; i++) oval(c, i % 2 ? 22 : -16, 20 - i * 6, 71, 0.6, "#f8b64511");
  emblem(c, -71, 0, 19);
  c.font = "800 25px system-ui, sans-serif";
  c.fillStyle = "#fff4ca";
  c.fillText("SuperHive", -45, 9, 130);
  for (const i of [-91, -78, 54, 65, 83]) {
    const h = 9 + ((i * i) % 9);
    tile(c, i, -28, 9, h, shade(c, -28, h, "#ffdb44", "#f09800"), 5);
    oval(c, i + 3, -33 + h, 1, 2, "#fff5ac");
  }
  c.restore();
}
