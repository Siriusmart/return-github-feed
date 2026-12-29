import type { BigIntStats, Dirent } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { WorktreeLeftovers } from "@superhive/protocol";
import { isSensitivePath } from "./workspace-files.js";
import { userFsPromises } from "./user-fs.js";

/** 清单和本地配置各最多列几条；其余只给数量 */
const LIST_LIMIT = 50;
/** 打包产物里一个目录就可能有几万个文件。再多就不逐个核对，也不让一键删 */
const SCAN_LIMIT = 200_000;
/** 同时读几个文件的信息：不占满线程池，别的请求照常能读盘 */
const STAT_CONCURRENCY = 16;
/** 依赖和构建产物里最多看多少个条目（十几万个大约半秒）；再多就当成挡住清理，让房主看过再删 */
const GENERATED_SCAN_LIMIT = 500_000;
/** 比对依赖自带的文件时最多读多大 */
const SAME_FILE_LIMIT = 1024 * 1024;

/**
 * 能重新生成、清理时不用保护的忽略文件：任意层级的依赖目录（真实目录或软链，pnpm workspace
 * 各包下的也算）和构建产物。.env、本地配置等其余被忽略的文件照旧挡住清理。
 */
const DISPOSABLE_DIRECTORIES = new Set(["node_modules", "dist", "coverage", ".astro"]);

function disposableIgnored(entry: string): boolean {
  const parts = entry.replace(/\/$/, "").split("/");
  return parts.some((part) => DISPOSABLE_DIRECTORIES.has(part)) || entry.endsWith(".tsbuildinfo");
}

const inDependencies = (relative: string) => relative.split("/").includes("node_modules");

/**
 * 截图目录：仓库根下的 `output/`（`pnpm screenshot` 的默认输出位置）。里面全是图片、录屏时，
 * 交付时已经作为附件上传到 Hive，合入后能随任务目录一起删；混进了报告、日志、脚本等别的文件，
 * 就把那些文件逐个列出来挡住清理。软链、读不了的条目和太多的文件一律算挡住，宁可不删。
 */
export const SCREENSHOT_DIRECTORY = "output/";
const SCREENSHOT_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".webm"]);
/** Finder 自己生成的元数据文件，不算有用的东西 */
const SCREENSHOT_NOISE = new Set([".DS_Store"]);
const SCREENSHOT_SCAN_LIMIT = 5000;

export function screenshotArtifact(name: string): boolean {
  return SCREENSHOT_NOISE.has(name) || SCREENSHOT_EXTENSIONS.has(path.extname(name).toLowerCase());
}

/**
 * Git 返回的忽略路径里挡住清理的那些。只装着忽略文件的未跟踪目录会
 * 连同里面的条目一起列出（`apps/`、`apps/a/node_modules/`），这种外层目录只是容器，不单独算。
 */
export function blockingIgnored(entries: string[]): string[] {
  return entries.filter(
    (entry) =>
      !disposableIgnored(entry) &&
      !(entry.endsWith("/") && entries.some((other) => other !== entry && other.startsWith(entry))),
  );
}

/** 密钥之外，删了同样找不回来的：各种 .local 配置、环境变量文件和本地数据库 */
const LOCAL_ONLY = [
  /\.local(\.[^.]+)?$/i,
  /^local\.(properties|settings\.json|ya?ml|toml)$/i,
  /^\.(envrc|dev\.vars)(\..+)?$/i,
  /\.(db|sqlite3?)$/i,
];

export function isLocalOnly(relative: string): boolean {
  const name = path.posix.basename(relative);
  return isSensitivePath(relative) || LOCAL_ONLY.some((pattern) => pattern.test(name));
}

/** 源码里的 secrets.ts 编译出来就叫 secrets.js，不是密钥。.env.js、config.local.js 这类照样算本地配置 */
const COMPILED_SECRETS = /^secrets?\.(d\.)?[cm]?[jt]sx?(\.map)?$/i;

const REPOSITORY_NAMES = new Set([".git", ".hg", ".jj", ".svn"]);

/** 这个目录是另一个仓库：有自己的 .git，或者本身就是裸仓库 */
function isRepository(names: string[]): boolean {
  return (
    names.some((name) => REPOSITORY_NAMES.has(name)) ||
    ["HEAD", "objects", "refs"].every((name) => names.includes(name))
  );
}

/** 一个文件现在的样子。换成同名、同大小、同修改时间的另一个文件，inode 或 ctime 也会不一样 */
function stampOf(info: BigIntStats): string {
  return [info.mode, info.size, info.mtimeNs, info.ctimeNs, info.dev, info.ino].join("/");
}

