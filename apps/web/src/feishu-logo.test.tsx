// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FeishuLogo, RoomFeishuTag } from "./feishu-logo";
import { hoverTooltip } from "./test-hover";

afterEach(cleanup);

describe("飞书标识", () => {
  it("用官方三色，不跟随主题，也不再是单色 currentColor", () => {
    const { container } = render(<FeishuLogo />);
    const fills = [...container.querySelectorAll("path")].map((path) => path.getAttribute("fill"));
    expect(fills).toEqual(["#00D6B9", "#3370FF", "#133C9A"]);
    expect(container.innerHTML).not.toContain("currentColor");
    expect(container.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("侧栏标签：一个群只写「飞书」，多个群带数量；悬停提示写群数", async () => {
    render(
      <>
        <RoomFeishuTag count={1} />
        <RoomFeishuTag count={2} />
      </>,
    );
    const one = screen.getByRole("img", { name: "绑定了 1 个飞书群" });
    expect(one.textContent).toBe("飞书");
    expect(await hoverTooltip(one)).toBe("绑定了 1 个飞书群");
    const two = screen.getByRole("img", { name: "绑定了 2 个飞书群" });
    expect(two.textContent).toBe("飞书 2");
    expect(two.querySelector(".feishu-logo")).toBeTruthy();
  });

  it("房间名太长时先省略名字，窄侧栏再收缩飞书标签且不溢出盖住状态标", () => {
    const css = readFileSync(path.resolve(import.meta.dirname, "styles/shell.css"), "utf8");
    const rule = (selector: string) =>
      css.match(new RegExp(`\\n${selector.replaceAll(".", "\\.")} \\{([^}]*)\\}`))?.[1] ?? "";
    expect(rule(".room-item-label")).toMatch(/overflow: hidden/);
    expect(rule(".room-item-label")).toMatch(/container-type: inline-size/);
    expect(rule(".room-item-label")).toMatch(/container-name: room-label/);
    expect(rule(".room-item-feishu")).toMatch(/flex: 0 0 auto/);
    // 不强制给普通房名设 5em 最小宽度，避免 220px 窄侧栏悬停时撞上右侧运行转圈
    expect(rule(".room-item-title > .room-item-name")).not.toMatch(/min-width: 5em/);
    // 窄侧栏先收起飞书文字、保留图标，极窄时再让位给房名
    expect(css).toMatch(
      /@container room-label \(max-width: 124px\) \{[\s\S]*?\.room-item-feishu > span \{\s*display: none;/,
    );
    expect(css).toMatch(
      /@container room-label \(max-width: 56px\) \{\s*\.room-item-feishu \{\s*display: none;/,
    );
    // 别人的房间名右边只有 ↗ 图标：不收缩，图标紧跟在名字后面
    expect(rule(".room-item-remote")).toMatch(/flex: 0 0 auto/);
    // 撞名时图标后写的服务器名：先缩它（留下图标和几个字），省略号截断
    expect(rule(".room-item-remote.named")).toMatch(/flex: 0 1000 auto/);
    expect(rule(".room-item-remote.named")).toMatch(/min-width: 3\.5em/);
    expect(rule(".room-item-remote-name")).toMatch(/text-overflow: ellipsis/);
    expect(rule(".room-item-name")).toMatch(/min-width: 0/);
    expect(rule(".room-item-name")).toMatch(/text-overflow: ellipsis/);
  });
});
