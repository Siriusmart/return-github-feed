import { describe, expect, it } from "vitest";
import { keepShown, shownShare } from "./row-in-view";

/** 可见范围高 100，行从 top 开始、高 size。 */
const spot = (top: number, size: number, height = 100) => ({
  start: top,
  end: top + size - height,
  height,
});
/** 补完以后行的上缘 */
const settled = (top: number, size: number, share: number, height = 100) =>
  top - keepShown(spot(top, size, height), share);

describe("让选中行照原来露出那么多", () => {
  it("算出露出的比例，比列表还高的行最多占满列表", () => {
    expect(shownShare(spot(10, 50))).toBe(1);
    expect(shownShare(spot(80, 50))).toBe(0.4);
    expect(shownShare(spot(-40, 50))).toBe(0.2);
    expect(shownShare(spot(100, 50))).toBe(0);
    expect(shownShare(spot(-50, 200))).toBe(0.5);
    expect(shownShare(spot(0, 0))).toBe(0);
  });
  it("落到上下沿外面才滚，只滚到原来那么多，从没露出的不动", () => {
    expect(settled(180, 50, 1)).toBe(50);
    expect(settled(-70, 50, 1)).toBe(0);
    expect(settled(95, 50, 0.4)).toBe(80);
    expect(settled(20, 50, 1)).toBe(20);
    expect(settled(300, 50, 0)).toBe(300);
    // 比列表还高时从头显示，已经占满就不动。
    expect(settled(60, 200, 1)).toBe(0);
    expect(settled(-50, 200, 0.5)).toBe(-50);
  });
});
