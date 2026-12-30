// @vitest-environment jsdom

import { afterEach, expect, it, vi } from "vitest";
import { createArtObserver, deskSize } from "./agent-room-viewport";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("按显示像素给工位分档，密集大厅远景不变，放大后补到原始清晰度", () => {
  const native = 334;
  // 还没布局时沿用原来的固定尺寸。
  expect(deskSize(0, false, native)).toBe(native);
  expect(deskSize(Number.NaN, false, native)).toBe(native);
  expect(deskSize(0, true, native)).toBe(160);
  // 24 席全景在 2 倍屏上约 111 物理像素，保留分层动画，位图减半。
  expect(deskSize(55.71 * 2, false, native)).toBe(167);
  expect(deskSize(132, false, native)).toBe(167);
  expect(deskSize(132.01, false, native)).toBe(224);
  expect(deskSize(180, false, native)).toBe(224);
  expect(deskSize(180.01, false, native)).toBe(native);
  // 48 席一直是远景 160，只有放大跨档才升。
  expect(deskSize(43.77 * 2, true, native)).toBe(160);
  expect(deskSize(150, true, native)).toBe(224);
  expect(deskSize(260, true, native)).toBe(native);
  // 同一档内的细微变化不换尺寸，避免捏合时逐像素重建。
  expect(deskSize(100, false, native)).toBe(deskSize(130, false, native));
  expect(deskSize(140, false, native)).toBe(deskSize(178, false, native));
});

function observers() {
  const intersect = new Map<Element, (entry: Partial<IntersectionObserverEntry>) => void>();
  const resize = new Map<Element, (width: number) => void>();
  const io = { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
  const ro = { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(public callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        io.observe(target);
        intersect.set(target, (entry) =>
          this.callback(
            [
              {
                target,
                isIntersecting: true,
                boundingClientRect: target.getBoundingClientRect(),
                ...entry,
              } as IntersectionObserverEntry,
            ],
            this as unknown as IntersectionObserver,
          ),
        );
      }
      unobserve(target: Element) {
        io.unobserve(target);
        intersect.delete(target);
      }
      disconnect() {
        io.disconnect();
        intersect.clear();
      }
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(public callback: ResizeObserverCallback) {}
      observe(target: Element) {
        ro.observe(target);
        resize.set(target, (width) =>
          this.callback(
            [{ target, contentRect: { width } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          ),
        );
      }
      unobserve(target: Element) {
        ro.unobserve(target);
        resize.delete(target);
      }
      disconnect() {
        ro.disconnect();
        resize.clear();
      }
    },
  );
  return { intersect, resize, io, ro };
}

function canvas(width: number) {
  const root = document.createElement("div");
  root.className = "office-floor";
  const element = document.createElement("canvas");
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, width, width));
  root.append(element);
  document.body.append(root);
  return element;
}

it("整个房间共用观察器，滚出视口不再跟踪尺寸，回来时补一次宽度", () => {
  const { intersect, resize, io, ro } = observers();
  const observe = createArtObserver();
  const first = canvas(56);
  const second = canvas(44);
  const seen: [boolean, number][] = [];
  const stop1 = observe(first, (visible, width) => seen.push([visible, width]));
  const stop2 = observe(second, (visible, width) => seen.push([visible, width]));
  expect(io.observe).toHaveBeenCalledTimes(2);
  // 首次进入视口才开始跟踪尺寸。
  intersect.get(first)!({ isIntersecting: true });
  expect(ro.observe).toHaveBeenCalledWith(first);
  // 尺寸变化只在可见时上报，并把布局宽度交给工位。
  resize.get(first)!(60);
  expect(seen.at(-1)).toEqual([true, 60]);
  // 滚出视口：停止跟踪尺寸，再变尺寸也不通知。
  intersect.get(first)!({ isIntersecting: false });
  expect(ro.unobserve).toHaveBeenCalledWith(first);
  expect(resize.has(first)).toBe(false);
  // 回到视口时用进入回调里的宽度补一次。
  intersect.get(first)!({ isIntersecting: true, boundingClientRect: new DOMRect(0, 0, 70, 70) });
  expect(seen.at(-1)).toEqual([true, 70]);
  // 全部移除后才断开共享观察器，中途移除只取消自己的目标。
  stop1();
  expect(io.unobserve).toHaveBeenCalledWith(first);
  expect(io.disconnect).not.toHaveBeenCalled();
  stop2();
  expect(io.disconnect).toHaveBeenCalledTimes(1);
  expect(ro.disconnect).toHaveBeenCalledTimes(1);
});

it("没有 IntersectionObserver 时直接可见并跟踪尺寸，没有 ResizeObserver 时仍能画", () => {
  const { ro } = observers();
  vi.stubGlobal("IntersectionObserver", undefined);
  const observe = createArtObserver();
  const seen: [boolean, number][] = [];
  const stop = observe(canvas(56), (visible, width) => seen.push([visible, width]));
  expect(seen).toEqual([[true, 56]]);
  expect(ro.observe).toHaveBeenCalledTimes(1);
  stop();
  expect(ro.disconnect).toHaveBeenCalledTimes(1);
  vi.stubGlobal("ResizeObserver", undefined);
  const plain = createArtObserver();
  const seen2: [boolean, number][] = [];
  plain(canvas(56), (visible, width) => seen2.push([visible, width]));
  expect(seen2).toEqual([[true, 56]]);
});
