import { describe, expect, it } from "vitest";
import { DOCK_LIMITS } from "./agent-room-dock";
import { PAN_KEEP, panPadding } from "./agent-room-gestures";

describe("悬浮对话窗口与 3D 房间平移范围", () => {
  it("悬浮对话窗口只为右侧工具条和顶部工具留位，允许拉宽覆盖底层 3D 房间", () => {
    expect(DOCK_LIMITS.minWidth).toBe(360);
    expect(DOCK_LIMITS.minHeight).toBe(240);
    // 左边距 14 + 右工具条 62 + 间隔 12 = 88，不再为并行挤放 3D 房间预留 460px。
    expect(DOCK_LIMITS.besideWidth).toBe(88);
    expect(DOCK_LIMITS.aboveHeight).toBe(62);
    for (const width of [960, 1200, 1440, 1800]) {
      const maxWidth = Math.max(DOCK_LIMITS.minWidth, width - DOCK_LIMITS.besideWidth);
      // 不会盖到最右 62px 的工具条（窗口 left = 14px）
      expect(14 + maxWidth).toBeLessThanOrEqual(width - 62);
      // 在 960px 宽时也能拉宽到 800px 以上，方便阅读宽内容
      expect(maxWidth).toBeGreaterThanOrEqual(872);
    }
  });

  it("可平移时为任意视口计算足够把工位拖离悬浮窗的留白，同时在边界保留可见房间", () => {
    expect(panPadding(1440, 860, false)).toEqual({ x: 0, y: 0 });
    expect(panPadding(0, 860, true)).toEqual({ x: 0, y: 0 });
    for (const [width, height] of [
      [1528, 880],
      [1200, 700],
      [888, 540],
      [600, 360],
    ] as const) {
      const pad = panPadding(width, height, true);
      expect(pad.x).toBe(width - PAN_KEEP.x);
      expect(pad.y).toBe(height - PAN_KEEP.y);
      // 拖到最右或最上时，房间边界仍留在视口内至少 PAN_KEEP
      expect(width - pad.x).toBe(PAN_KEEP.x);
      expect(height - pad.y).toBe(PAN_KEEP.y);
    }
    // 矮屏或超窄屏不产生负留白
    expect(panPadding(160, 120, true)).toEqual({ x: 0, y: 0 });
  });
});
