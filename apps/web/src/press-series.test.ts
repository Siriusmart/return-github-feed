// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startPressSeries } from "./press-series";

const done = document.createElement("button");
const send = document.createElement("button");
const attach = document.createElement("button");
/** 圆形的「发送」、方的附件现在各在哪里；没有的就是还没出现 */
const boxes = new Map<Element, DOMRect>();
const at = (element: Element, x: number, y: number, size = 44) =>
  boxes.set(element, new DOMRect(x, y, size, size));
const inside = (element: Element, x: number, y: number) => {
  const box = boxes.get(element);
  if (!box) return false;
  const [dx, dy] = [x - box.x - box.width / 2, y - box.y - box.height / 2];
  const half = box.width / 2;
  return element === send ? Math.hypot(dx, dy) < half : Math.max(dx, -dx, dy, -dy) < half;
};
let again: (() => boolean) | undefined;
const clicked = vi.fn();
const pressed = vi.fn();
const repeated = vi.fn();
let now = 0;

function fire(target: Element, type: string, init: MouseEventInit) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1, ...init });
  Object.defineProperty(event, "timeStamp", { value: now });
  return target.dispatchEvent(event);
}
/** 浏览器里点一下的几个事件；after 从上一下松手算起，hold 是按了多久。返回按下时焦点会不会被抢走 */
function tap(target: Element, { x = 100, y = 100, after = 300, hold = 0, button = 0 } = {}) {
  const init = { clientX: x, clientY: y, button };
  now += after;
  fire(target, "pointerdown", init);
  const takesFocus = fire(target, "mousedown", init);
  now += hold;
  fire(target, "pointerup", init);
  if (!button) fire(target, "click", init);
  return takesFocus;
}

done.addEventListener("pointerdown", (event) => startPressSeries(event, again));
done.addEventListener("click", repeated);
for (const type of ["pointerdown", "mousedown"]) send.addEventListener(type, pressed);
for (const button of [send, attach]) button.addEventListener("click", clicked);

beforeEach(() => {
  document.body.append(done, send, attach);
  now += 10_000;
  again = undefined;
  boxes.clear();
  document.elementFromPoint = (x, y) =>
    [send, attach].find((element) => inside(element, x, y)) ?? document.body;
  for (const element of [send, attach])
    vi.spyOn(element, "getBoundingClientRect").mockImplementation(
      () => boxes.get(element) ?? new DOMRect(),
    );
});
afterEach(() => {
  // 换个地方点一下，把上一条的收掉
  tap(document.body, { x: 900, y: 900 });
  vi.clearAllMocks();
});

it("连点「完成」，后面几下落到挪过来的「发送」上：不发送、不抢焦点，一直连点也不算", () => {
  expect(tap(done)).toBe(true);
  at(send, 80, 80);
  for (const after of [190, 370, 640]) expect(tap(send, { after })).toBe(false);
  expect(tap(send, { x: 110, y: 112 })).toBe(false);
  expect(clicked).not.toHaveBeenCalled();
  expect(pressed).not.toHaveBeenCalled();
});

it("「发送」原来就在旁边：马上点它照常发送，挪到原处的那一截还是不算", () => {
  at(send, 78, 112);
  tap(done);
  at(send, 78, 100);
  expect(tap(send, { y: 108, after: 200 })).toBe(false);
  expect(clicked).not.toHaveBeenCalled();
  expect(tap(send, { y: 118, after: 200 })).toBe(true);
  expect(clicked).toHaveBeenCalledOnce();
});

it("「发送」是圆的：原来点不到的角上，挪过来以后也不算", () => {
  at(send, 78, 104);
  tap(done);
  at(send, 78, 92);
  // 原来外框的左上角，在圆外面；现在进了圆
  const corner = { x: 84, y: 108 };
  expect(inside(send, corner.x, corner.y)).toBe(true);
  expect(tap(send, { ...corner, after: 200 })).toBe(false);
  expect(clicked).not.toHaveBeenCalled();
  expect(tap(send, { y: 116, after: 200 })).toBe(true);
  expect(clicked).toHaveBeenCalledOnce();
});

