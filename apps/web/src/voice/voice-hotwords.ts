/** 让 Agent 干活时常说的英文词：夹在中文里最容易听成别的 */
const COMMON =
  "PR merge main bug staging log typecheck push GitHub README API Claude React TypeScript commit revert deploy".split(
    " ",
  );
/** 识别最多用 32 个，超出的由它自己挑，可能挤掉更有用的 */
const LIMIT = 32;
const MAX_NAMES = 8;

/** 英文名字、代码里的词：至少三个字母，不收路径和文件名里的 */
const WORD = /(?<![\w/.@-])[A-Za-z][A-Za-z0-9-]{2,23}(?![\w/@-]|\.\w)/g;
const URL = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;

/**
 * 更可能说到的词：常用的开发词、房间里的成员名、最近消息里反复出现的英文词。
 * 只在这台设备上给识别用，不发到任何地方。
 */
export function voiceHotwords(names: readonly string[], messages: readonly string[]): string {
  const words = new Map(COMMON.map((word) => [word.toLowerCase(), word]));
  const add = (word: string) => {
    if (words.size < LIMIT && !words.has(word.toLowerCase())) words.set(word.toLowerCase(), word);
  };
  names
    .filter((name) => /^[A-Za-z][\w-]{2,}$/.test(name))
    .slice(0, MAX_NAMES)
    .forEach(add);
  const seen = new Map<string, { word: string; count: number }>();
  for (const message of messages)
    // 一条里说多少遍都算一次，免得贴一段日志就占满
    for (const word of new Set(message.replace(URL, " ").match(WORD) ?? [])) {
      const entry = seen.get(word.toLowerCase());
      if (entry) entry.count += 1;
      else seen.set(word.toLowerCase(), { word, count: 1 });
    }
  [...seen.values()]
    .filter((entry) => entry.count > 1)
    .sort((a, b) => b.count - a.count)
    .forEach((entry) => add(entry.word));
  // 中间隔一个逗号：不隔开的话识别会把挨着的两个词当成一个词组
  return [...words.values()].join(" , ");
}
