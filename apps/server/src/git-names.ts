/**
 * git 输出里的文件名按原始字节拿（latin1，每个字符一个字节）：按 UTF-8 解的话，解不出来的几种名字会变成同一个。
 * 这里还原成能显示、能打开的写法；不是 UTF-8 的没有可靠的写法，返回 undefined，由调用方当成核对不了
 */
export function readableName(raw: string): string | undefined {
  const bytes = Buffer.from(raw, "latin1");
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? text : undefined;
}

const ESCAPES: Record<string, string> = {
  a: "\x07",
  b: "\b",
  t: "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
};

/** 还原 git 加了引号的文件名（core.quotePath 默认的写法），得到原始字节 */
export function unquoteName(name: string): string {
  if (!name.startsWith('"')) return name;
  return name
    .slice(1, -1)
    .replace(/\\([0-7]{3}|.)/g, (_, code: string) =>
      code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : (ESCAPES[code] ?? code),
    );
}

/**
 * 名字归一到「在磁盘上可能是同一个文件」：macOS、Windows 上 Feat 和 feat 是同一个，组合字符的两种写法也是。
 * 只用来决定要不要多留一个，宁可多认
 */
export function foldName(name: string): string {
  return name.normalize("NFD").toUpperCase().toLowerCase().normalize("NFC");
}

/**
 * refs/heads/ 后面的分支名，不是分支时没有。macOS、Windows 上写成 refs/HEADS/x 也是分支 x：
 * git 照样认，worktree list 也原样列出来
 */
export function branchName(ref: string | undefined): string | undefined {
  const [refs, heads, ...name] = ref?.split("/") ?? [];
  return name.length && foldName(`${refs}/${heads}`) === "refs/heads" ? name.join("/") : undefined;
}
