import { imText, type ImLocale } from "./im-texts.js";
import type { ImRich } from "./types.js";

export type SessionRef = { roomId: string; sessionId: string };
type Choice = { id: string; title: string };
const PAGE_SIZE = 30;

export function sessionTitle(item: Choice, duplicate: boolean): string {
  const prefix =
    item.id !== "main" && (item.title.length > 36 || /^[✓●]/.test(item.title) || duplicate)
      ? `[${item.id.slice(0, 6)}] `
      : "";
  return prefix + item.title;
}

/** 按钮和文字编号都绑定真实 ID。同名、同前缀和伪装成选中标记的标题要能区分。 */
export function sessionPage(
  sessions: Choice[],
  selected: string,
  requestedPage: number,
  locale: ImLocale,
  roomId: string,
  room: string,
) {
  const [main, ...children] = sessions;
  const current = children.find((item) => item.id === selected);
  const rest = children.filter((item) => item !== current);
  const last = Math.max(0, Math.ceil(rest.length / PAGE_SIZE) - 1);
  const page = Math.max(0, Math.min(last, Math.trunc(requestedPage) || 0));
  const items = [
    main!,
    ...(current ? [current] : []),
    ...rest.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE),
  ];
  const label = (item: Choice) => {
    const duplicate = sessions.some((other) => other.id !== item.id && other.title === item.title);
    return (item.id === selected ? "✓ " : "") + sessionTitle(item, duplicate);
  };
  const heading =
    current || selected === "main"
      ? imText(locale, "im.session.current", {
          room: `${room} › ${label(current ?? main!).replace(/^✓ /, "")}`,
        })
      : imText(locale, "im.session.missing");
  const action = (item: Choice) => ({
    label: label(item),
    style: item.id === selected ? ("primary" as const) : ("default" as const),
    value: { do: "session", room: roomId, session: item.id },
  });
  const turn = (next: number) => ({
    label: imText(locale, next > page ? "im.session.next" : "im.session.prev"),
    value: { do: "sessions", page: String(next), room: roomId },
  });
  const more = items.slice(6);
  const rich: ImRich = {
    title: imText(locale, "im.session.title"),
    subtitle: heading,
    tone: "reply",
    picker: true,
    ...(last ? { tag: `${page + 1}/${last + 1}` } : {}),
    actions: [
      ...items.slice(0, 6).map(action),
      ...(page > 0 ? [turn(page - 1)] : []),
      ...(page < last ? [turn(page + 1)] : []),
      { label: imText(locale, "im.button.switchRoom"), value: { do: "room" } },
    ],
    ...(more.length
      ? { more: { placeholder: imText(locale, "im.session.more"), actions: more.map(action) } }
      : {}),
    sessionForm: { roomId },
    note: imText(locale, "im.session.note"),
    summary: heading,
  };
  const text = [
    heading,
    ...items.map((item, index) => `${index + 1}. ${label(item)}`),
    ...(page > 0 ? [`${imText(locale, "im.session.prev")} /session page ${page}`] : []),
    ...(page < last ? [`${imText(locale, "im.session.next")} /session page ${page + 2}`] : []),
    imText(locale, "im.session.textHint"),
  ].join("\n");
  return { rich, text, ids: items.map((item) => item.id) };
}
