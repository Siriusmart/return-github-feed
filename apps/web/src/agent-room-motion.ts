import { deskSeed } from "./agent-room-looks";

// 时长为从上一姿态走到该姿态的毫秒数。重复姿态是停顿。
// Blender 图格的顺序不是播放顺序。眨眼只能从邻近的中性姿态进出。
type Beat = [pose: number, duration: number];
const typing: Beat[] = [
  [1, 162],
  [2, 174],
  [1, 155],
  [0, 192],
  [5, 196],
  [4, 159],
  [5, 176],
  [0, 205],
  [0, 320],
  [1, 204],
  [2, 181],
  [1, 164],
  [0, 157],
  [3, 92],
  [3, 65],
  [0, 121],
  [0, 224],
  [5, 179],
  [4, 172],
  [5, 145],
  [0, 213],
  [0, 430],
];
const resting: Beat[] = [
  [2, 665],
  [0, 807],
  [0, 305],
  [3, 85],
  [3, 72],
  [0, 110],
  [4, 716],
  [0, 884],
  [0, 550],
];
// 发言时 1 是抬手、3 是放手，两者都在张嘴。每句之间收回，给听众留出反应时间。
const speaking: Beat[] = [
  [1, 210],
  [1, 86],
  [0, 155],
  [3, 154],
  [0, 167],
  [1, 246],
  [0, 258],
  [0, 265],
  [2, 79],
  [2, 78],
  [0, 113],
  [0, 219],
  [3, 206],
  [0, 182],
  [1, 176],
  [0, 186],
  [3, 192],
  [0, 276],
  [0, 418],
];
const listening: Beat[] = [
  [1, 543],
  [1, 176],
  [0, 426],
  [3, 218],
  [0, 320],
  [0, 365],
  [2, 82],
  [2, 78],
  [0, 105],
  [0, 182],
  [3, 462],
  [0, 704],
  [0, 587],
];
// 近侧背影的第 2 格是低头，不能照搬正面的闭眼节奏。
const turned: Beat[] = [
  [1, 521],
  [0, 408],
  [2, 294],
  [3, 255],
  [0, 469],
  [0, 398],
  [1, 402],
  [0, 442],
  [3, 518],
  [0, 615],
];

export type Role = "typing" | "resting" | "speaking" | "listening" | "turned";
const scores = { typing, resting, speaking, listening, turned };

export function seatMotion(role: Role, name: string) {
  // 相似名字的尾号也要足以错开动作。首次绘制停在睁眼的原始姿态。
  const seed = Math.imul(deskSeed(name), 0x9e3779b1) >>> 0;
  const score = scores[role];
  const speed = 0.92 + ((seed >>> 8) % 17) / 100;
  const blink = role === "turned" ? -1 : role === "typing" || role === "resting" ? 3 : 2;
  let start = seed % score.length;
  if (score.at(start - 1)![0] === blink) start = 0;
  let duration = 0;
  let strokes = 0;
  const steps = score.map(([to, ms], i) => {
    const from = i === 0 ? 0 : score[i - 1]![0];
    const key = role === "typing" && from !== to;
    const step = { from, to, ms, start: duration, strokes, key };
    duration += ms;
    if (key) strokes++;
    return step;
  });
  const offset = steps[start]!.start;
  return (seconds: number) => {
    const time = seconds * 1000 * speed + offset;
    const cycle = Math.floor(time / duration);
    const cursor = time - cycle * duration;
    const step = steps.find((s) => cursor < s.start + s.ms) ?? steps[0]!;
    const u = (cursor - step.start) / step.ms;
    const t = step.from === step.to ? 0 : u * u * (3 - 2 * u);
    // 屏幕随击键走，思考时字和光标都停在原位。
    const tick = cycle * strokes + step.strokes + (step.key && t >= 0.65 ? 1 : 0);
    return { from: step.from, to: step.to, t, tick };
  };
}