const gone = (error: NodeJS.ErrnoException) => error.code === "ENOENT";

/** 主工作区在哪。很少用得上，用到才去问 git */
export type Main = () => Promise<string>;

/** 主工作区同一个位置有一模一样的一份：依赖包自带的文件，删了也还有 */
async function sameInMain(checkout: string, main: Main, relative: string): Promise<boolean> {
  try {
    const files = [path.join(checkout, relative), path.join(await main(), relative)];
    const [own, other] = await Promise.all(files.map((file) => userFsPromises.lstat(file)));
    if (!own!.isFile() || !other!.isFile() || own!.size !== other!.size) return false;
    if (own!.size > SAME_FILE_LIMIT) return false;
    const [left, right] = await Promise.all(files.map((file) => userFsPromises.readFile(file)));
    return left!.equals(right!);
  } catch {
    return false;
  }
}

/** 依赖和构建产物里，删了找不回来的文件 */
async function precious(checkout: string, relative: string, main: Main): Promise<boolean> {
  if (!isLocalOnly(relative) || COMPILED_SECRETS.test(path.posix.basename(relative))) return false;
  return !(inDependencies(relative) && (await sameInMain(checkout, main, relative)));
}

/**
 * 依赖和构建产物能重新生成，清理时不挡、也不列出来。但里面可能混着删了找不回来的：本地配置、密钥、数据库、
 * 别的 Git 仓库，藏在哪一层都要找出来。entries 是 git 给的忽略路径，返回其中要让房主看到的；不跟随软链。
 */
async function preciousInside(checkout: string, entries: string[], main: Main) {
  const found: string[] = [];
  for (const entry of entries) {
    const top = entry.replace(/\/$/, "");
    if (!entry.endsWith("/")) {
      if (await precious(checkout, top, main)) found.push(entry);
      continue;
    }
    const inside: string[] = [];
    const pending = [top];
    let scanned = 0;
    while (pending.length && scanned <= GENERATED_SCAN_LIMIT) {
      const listed = await Promise.all(
        pending.splice(-STAT_CONCURRENCY).map(async (relative) => ({
          relative,
          children: await userFsPromises
            .readdir(path.join(checkout, relative), { withFileTypes: true })
            // 正在装依赖、打包时目录会来来去去。没了就没什么可丢的，真删的时候还会再认一遍
            .catch((error: NodeJS.ErrnoException) => {
              if (!gone(error)) throw error;
              return [];
            }),
        })),
      );
      for (const { relative, children } of listed) {
        scanned += children.length;
        if (isRepository(children.map((child) => child.name))) {
          inside.push(`${relative}/`);
          continue;
        }
        for (const child of children) {
          const name = `${relative}/${child.name}`;
          if (child.isDirectory()) pending.push(name);
          else if (await precious(checkout, name, main)) inside.push(name);
        }
      }
    }
    found.push(...(pending.length ? [entry] : inside));
  }
  return found;
}

/** 依赖目录里要让房主看到的。文件多，只在真要删或已经合入时才看 */
export function preciousDependencies(
  checkout: string,
  ignored: string[],
  main: Main,
): Promise<string[]> {
  return preciousInside(
    checkout,
    ignored.filter((entry) => disposableIgnored(entry) && inDependencies(entry)),
    main,
  );
}

/**
 * 截图目录里挡住清理的条目（相对仓库根，目录带 `/`）；空数组表示整个目录都能删。
 * 只在 git 已经判定 `output/` 整个被忽略时调用，所以里面不会有被跟踪的文件。
 */
async function screenshotBlockers(checkout: string): Promise<string[]> {
  const blockers: string[] = [];
  let scanned = 0;
  const walk = async (relative: string): Promise<boolean> => {
    const directory = path.join(checkout, relative);
    for (const entry of await userFsPromises.readdir(directory, { withFileTypes: true })) {
      if (++scanned > SCREENSHOT_SCAN_LIMIT) return false;
      const child = `${relative}${entry.name}`;
      if (entry.isDirectory()) {
        if (!(await walk(`${child}/`))) return false;
      } else if (!entry.isFile() || !screenshotArtifact(entry.name)) blockers.push(child);
    }
    return true;
  };
  try {
    const info = await userFsPromises.lstat(path.join(checkout, SCREENSHOT_DIRECTORY));
    if (!info.isDirectory() || !(await walk(SCREENSHOT_DIRECTORY))) return [SCREENSHOT_DIRECTORY];
  } catch {
    return [SCREENSHOT_DIRECTORY];
  }
  return blockers;
}

