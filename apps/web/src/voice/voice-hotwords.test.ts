import { describe, expect, it } from "vitest";
import { voiceHotwords } from "./voice-hotwords";

const words = (names: string[], messages: string[] = []) =>
  voiceHotwords(names, messages).split(" , ");

describe("语音热词", () => {
  it("常用开发词在前，加上英文的成员名；中文名、太短的不要", () => {
    const list = words(["codex2", "rd-claude", "小明", "rd"]);
    expect(list).toEqual(expect.arrayContaining(["README", "PR", "codex2", "rd-claude"]));
    expect(list).not.toContain("小明");
    expect(list).not.toContain("rd");
  });

  it("消息里反复出现的英文词才要；网址、路径、一条里刷屏的不算", () => {
    const list = words(
      [],
      [
        "看 Tiptap 的文档 https://example.com/secret-token",
        "Tiptap 升级了，改 apps/web/src/composer.tsx",
        "spam spam spam spam",
        "又是 https://example.com/secret-token 和 apps/web/src/composer.tsx",
      ],
    );
    expect(list).toContain("Tiptap");
    for (const word of ["spam", "secret-token", "example", "composer", "https"])
      expect(list).not.toContain(word);
  });

  it("最多 32 个，不重复", () => {
    const many = Array.from(
      { length: 60 },
      (_, i) => `Word${"abcdefghij"[i % 10]}${"klmnop"[i % 6]}`,
    );
    const list = words(["readme"], [many.join(" "), many.join(" ")]);
    expect(list).toHaveLength(32);
    expect(new Set(list.map((word) => word.toLowerCase())).size).toBe(32);
  });
});
