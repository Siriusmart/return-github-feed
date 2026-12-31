import { describe, expect, it } from "vitest";
import { buildBotMenu, isBotMenuChoice } from "./im-bot-menu.js";

const room = (id: string, name = id) => ({ id, name, ownerId: `owner-${id}` });
const agent = (username: string) => ({ id: `agent-${username}`, username });
const input = {
  connectionId: "connection",
  locale: "zh-CN" as const,
  roomId: "general",
  rooms: [room("general")],
  recent: [],
  agents: [agent("helper")],
  target: undefined,
};

describe("机器人菜单的选项", () => {
  it("刚好五项不用查看全部，房间和成员都优先显示当前项，单字、同名、超长和菜单同名项可分辨", () => {
    const { items, choices } = buildBotMenu({
      ...input,
      rooms: [
        room("one", "项目"),
        room("two", "项目"),
        room("z", "中"),
        room("long", "a".repeat(58) + "🐝超长"),
        room("general"),
      ],
      recent: ["gone", "z"],
      agents: [agent("a"), agent("不指定对象"), agent("✓ beta"), agent("helper")],
      target: "helper",
    });
    const rooms = items[0]!.children!;
    const agents = items[1]!.children!;
    expect(rooms.map((button) => button.name)).toEqual([
      "✓ general",
      "#中",
      "#one · 项目",
      "#two · 项目",
      "a".repeat(58) + "…",
    ]);
    expect(agents.map((button) => button.name)).toEqual([
      "✓ helper",
      "@a",
      "@不指定对象",
      "@✓ beta",
      "不指定对象",
    ]);
    expect(choices.size).toBe(10);
    for (const button of [...rooms, ...agents]) {
      expect(isBotMenuChoice(button.command!)).toBe(true);
      expect(choices.has(button.command!)).toBe(true);
      for (const name of [button.name, ...Object.values(button.i18nName)]) {
        expect([...name].length).toBeGreaterThanOrEqual(2);
        expect(name.length).toBeLessThanOrEqual(60);
      }
    }
  });

  it("标识不依赖语言和位置，换连接、同 ID 重建房间或换了同名成员时作废", () => {
    const { items } = buildBotMenu(input);
    const key = items[1]!.children![0]!.command!;
    const changed = buildBotMenu({
      ...input,
      locale: "en",
      agents: [agent("alpha"), agent("helper")],
    });
    expect(changed.items[1]!.children![1]!.command).toBe(key);
    expect(changed.choices.get(key)).toEqual({ kind: "target", agent: "helper" });
    for (const patch of [
      { connectionId: "another" },
      { rooms: [{ ...room("general"), ownerId: "new-owner" }] },
      { agents: [{ id: "different", username: "helper" }] },
    ])
      expect(buildBotMenu({ ...input, ...patch }).choices.has(key)).toBe(false);
  });

  it("有子会话时保留快捷切房和查看全部，首项进入本房间的会话", () => {
    const rooms = [room("general"), ...Array.from({ length: 5 }, (_, i) => room("r" + i))];
    for (const locale of ["en", "zh-CN"] as const) {
      const { items, choices } = buildBotMenu({ ...input, locale, rooms, sessions: true });
      expect(items[0]?.name).toBe(locale === "en" ? "Switch session" : "切换会话");
      const buttons = items[0]!.children!;
      expect(buttons).toHaveLength(5);
      expect(buttons[0]!.command).toBe("session");
      expect(buttons.at(-1)!.command).toBe("room");
      expect(choices.get(buttons[1]!.command!)).toEqual({ kind: "room", roomId: "general" });
    }
  });

  it("默认房间不再可用时，不展示该房间的成员或清空选择的按钮", () => {
    const { items, choices } = buildBotMenu({ ...input, rooms: [room("other")] });
    expect(items[1]!.children).toMatchObject([{ name: "查看全部房间", command: "room" }]);
    expect([...choices.values()]).toEqual([{ kind: "room", roomId: "other" }]);
  });
});
