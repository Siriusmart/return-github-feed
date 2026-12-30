import { expect, it, vi } from "vitest";
import { seatMotion } from "./agent-room-motion";
import { drawSeat, drawTable } from "./agent-room-art";
import { automaticLook, LOOK_COUNT } from "./agent-room-looks";

const atlas = { naturalWidth: 3024, naturalHeight: 3360 } as HTMLImageElement;

function drawing(width = 334) {
  const transform = vi.fn<CanvasRenderingContext2D["transform"]>();
  const fillRect = vi.fn<CanvasRenderingContext2D["fillRect"]>();
  const weights: { alpha: number; mode: GlobalCompositeOperation }[] = [];
  const stack: [number, GlobalCompositeOperation][] = [];
  const drawImage = vi.fn<CanvasRenderingContext2D["drawImage"]>(() => {
    weights.push({ alpha: context.globalAlpha, mode: context.globalCompositeOperation });
  });
  const clear = vi.fn<CanvasRenderingContext2D["clearRect"]>();
  const context = {
    canvas: { width },
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    save() {
      stack.push([context.globalAlpha, context.globalCompositeOperation]);
    },
    restore() {
      [context.globalAlpha, context.globalCompositeOperation] = stack.pop()!;
    },
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    rotate: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    clearRect: clear,
    createRadialGradient: () => ({ addColorStop: vi.fn() }),
    drawImage,
    transform,
    fillRect,
  } as unknown as CanvasRenderingContext2D;
  return { context, drawImage, transform, fillRect, clear, weights };
}

it("uses the resolved member logo before runtime aliases, without guessing a model from the name", () => {
  expect(automaticLook({ username: "Bot", provider: "dsh" })).toBe(6);
  expect(automaticLook({ username: "Bot", provider: "codex", avatar: "deepseek" })).toBe(6);
  expect(automaticLook({ username: "Bot", provider: "codex" })).toBe(3);
  expect(automaticLook({ username: "Bot", provider: "claude" })).toBe(4);
  expect(automaticLook({ username: "Bot", provider: "gemini" })).toBe(5);
  expect(automaticLook({ username: "Bot", provider: "copilot" })).toBe(7);
  expect(automaticLook({ username: "Bot", provider: "bee" })).toBe(8);
  const fallback = automaticLook({ username: "Codex", provider: "custom" });
  expect(fallback).toBe(automaticLook({ username: "Codex" }));
  expect(fallback).toBeGreaterThanOrEqual(0);
  expect(fallback).toBeLessThan(LOOK_COUNT);
});

it("keeps each of the nine desk and roundtable animations inside its own atlas column", () => {
  expect(LOOK_COUNT).toBe(9);
  for (let appearance = 0; appearance < 9; appearance++) {
    for (const [mode, nearSide, speaker, row, count] of [
      ["desk", false, false, 0, 6],
      ["meeting", false, false, 6, 4],
      ["meeting", true, true, 7, 4],
      ["meeting", true, false, 8, 4],
    ] as const) {
      const { context, drawImage } = drawing();
      const draw = drawSeat(context, atlas, {
        name: "Bee",
        appearance,
        mode,
        nearSide,
        speaker,
        working: mode === "desk",
        mirror: !!(appearance % 2),
        attention: false,
        error: false,
      });
      for (let frame = 1; frame < 180; frame++) draw!(frame / 30);
      const visited = new Set<number>();
      const size = mode === "desk" ? 336 : 168;
      for (const [, x, y, w, h] of drawImage.mock.calls) {
        expect([w, h]).toEqual([size - 2, size - 2]);
        const dx = (x - 1 - appearance * 336) / size;
        const dy = (y - 1 - row * 336) / size;
        expect(mode === "desk" ? [0] : [0, 1]).toContain(dx);
        expect(mode === "desk" ? [0, 1, 2, 3, 4, 5] : [0, 1]).toContain(dy);
        visited.add(dx + dy * (336 / size));
      }
      expect(visited.size).toBe(count);
    }
  }
  const { context, drawImage } = drawing();
  drawTable(context, atlas);
  expect(drawImage).toHaveBeenCalledWith(atlas, 2689, 3025, 334, 334, 0, 0, 1, 1);
});

it("keeps the animated lines inside the long-edge desk monitor and clear of foreground props", () => {
  const { context, transform, fillRect } = drawing();
  const draw = drawSeat(context, atlas, {
    name: "Codex",
    mode: "desk",
    working: true,
    nearSide: false,
    mirror: false,
    attention: false,
    speaker: false,
    error: false,
  });

  // 图集去掉留边后屏幕的四角，单位为像素。
  const [a, b, c, d, x, y] = transform.mock.calls[0]!;
  for (const [u, v, px, py] of [
    [0, 0, 151, 70],
    [1, 0, 219, 109],
    [0, 1, 144, 131],
    [1, 1, 211, 170],
  ] as const) {
    expect(Math.round((x + a * u + c * v) * 334)).toBe(px);
    expect(Math.round((y + b * u + d * v) * 334)).toBe(py);
  }

  for (let tick = 1; tick <= 75; tick++) draw!(tick / 7);
  // 阴影以原点为中心。屏幕下方左右各预留空间给帽檐和绿植。
  const lines = fillRect.mock.calls.filter(([left]) => left >= 0);
  expect(lines.length).toBeGreaterThan(0);
  for (const [left, top, width, height] of lines) {
    const inset = top > 0.6 ? 0.18 : 0.05;
    expect(left).toBeGreaterThanOrEqual(inset);
    expect(left + width).toBeLessThanOrEqual(1 - inset);
    expect(top).toBeGreaterThan(0);
    expect(top + height).toBeLessThan(1);
  }
});

