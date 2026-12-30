import { describe, expect, it } from "vitest";
import { insertSpoken, trimUnfinished, wordsText } from "./voice-text";

describe("识别结果拼成文字", () => {
  it("中文的字连着写，英文词之间、中英文之间空一格", () => {
    expect(
      wordsText([
        { text: "先" },
        { text: "跑", join: true },
        { text: "type" },
        { text: "check，" },
        { text: "然", join: true },
        { text: "后", join: true },
        { text: "push" },
      ]),
    ).toBe("先跑 type check，然后 push");
  });

  it("中文标点后面不空，英文标点后面空", () => {
    expect(wordsText([{ text: "好。" }, { text: "Typecheck" }])).toBe("好。Typecheck");
    expect(wordsText([{ text: "Done." }, { text: "Next" }])).toBe("Done. Next");
  });

  it("去掉没说完时补的省略号，人说的标点留着", () => {
    expect(trimUnfinished("然后我们...")).toBe("然后我们");
    expect(trimUnfinished("就这样。")).toBe("就这样。");
  });
});

describe("放进草稿的光标处", () => {
  const at = (draft: string, text: string) => {
    const start = draft.indexOf("|");
    const { value, cursor } = insertSpoken(draft.replace("|", ""), start, start, text);
    return `${value.slice(0, cursor)}|${value.slice(cursor)}`;
  };

  it.each([
    ["|", "你好。", "你好。|"],
    ["你好。|", "再见。", "你好。再见。|"],
    ["看一下|", "README", "看一下 README|"],
    ["Hello.|", "How are you?", "Hello. How are you?|"],
    ["@codex2 |", "看一下", "@codex2 看一下|"],
    ["@codex2|", "看一下", "@codex2 看一下|"],
    ["把|改掉", "这个", "把这个|改掉"],
    ["fix |now", "it", "fix it |now"],
    ["（|）", "可选", "（可选|）"],
    ["第一行\n|", "OK", "第一行\nOK|"],
  ])("%s ← %s", (draft, text, expected) => {
    expect(at(draft, text)).toBe(expected);
  });

  it("选中了文字就换掉；表情这类占两个字符的不会切坏", () => {
    expect(insertSpoken("改成旧的吧", 2, 4, "新的")).toEqual({ value: "改成新的吧", cursor: 4 });
    expect(insertSpoken("👍", 2, 2, "OK").value).toBe("👍OK");
  });
});
