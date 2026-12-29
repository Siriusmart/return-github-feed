import { expect, it, vi } from "vitest";
import { drawSeat, drawTable } from "./agent-room-art";
import { automaticLook, LOOK_COUNT } from "./agent-room-looks";

const atlas = { naturalWidth: 3024, naturalHeight: 3360 } as HTMLImageElement;

function drawing() {
  const transform = vi.fn<CanvasRenderingContext2D["transform"]>();
  const fillRect = vi.fn<CanvasRenderingContext2D["fillRect"]>();
  const drawImage = vi.fn();
  const context = {
    canvas: { width: 334 },
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    clearRect: vi.fn(),
    createRadialGradient: () => ({ addColorStop: vi.fn() }),
    drawImage,
    transform,
    fillRect,
  } as unknown as CanvasRenderingContext2D;
  return { context, drawImage, transform, fillRect };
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
