// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startPressSeries } from "./press-series";

const done = document.createElement("button");
const send = document.createElement("button");
/** 第一下按的时候，「发送」已经在 (90–134, 112–156) 了 */
let beside = false;
let once = false;
const clicked = vi.fn();
const pressed = vi.fn();
let now = 0;

/** 浏览器里点一下的几个事件；返回按下时焦点会不会被抢走 */
function tap(target: Element, { x = 100, y = 100, after = 300, detail = 1 } = {}) {
  now += after;
  const fire = (type: string) => {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      detail,
    });
    Object.defineProperty(event, "timeStamp", { value: now });
    return target.dispatchEvent(event);
  };
  fire("pointerdown");
  const takesFocus = fire("mousedown");
  fire("click");
  return takesFocus;
}

done.addEventListener("pointerdown", (event) => startPressSeries(done, event, { once }));

beforeEach(() => {
  document.body.append(done, send);
  for (const type of ["pointerdown", "mousedown"]) send.addEventListener(type, pressed);
  send.addEventListener("click", clicked);
  now += 10_000;
  beside = once = false;
  const box = new DOMRect(90, 112, 44, 44);
  document.elementFromPoint = (x, y) =>
    beside && x >= box.left && x < box.right && y >= box.top && y < box.bottom ? send : null;
  vi.spyOn(send, "getBoundingClientRect").mockReturnValue(box);
});
afterEach(() => {
  // 换个地方点一下，把上一条的收掉
  tap(document.body, { x: 900, y: 900 });
  vi.clearAllMocks();
});

it("连点「完成」，后面几下落到挪过来的「发送」上：不发送、不抢焦点，一直连点也不算", () => {
  expect(tap(done)).toBe(true);
  for (const after of [190, 370, 640]) expect(tap(send, { after })).toBe(false);
  expect(tap(send, { x: 110, y: 112 })).toBe(false);
  expect(clicked).not.toHaveBeenCalled();
  expect(pressed).not.toHaveBeenCalled();
});

it("「发送」原来就在旁边：马上点它照常发送，挪到原处的那一截还是不算", () => {
  beside = true;
  tap(done);
  expect(tap(send, { y: 108, after: 200 })).toBe(false);
  expect(clicked).not.toHaveBeenCalled();
  for (const y of [112, 124]) expect(tap(send, { y, after: 200 })).toBe(true);
  expect(clicked).toHaveBeenCalledTimes(2);
});

it("一直盯着挪过来的按钮点，两秒后就算数，不会永远点不动", () => {
  tap(done);
  for (let i = 0; i < 4; i++) tap(send, { after: 500 });
  expect(clicked).not.toHaveBeenCalled();
  tap(send, { after: 500 });
  expect(clicked).toHaveBeenCalledOnce();
});

it("停一下再点、换个地方点都照常；之后的连点也不再拦", () => {
  tap(done);
  expect(tap(send, { after: 700 })).toBe(true);
  tap(send, { after: 100 });
  expect(clicked).toHaveBeenCalledTimes(2);
  tap(done);
  tap(send, { y: 146, after: 100 });
  expect(clicked).toHaveBeenCalledTimes(3);
});

it("接着点它自己照常算", () => {
  const again = vi.fn();
  done.addEventListener("click", again);
  tap(done);
  tap(done, { after: 100 });
  expect(again).toHaveBeenCalledTimes(2);
  done.removeEventListener("click", again);
});

it("once：接着点它自己也不算，连点多久都不算；停一下再点才算", () => {
  const again = vi.fn();
  done.addEventListener("click", again);
  once = true;
  tap(done);
  for (let i = 0; i < 9; i++) expect(tap(done, { after: 300 })).toBe(false);
  expect(again).toHaveBeenCalledOnce();
  tap(done, { after: 700 });
  expect(again).toHaveBeenCalledTimes(2);
  done.removeEventListener("click", again);
});

it("连点以后马上用键盘按「发送」：不当成连点", () => {
  tap(done);
  tap(send);
  // 键盘按出来的 click 没有按下，detail 是 0
  send.click();
  expect(clicked).toHaveBeenCalledOnce();
});
