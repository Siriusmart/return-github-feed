import { useRef, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { isDirectClick } from "../press-series";

type Press = { button: HTMLButtonElement; live: boolean; stamp: number };

/**
 * 按钮要松手才算点了，按着的这会儿情况可能已经变了：按下时「发送」还是灰的，松手时最后一句刚进草稿；
 * 按下时麦克风是要停，松手时它自己停了，再点就又录上。所以按下和松手对不上的都不算。
 *
 * stampOf 给出按钮这时的编号，按着的时候变了就是对不上；不归它管的按钮返回 undefined。
 * 鼠标手指和空格各记各的：按着空格又点了一下，松开空格时还认得原来那一下。
 * 回车、读屏直接触发的没有「按着」这一段，按当时的情况算。
 */
export function useSteadyPress(stampOf: (button: HTMLButtonElement) => number | undefined) {
  const pointer = useRef<Press>(undefined);
  const space = useRef<Press>(undefined);
  const buttonOf = (target: EventTarget) => (target as Element).closest("button");
  const look = (target: EventTarget): Press | undefined => {
    const button = buttonOf(target);
    const stamp = button ? stampOf(button) : undefined;
    return button && stamp !== undefined ? { button, live: !button.disabled, stamp } : undefined;
  };
  const steady = (press: Press | undefined, button: HTMLButtonElement) =>
    press?.button === button && press.live && press.stamp === stampOf(button);

  return {
    onPointerDown(event: PointerEvent) {
      pointer.current = look(event.target);
    },
    onKeyDown(event: KeyboardEvent) {
      if (event.key === " " && !event.repeat) space.current = look(event.target);
    },
    onKeyUp(event: KeyboardEvent) {
      if (event.key !== " ") return;
      const press = space.current;
      space.current = undefined;
      // Tab 换焦后，连发的空格会让浏览器在松手时点击新按钮。
      // 只认同一按钮上的首次按下；从别处按住再移进来也不算。
      const button = buttonOf(event.target);
      if (button && (press || stampOf(button) !== undefined) && !steady(press, button))
        event.preventDefault();
    },
    onClick(event: MouseEvent) {
      const button = buttonOf(event.target);
      if (isDirectClick(event.nativeEvent) || !button || stampOf(button) === undefined) return;
      const press = pointer.current;
      pointer.current = undefined;
      if (steady(press, button)) return;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