it("paces hand strikes separately from speech and resting, blinking between gestures", () => {
  const run = (role: Parameters<typeof seatMotion>[0], name = "Codex") => {
    const frame = seatMotion(role, name);
    return Array.from({ length: 720 }, (_, i) => frame(i / 60));
  };
  const typing = run("typing");
  expect(typing).not.toEqual(run("typing", "Codex2"));
  expect(typing.some(({ from, to, t }) => from !== to && t > 0.35 && t < 0.65)).toBe(true);
  expect(typing.some(({ from, to }) => from === 0 && to === 0)).toBe(true);
  expect(
    typing.every(
      ({ tick }, i) => i === 0 || (tick >= typing[i - 1]!.tick && tick <= typing[i - 1]!.tick + 1),
    ),
  ).toBe(true);

  const speech = run("speaking");
  const listening = run("listening");
  const gestures = (frames: typeof speech) =>
    frames.filter(({ from }, i) => i && frames[i - 1]!.from !== from).length;
  expect(gestures(speech)).toBeGreaterThan(gestures(listening));
  expect(run("resting").every(({ tick }) => tick === 0)).toBe(true);
  for (const [frames, blink] of [
    [typing, 3],
    [listening, 2],
    [speech, 2],
  ] as const) {
    expect(frames[0]!.from).not.toBe(blink);
    expect(frames.some(({ from, to }) => from === blink && to === blink)).toBe(true);
    expect(
      frames.every(
        ({ from, to }) =>
          from === to || ((from !== blink || to === 0) && (to !== blink || from === 0)),
      ),
    ).toBe(true);
  }
});

it("keeps fixed props out of in-between layers and preserves opacity and transform state", () => {
  const { context, clear, weights } = drawing();
  const draw = drawSeat(context, atlas, {
    name: "Codex",
    mode: "desk",
    working: true,
    nearSide: false,
    mirror: true,
    attention: false,
    speaker: false,
    error: false,
  })!;
  const motion = seatMotion("typing", "Codex");
  const second = Array.from({ length: 180 }, (_, i) => i / 60).find((time) => {
    const step = motion(time);
    return step.t > 0.35 && step.t < 0.65 && step.tick === motion(0).tick;
  })!;
  expect(second).toBeDefined();
  clear.mockClear();
  weights.length = 0;
  draw(second);
  expect(weights.length).toBeGreaterThan(1);
  for (let i = 0; i < weights.length; i += 2) {
    const left = weights[i]!,
      right = weights[i + 1]!;
    expect(left.alpha + right.alpha).toBeCloseTo(1);
    expect(right.mode).toBe("lighter");
  }
  expect(context.globalCompositeOperation).toBe("source-over");
  expect(context.globalAlpha).toBe(1);
  for (const [x, y, w, h] of clear.mock.calls) {
    // 脚、椅脚和屏幕左上边缘 (144,64–99) 均不能跟着头盔移动。
    expect((y + h) * 334).toBeLessThan(220);
    expect(y * 334 > 99 || (x + w) * 334 < 144).toBe(true);
  }
  const count = weights.length;
  draw(second);
  expect(weights).toHaveLength(count);
});

it("limits small hall seats to at most two atlas samples per visible update", () => {
  const { context, weights } = drawing(160);
  const draw = drawSeat(context, atlas, {
    name: "Codex",
    mode: "desk",
    working: true,
    nearSide: false,
    mirror: false,
    attention: false,
    speaker: false,
    error: false,
  })!;
  const counts = Array.from({ length: 120 }, (_, i) => {
    weights.length = 0;
    draw((i + 1) / 12);
    return weights.length;
  });
  expect(new Set(counts)).toEqual(new Set([0, 1, 2]));
});

it("首次停在原始姿态时只画整格和屏幕内容，从其它姿态开始才逐层重贴", () => {
  const find = (from: number) =>
    Array.from({ length: 300 }, (_, i) => "Bot" + i).find(
      (name) => seatMotion("typing", name)(0).from === from,
    )!;
  const seat = (name: string) => ({
    name,
    mode: "desk" as const,
    working: true,
    nearSide: false,
    mirror: false,
    attention: false,
    speaker: false,
    error: false,
  });
  for (const width of [334, 160]) {
    const neutral = drawing(width);
    drawSeat(neutral.context, atlas, seat(find(0)))!;
    expect(neutral.drawImage).toHaveBeenCalledTimes(1);
    expect(neutral.clear).not.toHaveBeenCalled();
    // 屏幕上的代码行照常画出来，接触阴影都在原点左侧。
    expect(neutral.fillRect.mock.calls.some(([x]) => x >= 0)).toBe(true);
    expect(neutral.fillRect.mock.calls.filter(([x]) => x < 0).length).toBeGreaterThan(0);
    const posed = drawing(width);
    drawSeat(posed.context, atlas, seat(find(1)))!;
    expect(posed.drawImage.mock.calls.length).toBe(width > 160 ? 4 : 2);
    expect(posed.clear).toHaveBeenCalledTimes(width > 160 ? 3 : 1);
  }
});
