import { expect, it, vi } from "vitest";
import { drawSeat } from "./agent-room-art";

it("keeps the animated lines inside the long-edge desk monitor and clear of foreground props", () => {
  const transform = vi.fn<CanvasRenderingContext2D["transform"]>();
  const fillRect = vi.fn<CanvasRenderingContext2D["fillRect"]>();
  const context = {
    canvas: { width: 382 },
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    clearRect: vi.fn(),
    createRadialGradient: () => ({ addColorStop: vi.fn() }),
    drawImage: vi.fn(),
    transform,
    fillRect,
  } as unknown as CanvasRenderingContext2D;
  const draw = drawSeat(context, { naturalWidth: 2304 } as HTMLImageElement, {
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
    [0, 0, 173, 81],
    [1, 0, 250, 125],
    [0, 1, 165, 150],
    [1, 1, 242, 194],
  ] as const) {
    expect(Math.round((x + a * u + c * v) * 382)).toBe(px);
    expect(Math.round((y + b * u + d * v) * 382)).toBe(py);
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