it("第一下以后页面滚了、窗口变宽了：原来点得到的照常算，刚从窗口外露出来的不算", () => {
  // 窗口到 x=110 为止，「发送」露出来一半；滚一下往右挪了 12，又整个露出来
  let edge = 110;
  const shown = document.elementFromPoint;
  document.elementFromPoint = (x, y) => (x < edge ? shown.call(document, x, y) : null);
  at(send, 78, 104);
  tap(done);
  edge = 1_000;
  at(send, 90, 104);
  expect(tap(send, { x: 116, y: 116, after: 200 })).toBe(false);
  expect(clicked).not.toHaveBeenCalled();
  expect(tap(send, { x: 104, y: 116, after: 200 })).toBe(true);
  expect(clicked).toHaveBeenCalledOnce();
});

it("一直盯着挪过来的按钮点，两秒后就算数；从点到它的第一下算起，前面等了多久不管", () => {
  tap(done);
  for (let i = 0; i < 6; i++) tap(document.body, { after: 500 });
  at(send, 80, 80);
  for (let i = 0; i < 4; i++) tap(send, { after: 500 });
  expect(clicked).not.toHaveBeenCalled();
  tap(send, { after: 500 });
  expect(clicked).toHaveBeenCalledOnce();
});

it("停一下再点、换个地方点都照常；之后的连点也不再拦", () => {
  tap(done);
  at(send, 80, 80);
  expect(tap(send, { after: 700 })).toBe(true);
  tap(send, { after: 100 });
  expect(clicked).toHaveBeenCalledTimes(2);
  tap(done);
  tap(send, { x: 120, y: 115, after: 100 });
  expect(clicked).toHaveBeenCalledTimes(3);
});

it("按得再久，也从松手开始算隔了多久", () => {
  tap(done, { hold: 5_000 });
  at(send, 80, 80);
  tap(send, { after: 250 });
  expect(clicked).not.toHaveBeenCalled();
  tap(send, { after: 700 });
  expect(clicked).toHaveBeenCalledOnce();
});

it("右键、中键不算点了一下，也不会放过后面的连点", () => {
  tap(done, { button: 2 });
  at(send, 80, 80);
  tap(send, { after: 100 });
  expect(clicked).toHaveBeenCalledOnce();
  boxes.clear();
  tap(done, { after: 700 });
  at(send, 80, 80);
  tap(send, { after: 100, button: 2 });
  tap(send, { after: 100 });
  expect(clicked).toHaveBeenCalledOnce();
});

it("接着点它自己照常算", () => {
  tap(done);
  tap(done, { after: 100 });
  expect(repeated).toHaveBeenCalledTimes(2);
});

it("again 说不算：接着点它自己哪里、点多久都不算；停一下再点才算", () => {
  again = () => false;
  tap(done);
  for (let i = 0; i < 9; i++) expect(tap(done, { after: 300 })).toBe(false);
  expect(tap(done, { x: 128, y: 108 })).toBe(false);
  expect(repeated).toHaveBeenCalledOnce();
  tap(done, { after: 700 });
  expect(repeated).toHaveBeenCalledTimes(2);
});

it("中间点了旁边别的按钮：那就是在做别的事，回头再点它照常算", () => {
  again = () => false;
  at(attach, 118, 80);
  tap(done);
  expect(tap(attach, { x: 120, after: 450 })).toBe(true);
  expect(clicked).toHaveBeenCalledOnce();
  expect(tap(done, { after: 480 })).toBe(true);
  expect(repeated).toHaveBeenCalledTimes(2);
});

it("连点以后马上用键盘按「发送」：不当成连点", () => {
  tap(done);
  at(send, 80, 80);
  tap(send);
  // 键盘按出来的 click 没有按下，detail 是 0
  send.click();
  expect(clicked).toHaveBeenCalledOnce();
});
