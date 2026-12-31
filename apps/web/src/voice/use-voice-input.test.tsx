// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useVoiceInput } from "./use-voice-input";

it("换了草稿、藏到后面、页面关掉都停下；只是重画不停", () => {
  const options = {
    token: "t",
    place: "rd:build",
    active: true,
    hotwords: () => ({ names: [], messages: [] }),
    insert: () => true,
  };
  const { result, rerender, unmount } = renderHook((props) => useVoiceInput(props), {
    initialProps: options,
  });
  const cancel = vi.spyOn(result.current, "cancel");
  rerender({ ...options, insert: () => true });
  expect(cancel).not.toHaveBeenCalled();
  rerender({ ...options, place: "rd:other" });
  expect(cancel).toHaveBeenCalledTimes(1);
  rerender({ ...options, place: "rd:other", active: false });
  expect(cancel).toHaveBeenCalledTimes(2);
  unmount();
  expect(cancel).toHaveBeenCalledTimes(3);
});
