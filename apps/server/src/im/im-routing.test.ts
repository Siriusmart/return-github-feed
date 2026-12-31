import { describe, expect, it } from "vitest";
import { applyChoice, commonPrefix, resolveAliases } from "./im-routing.js";

const agents = ["rd-claude", "rd-claude2", "rd-claude3", "rd-codex", "rd-omp"];

describe("Agent 简写", () => {
  it("公共前缀到分隔符为止", () => {
    expect(commonPrefix(agents)).toBe("rd-");
    expect(commonPrefix(["alpha", "beta"])).toBe("");
  });

  it("唯一匹配补全成全名：带 @ 或消息开头的英文词", () => {
    expect(resolveAliases("@codex 看下测试", agents)).toEqual({
      kind: "resolved",
      content: "@rd-codex 看下测试",
    });
    expect(resolveAliases("codex 看下测试", agents)).toEqual({
      kind: "resolved",
      content: "@rd-codex 看下测试",
    });
    expect(resolveAliases("claude2，你看看", agents)).toEqual({
      kind: "resolved",
      content: "@rd-claude2，你看看",
    });
    // 去掉前缀后完全相同优先：claude 就是 rd-claude
    expect(resolveAliases("@claude 帮忙", agents)).toMatchObject({ content: "@rd-claude 帮忙" });
    // 全名照旧
    expect(resolveAliases("@rd-omp 你好", agents)).toEqual({ kind: "none" });
  });

  it("多个匹配交给人选，没匹配到按普通文字处理", () => {
    expect(resolveAliases("@cl 看下", agents)).toEqual({
      kind: "ambiguous",
      token: "cl",
      candidates: ["rd-claude", "rd-claude2", "rd-claude3"],
    });
    expect(resolveAliases("test 一下这个", agents)).toEqual({ kind: "none" });
    expect(resolveAliases("今天天气不错", agents)).toEqual({ kind: "none" });
    expect(resolveAliases("hello world", agents)).toEqual({ kind: "none" });
    // 不带 @ 的开头英文词只认完整名字：普通词不能因为是名字的开头就被派给 Agent
    const more = [...agents, "rd-opencode"];
    expect(resolveAliases("code review 一下这个 PR", more)).toEqual({ kind: "none" });
    expect(resolveAliases("open 一下日志", more)).toEqual({ kind: "none" });
    expect(resolveAliases("cl 看下", more)).toEqual({ kind: "none" });
    // 带 @ 时仍可用开头简写
    expect(resolveAliases("@open 看下", more)).toMatchObject({ content: "@rd-opencode 看下" });
  });

  it("飞书私聊只替换实际点名的简写，保留前面的邮箱和示例", () => {
    const examples = "user@cl 「@cl」 `@cl`";
    expect(resolveAliases(examples, agents, true)).toEqual({ kind: "none" });
    expect(resolveAliases(`${examples} 请@cl`, agents, true).kind).toBe("ambiguous");
    expect(applyChoice(`${examples} 请@cl`, "cl", "rd-claude", true)).toBe(
      `${examples} 请@rd-claude`,
    );
    expect(resolveAliases("rd-codex 看 user@cl", agents, true)).toMatchObject({
      content: "@rd-codex 看 user@cl",
    });
  });

  it("选好之后替换原来的简写", () => {
    expect(applyChoice("@cl 看下", "cl", "rd-claude3")).toBe("@rd-claude3 看下");
    expect(applyChoice("cl 看下", "cl", "rd-claude3")).toBe("@rd-claude3 看下");
    expect(applyChoice("@rd-cl 看下", "rd-cl", "rd-claude")).toBe("@rd-claude 看下");
  });
});

describe("引号里的 @简写", () => {
  it("引号、代码、引用行里举例的不补全，也不弹卡片问是谁", () => {
    expect(resolveAliases("他说「@claude 看下」", agents)).toEqual({ kind: "none" });
    expect(resolveAliases("> @claude 原话\n\n`@codex` 是例子", agents)).toEqual({ kind: "none" });
    expect(resolveAliases("@codex 看下「@claude」", agents)).toEqual({
      kind: "resolved",
      content: "@rd-codex 看下「@claude」",
    });
  });

  it("只有引号里写了 @ 时，开头的完整名字照常认", () => {
    expect(resolveAliases("rd-codex 看下「@x」", agents)).toEqual({
      kind: "resolved",
      content: "@rd-codex 看下「@x」",
    });
  });
});
