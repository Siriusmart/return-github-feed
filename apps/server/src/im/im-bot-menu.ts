import { createHash } from "node:crypto";
import type { Participant } from "@superhive/protocol";
import { imText, type ImLocale, type ImTextKey } from "./im-texts.js";
import type { ImBotMenuItem } from "./types.js";

/** 飞书默认「可切换」样式每个入口能放的子按钮数。 */
export const FEISHU_MENU_CHILDREN = 5;

type MenuRoom = { id: string; name: string; ownerId: string };
type MenuChoice = { kind: "room"; roomId: string } | { kind: "target"; agent: string | undefined };

/** event_key 最多 20 字符。只接收这里生成的格式，不能把任意带参数的字符串当命令执行。 */
export function isBotMenuChoice(key: string): boolean {
  return /^sh1[ra][0-9a-f]{16}$/.test(key);
}

/** 菜单名称限 2～60 字符。单字、像勾选标记或菜单操作的名字补上 # 或 @。 */
function label(value: string, prefix: "#" | "@", checked: boolean): string {
  const name = value.replace(/\s+/g, " ").trim();
  const reserved: ImTextKey[] =
    prefix === "#" ? ["im.botMenu.allRooms"] : ["im.botMenu.noTarget", "im.botMenu.allAgents"];
  const mark =
    Array.from(name).length < 2 ||
    name.startsWith("✓") ||
    reserved.some((key) => name === imText("zh-CN", key) || name === imText("en", key));
  const text = `${checked ? "✓ " : ""}${mark ? prefix : ""}${name}`;
  return text.length > 60 ? `${text.slice(0, 59).replace(/[\ud800-\udbff]$/, "")}…` : text;
}

/**
 * 点击时按最新房间和成员重新生成映射。短标识绑定连接、房主在这个房间的身份和具体选项，
 * 不随排序改变。切换房间后，旧菜单里的同名 Agent 和「不指定对象」都不能作用到新房间。
 */
export function buildBotMenu(input: {
  connectionId: string;
  locale: ImLocale;
  roomId: string;
  rooms: MenuRoom[];
  recent: string[];
  /** 有子会话时留一个快捷入口，点当前房间也能打开选择卡。 */
  sessions?: boolean;
  agents: Pick<Participant, "id" | "username">[];
  target: string | undefined;
}): { items: ImBotMenuItem[]; choices: Map<string, MenuChoice> } {
  const { connectionId, locale, roomId, rooms, recent, agents, target } = input;
  const choices = new Map<string, MenuChoice>();
  const named = (key: ImTextKey, checked = false) => {
    const name = (lang: ImLocale) => `${checked ? "✓ " : ""}${imText(lang, key)}`;
    return { name: name(locale), i18nName: { zh_cn: name("zh-CN"), en_us: name("en") } };
  };
  const item = (command: string, key: ImTextKey): ImBotMenuItem => ({ ...named(key), command });
  const choice = (room: MenuRoom, value: MenuChoice, id?: string) => {
    const digest = createHash("sha256")
      .update(JSON.stringify([connectionId, room.id, room.ownerId, room.name, value, id]))
      .digest("hex");
    const key = `sh1${value.kind === "room" ? "r" : "a"}${digest.slice(0, 16)}`;
    choices.set(key, value);
    return key;
  };
  const button = (name: string, command: string): ImBotMenuItem => ({
    name,
    i18nName: { zh_cn: name, en_us: name },
    command,
  });

  const rank = (room: MenuRoom) => {
    if (room.id === roomId) return -1;
    const position = recent.indexOf(room.id);
    return position < 0 ? recent.length : position;
  };
  const roomSlots = FEISHU_MENU_CHILDREN - Number(Boolean(input.sessions));
  const moreRooms = rooms.length > roomSlots;
  const roomButtons = [...rooms]
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, roomSlots - Number(moreRooms))
    .map((room) => {
      const duplicate = rooms.some((other) => other.id !== room.id && other.name === room.name);
      const name = duplicate ? `#${room.id} · ${room.name}` : room.name;
      return button(
        label(name, "#", room.id === roomId),
        choice(room, { kind: "room", roomId: room.id }),
      );
    });
  if (moreRooms || !roomButtons.length) roomButtons.push(item("room", "im.botMenu.allRooms"));

  if (input.sessions) roomButtons.unshift(item("session", "im.session.list"));

  const current = rooms.find((room) => room.id === roomId);
  const agentButtons: ImBotMenuItem[] = [];
  if (current) {
    // 保留「不指定对象」，其余按当前对象、忙碌、在线、离线的顺序（渠道已按状态排好）。
    const moreAgents = agents.length + 1 > FEISHU_MENU_CHILDREN;
    const ordered = [...agents].sort(
      (a, b) => Number(b.username === target) - Number(a.username === target),
    );
    for (const agent of ordered.slice(0, FEISHU_MENU_CHILDREN - 1 - Number(moreAgents))) {
      agentButtons.push(
        button(
          label(agent.username, "@", agent.username === target),
          choice(current, { kind: "target", agent: agent.username }, agent.id),
        ),
      );
    }
    agentButtons.push({
      ...named("im.botMenu.noTarget", !target),
      command: choice(current, { kind: "target", agent: undefined }),
    });
    if (moreAgents) agentButtons.push(item("to", "im.botMenu.allAgents"));
  } else {
    // 默认房间已归档或房主不在里面，只能先换房间。
    agentButtons.push(item("room", "im.botMenu.allRooms"));
  }
  return {
    items: [
      {
        ...named(input.sessions ? "im.session.title" : "im.button.switchRoom"),
        children: roomButtons,
      },
      { ...named("im.button.pickAgent"), children: agentButtons },
      {
        ...named("im.botMenu.more"),
        children: [
          item("who", "im.button.who"),
          item("menu", "im.menu.title"),
          item("pending", "im.botMenu.pending"),
          item("web", "im.link.open"),
          item("help", "im.button.help"),
        ],
      },
    ],
    choices,
  };
}
