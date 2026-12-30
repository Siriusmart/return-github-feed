import type { Word } from "./tinyasr";

/** 中文标点自己就占一格，后面不再空 */
const WIDE_STOP = /[。，、！？；：）」』”]$/;

/** 识别出的词拼成一句：中文的字之间不空，英文词之间、中英文之间空一格（识别结果自己标了要不要连着） */
export function wordsText(words: readonly Word[]): string {
  let text = "";
  for (const word of words)
    text += (text && !word.join && !WIDE_STOP.test(text) ? " " : "") + word.text;
  return text;
}

/** 话没说完就停时，识别会在末尾补「...」：不是人说的，放进草稿前去掉 */
export function trimUnfinished(text: string): string {
  return text.replace(/\s*(\.{3}|…)$/, "");
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const LETTER = /[\p{L}\p{N}]/u;
/** 后面要空一格才接着写的英文标点 */
const ASCII_STOP = /[.,!?;:%)\]"'`]/;

function needsSpace(before: string, after: string): boolean {
  if (!before || !LETTER.test(after)) return false;
  if (CJK.test(before)) return !CJK.test(after);
  if (LETTER.test(before)) return true;
  return ASCII_STOP.test(before);
}

/** 光标前后各一个字符已经是什么，决定插进去的话两头要不要空格 */
export function padSpoken(text: string, before: string, after: string): string {
  if (!text) return "";
  const first = [...text][0]!;
  const last = [...text].at(-1)!;
  return `${needsSpace(before, first) ? " " : ""}${text}${needsSpace(last, after) ? " " : ""}`;
}

/** 把说的话放进纯文本草稿的光标处（选中了文字就换掉），返回新草稿和新光标 */
export function insertSpoken(
  draft: string,
  start: number,
  end: number,
  text: string,
): { value: string; cursor: number } {
  const head = draft.slice(0, start);
  const tail = draft.slice(end);
  const spoken = padSpoken(text, [...head].at(-1) ?? "", [...tail][0] ?? "");
  return { value: head + spoken + tail, cursor: head.length + spoken.length };
}
