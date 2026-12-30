// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageMarkdown } from "./message-markdown";
import { MentionMembers } from "./message-mention";

afterEach(() => {
  cleanup();
});

describe("MessageMarkdown", () => {
  it("回执结果链接定位房间消息，不新开页面", async () => {
    const onLocateMessage = vi.fn();
    const messageId = "00000000-0000-4000-8000-000000000011";
    render(
      <MessageMarkdown
        content={`[结果见 #11](#message/${messageId}/11)`}
        onLocateMessage={onLocateMessage}
      />,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "结果见 #11" }));
    expect(onLocateMessage).toHaveBeenCalledWith({ messageId, messageSeq: 11 });
  });
  it("渲染 GFM Markdown：标题、列表、表格、删除线", () => {
    const { container } = render(
      <MessageMarkdown
        content={"## 标题\n\n- 一\n- 二\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n~~划掉~~"}
      />,
    );
    expect(container.querySelector("h2")?.textContent).toBe("标题");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector("table th")?.textContent).toBe("A");
    expect(container.querySelector("del")?.textContent).toBe("划掉");
  });

  it("代码块和行内代码原样保留，不渲染其中的 Markdown", () => {
    const { container } = render(
      <MessageMarkdown content={"```js\nconst a = **1**;\n```\n\n行内 `**code**`"} />,
    );
    expect(container.querySelector("pre code")?.textContent).toBe("const a = **1**;\n");
    expect(container.querySelector("p > code")?.textContent).toBe("**code**");
    expect(container.querySelector("strong")).toBeNull();
  });

  it("高亮 @提及，但不影响代码和链接内部", () => {
    const { container } = render(
      <MessageMarkdown content={"@Alice 看下 `@notme` 和 https://example.com/@path"} />,
    );
    const marks = [...container.querySelectorAll("mark")].map((mark) => mark.textContent);
    expect(marks).toEqual(["@Alice"]);
    expect(container.querySelector(".message-mention")).toBeNull();
  });

  it("正文只装饰原有提及，跳过代码、链接、邮箱、引号和引用，执行过程不装饰", () => {
    const content =
      "**@Alice** `@Alice` [@Alice](https://example.com) hi@Alice.com 「@Alice」\n\n> @Alice\n\n```\n@Alice\n```";
    const markdown = (inert: boolean) => (
      <MentionMembers.Provider value={new Map()}>
        <MessageMarkdown content={content} inert={inert} />
      </MentionMembers.Provider>
    );
    const { container, rerender } = render(markdown(false));
    expect(container.querySelectorAll(".message-mention")).toHaveLength(1);
    expect(container.querySelector("strong .message-mention")?.textContent).toBe("@Alice");
    rerender(markdown(true));
    expect(container.querySelector(".message-mention")).toBeNull();
  });

  it("成员加入或改名时，历史提及保持等宽，避免重新换行推走阅读位置", () => {
    const css = readFileSync(path.join(import.meta.dirname, "styles/messages.css"), "utf8");
    const member = {
      id: "echo",
      roomId: "general",
      type: "agent" as const,
      status: "online" as const,
      joinedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    };
    const history = (username?: string) => (
      <div className="message-body">
        <style>{css}</style>
        <MentionMembers.Provider
          value={new Map(username ? [[username.toLowerCase(), { ...member, username }]] : [])}
        >
          <MessageMarkdown content="@Echo 后续的记录麻烦再补发一份" />
        </MentionMembers.Provider>
      </div>
    );
    const { container, rerender } = render(history());
    // jsdom 不排版。文字不变、头像脱离文档流时，两侧内边距之和决定额外占宽。
    const padding = () => {
      const mark = container.querySelector(".message-mention")!;
      expect(mark.textContent).toBe("@Echo");
      const style = getComputedStyle(mark);
      return (
        parseFloat(style.paddingInlineStart || style.paddingLeft) +
        parseFloat(style.paddingInlineEnd || style.paddingRight)
      );
    };
    expect(container.querySelector(".mention-avatar")).toBeNull();
    const initial = padding();
    rerender(history("Echo"));
    expect(getComputedStyle(container.querySelector(".mention-avatar")!).position).toBe("absolute");
    expect(padding()).toBe(initial);
    rerender(history("Orion"));
    expect(container.querySelector(".mention-avatar")).toBeNull();
    expect(padding()).toBe(initial);
  });

  it("引号里举例的、引用块里转述的 @ 不高亮，和服务端是否唤醒一致", () => {
    const marks = (content: string) =>
      [...render(<MessageMarkdown content={content} />).container.querySelectorAll("mark")].map(
        (mark) => mark.textContent,
      );
    expect(marks("开头写「@rd-claude2 …」就行，@bob 帮我看看「这个」")).toEqual(["@bob"]);
    expect(marks("『@rd』“@codex”，中文后直接@小明")).toEqual(["@小明"]);
    expect(marks("「**@rd** 加粗」与「[@kimi](https://x.y) 链接」@carol")).toEqual(["@carol"]);
    expect(marks("原话「@rd 第一行\n第二行」@bob")).toEqual(["@bob"]);
    expect(marks("> #3 · bob\n> @rd 说的\n\n@codex 看下")).toEqual(["@codex"]);
    expect(marks("没闭合「@kimi 也算，it’s @rd’s")).toEqual(["@kimi", "@rd"]);
  });

  it("链接在新标签页打开并带安全属性，裸 URL 自动成链", () => {
    const { container } = render(<MessageMarkdown content={"看这里 https://example.com/a"} />);
    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.com/a");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toContain("noopener");
  });

  it("裸链接在第一个汉字或全角标点处结束，显式链接不受影响", () => {
    const { container } = render(
      <MessageMarkdown
        content={
          "在 zcode 中文页（https://zcode.z.ai/cn）页脚最下面一行\n\n见 www.example.com/a，或 https://b.com/x?q=1。\n\n[说明](https://c.com/文档)"
        }
      />,
    );
    const links = [...container.querySelectorAll("a")];
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["https://zcode.z.ai/cn", "https://zcode.z.ai/cn"],
      ["www.example.com/a", "http://www.example.com/a"],
      ["https://b.com/x?q=1", "https://b.com/x?q=1"],
      ["说明", "https://c.com/%E6%96%87%E6%A1%A3"],
    ]);
    expect(container.textContent).toContain("https://zcode.z.ai/cn）页脚最下面一行");
  });

  it("不渲染原始 HTML，防止注入", () => {
    const { container } = render(
      <MessageMarkdown content={"<img src=x onerror=alert(1)><script>alert(2)</script>"} />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
  });

  it("单个换行渲染为换行符", () => {
    const { container } = render(<MessageMarkdown content={"第一行\n第二行"} />);
    expect(container.querySelector("br")).not.toBeNull();
  });

  it("代码块带语法高亮、语言标签和复制按钮", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <MessageMarkdown content={'```js\nconst greeting = "hi";\n```'} />,
    );
    expect(container.querySelector("code.hljs")).not.toBeNull();
    expect(container.querySelector(".hljs-keyword")?.textContent).toBe("const");
    expect(container.querySelector(".code-block-language")?.textContent).toBe("js");

    await user.click(screen.getByRole("button", { name: "复制代码" }));
    expect(await navigator.clipboard.readText()).toBe('const greeting = "hi";');
    expect(screen.getByRole("button", { name: "复制代码" }).textContent).toContain("已复制");
  });
});