/** git 给的忽略路径里，除依赖目录外挡住清理的：构建产物、截图目录里混着的单独列出来 */
export async function ignoredBlockers(
  checkout: string,
  ignored: string[],
  main: Main,
): Promise<string[]> {
  const blocking = blockingIgnored(ignored);
  return [
    ...blocking.filter((entry) => entry !== SCREENSHOT_DIRECTORY),
    // 根目录的截图目录单独看里面是什么：全是图片就不挡，混了别的文件就只列那些文件
    ...(blocking.includes(SCREENSHOT_DIRECTORY) ? await screenshotBlockers(checkout) : []),
    ...(await preciousInside(
      checkout,
      ignored.filter((entry) => disposableIgnored(entry) && !inDependencies(entry)),
      main,
    )),
  ];
}

/** 房主看过的文件：相对路径 → 当时的样子 */
export type ReviewedFiles = ReadonlyMap<string, string>;

export type LeftoverScan =
  | { ok: true; leftovers: WorktreeLeftovers; reviewed: ReviewedFiles }
  /** repository：里面还有别的 Git 仓库，可能有没推送的提交；tooMany：文件太多，没法逐个核对 */
  | { ok: false; reason: "repository" | "tooMany"; path: string };

/**
 * 逐个走一遍会随任务目录删掉的忽略文件（entries 是 git 给的相对路径，目录带 `/`），不跟随软链。
 * 凭据绑定每个文件的路径和样子：房主看完清单后又冒出来、改过或换过的文件，不会被当成确认过的删掉。
 */
export async function scanLeftovers(checkout: string, entries: string[]): Promise<LeftoverScan> {
  // 截图目录里挡住清理的是逐个文件列的，仓库要从它们的上级目录认
  const outside = new Set<string>();
  for (const entry of entries)
    for (let up = path.posix.dirname(entry.replace(/\/$/, "")); up !== ".";) {
      outside.add(up);
      up = path.posix.dirname(up);
    }
  for (const relative of outside)
    if (isRepository(await userFsPromises.readdir(path.join(checkout, relative))))
      return { ok: false, reason: "repository", path: relative };
  const items: WorktreeLeftovers["items"] = [];
  const sensitive: string[] = [];
  const directories: string[] = [];
  const reviewed = new Map<string, string>();
  let scanned = 0;
  let files = 0;
  let bytes = 0;
  for (const entry of [...new Set(entries)].sort()) {
    const item = { path: entry, files: 0, bytes: 0 };
    const pending = [entry.replace(/\/$/, "")];
    while (pending.length) {
      const batch = pending.splice(-STAT_CONCURRENCY);
      scanned += batch.length;
      if (scanned > SCAN_LIMIT) return { ok: false, reason: "tooMany", path: entry };
      const found = await Promise.all(
        batch.map(async (relative) => {
          const absolute = path.join(checkout, relative);
          const info = await userFsPromises.lstat(absolute, { bigint: true });
          const children = info.isDirectory() ? await userFsPromises.readdir(absolute) : undefined;
          return { relative, info, children };
        }),
      );
      for (const { relative, info, children } of found) {
        if (REPOSITORY_NAMES.has(path.posix.basename(relative)))
          return { ok: false, reason: "repository", path: path.posix.dirname(relative) };
        if (children) {
          if (isRepository(children)) return { ok: false, reason: "repository", path: relative };
          directories.push(`${relative}/`);
          for (const name of children) pending.push(`${relative}/${name}`);
          continue;
        }
        reviewed.set(relative, stampOf(info));
        item.files++;
        item.bytes += Number(info.size);
        if (isLocalOnly(relative)) sensitive.push(relative);
      }
    }
    files += item.files;
    bytes += item.bytes;
    items.push(item);
  }
  sensitive.sort();
  return {
    ok: true,
    leftovers: {
      items: items.slice(0, LIST_LIMIT),
      omitted: Math.max(0, items.length - LIST_LIMIT),
      files,
      bytes,
      sensitive: sensitive.slice(0, LIST_LIMIT),
      sensitiveOmitted: Math.max(0, sensitive.length - LIST_LIMIT),
      confirmation: createHash("sha256")
        .update(JSON.stringify([directories.sort(), [...reviewed].sort()]))
        .digest("hex"),
    },
    reviewed,
  };
}

/** 删到一个不认识的：核对之后才冒出来、改过，或者变成了别的仓库 */
export class UnexpectedFile extends Error {
  constructor(readonly path: string) {
    super(path);
  }
}

/** 目录删空的时候又冒出能重新生成的文件（还在打包），再删几遍 */
const EMPTY_ATTEMPTS = 3;

