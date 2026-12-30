// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { composerMaxHeight, resizeComposer } from "./composer-size";

it("纯文本草稿写完后，新增或归档会话无需再次输入即可按可用高度滚动", () => {
  const style = document.createElement("style");
  style.textContent = readFileSync(path.join(import.meta.dirname, "styles/composer.css"), "utf8");
  const composer = document.createElement("div");
  composer.className = "composer";
  const textarea = document.createElement("textarea");
  composer.append(textarea);
  document.body.append(style, composer);
  const content = composerMaxHeight(true) - 20;
  let available = content;
  Object.defineProperties(textarea, {
    scrollHeight: { value: content },
    clientHeight: { get: () => available },
  });

  try {
    resizeComposer(textarea, true);
    expect(textarea.style.height).toBe(`${content}px`);
    available -= 69;
    expect(textarea.scrollHeight - textarea.clientHeight).toBe(69);
    expect(getComputedStyle(textarea).overflowY).toBe("auto");
    available = content;
    expect(textarea.scrollHeight).toBe(textarea.clientHeight);
    expect(getComputedStyle(textarea).overflowY).toBe("auto");
  } finally {
    style.remove();
    composer.remove();
  }
});