/** 最多同时跑几个，出过错以后就不再开始新的 */
function limited(limit: number) {
  const waiting: Array<() => void> = [];
  let running = 0;
  let failure: unknown;
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
    try {
      if (failure) throw failure;
      return await work();
    } catch (error) {
      failure ??= error;
      throw error;
    } finally {
      running--;
      waiting.shift()?.();
    }
  };
}

/** 等全部停下来再报错：不能外面以为已经停了，里面还在删 */
async function settle(work: Array<Promise<void>>): Promise<void> {
  const failed = (await Promise.allSettled(work)).find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

/**
 * 逐个删掉忽略文件（ignored 是 git 给的路径）。git 不拦忽略文件，整个交给 `git worktree remove`，
 * 核对之后才冒出来的 .env 会被一起带走。所以自己删，删每一个之前当场再认一次：
 * 依赖、构建产物和截图按名字认；其余只删房主看过、样子没变的。遇到不认识的就停下，抛 UnexpectedFile。
 * 目录只在空了以后删（rmdir），列完目录才冒出来的会让它删不掉，再列一遍就看得到。不跟随软链。
 */
export async function removeIgnored(
  checkout: string,
  ignored: string[],
  reviewed: ReviewedFiles,
  main: Main,
): Promise<void> {
  const io = limited(STAT_CONCURRENCY);
  type Rule = "generated" | "screenshots" | "reviewed";
  const expected = async (relative: string, rule: Rule, isFile: boolean) => {
    if (rule === "generated" && !(await precious(checkout, relative, main))) return true;
    const name = path.posix.basename(relative);
    if (rule === "screenshots" ? isFile && screenshotArtifact(name) : SCREENSHOT_NOISE.has(name))
      return true;
    const info = await userFsPromises.lstat(path.join(checkout, relative), { bigint: true });
    return reviewed.get(relative) === stampOf(info);
  };
  const removeFile = async (relative: string, rule: Rule, isFile: boolean) => {
    const absolute = path.join(checkout, relative);
    try {
      if (!(await expected(relative, rule, isFile))) throw new UnexpectedFile(relative);
      await userFsPromises.unlink(absolute);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ENOENT") return;
      // Windows 删不掉只读文件，目录联接（pnpm 用它代替软链）要用 rmdir，只删联接本身
      if (process.platform !== "win32" || code !== "EPERM") throw error;
      if ((await userFsPromises.lstat(absolute)).isSymbolicLink())
        return userFsPromises.rmdir(absolute);
      await userFsPromises.chmod(absolute, 0o666);
      await userFsPromises.unlink(absolute);
    }
  };
  const list = async (relative: string): Promise<Dirent[] | undefined> => {
    const absolute = path.join(checkout, relative);
    try {
      // 换成了软链的话，里面就是别处的东西
      if (!(await userFsPromises.lstat(absolute)).isDirectory()) throw new UnexpectedFile(relative);
      return await userFsPromises.readdir(absolute, { withFileTypes: true });
    } catch (error) {
      if (gone(error as NodeJS.ErrnoException)) return undefined;
      throw error;
    }
  };
  const removeDirectory = async (relative: string, rule: Rule): Promise<void> => {
    for (let attempt = 0; attempt < EMPTY_ATTEMPTS; attempt++) {
      const children = await io(() => list(relative));
      if (!children) return;
      if (isRepository(children.map((child) => child.name)))
        await io(() => Promise.reject(new UnexpectedFile(`${relative}/`)));
      await settle(
        children.map((child) => {
          const name = `${relative}/${child.name}`;
          return child.isDirectory()
            ? removeDirectory(name, rule)
            : io(() => removeFile(name, rule, child.isFile()));
        }),
      );
      const empty = await io(() =>
        userFsPromises.rmdir(path.join(checkout, relative)).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOTEMPTY" || error.code === "EEXIST") return false;
            if (gone(error)) return true;
            throw error;
          },
        ),
      );
      if (empty) return;
    }
    throw new UnexpectedFile(`${relative}/`);
  };
  // 里层的先删：外层目录可能只是个容器，除了里面那些忽略文件不该再有别的
  for (const entry of [...ignored].sort((left, right) => right.length - left.length)) {
    const rule = disposableIgnored(entry)
      ? "generated"
      : entry === SCREENSHOT_DIRECTORY
        ? "screenshots"
        : "reviewed";
    const relative = entry.replace(/\/$/, "");
    if (entry.endsWith("/")) await removeDirectory(relative, rule);
    else await io(() => removeFile(relative, rule, true));
  }
}
