import type { BigIntStats, Stats } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { WorktreeLeftovers } from "@superhive/protocol";
import { foldName } from "./git-names.js";
import { isSensitivePath } from "./workspace-files.js";
import { userFs, userFsPromises } from "./user-fs.js";

/** 清单和本地配置各最多列几条；其余只给数量 */
const LIST_LIMIT = 50;
/** 打包产物里一个目录就可能有几万个文件。再多就不逐个核对，也不让一键删 */
const SCAN_LIMIT = 200_000;
/** 同时读几个文件的信息：不占满线程池，别的请求照常能读盘 */
const STAT_CONCURRENCY = 16;
/** 依赖和构建产物里最多看多少个条目（十几万个大约半秒）；再多就当成挡住清理，让房主看过再删 */
const GENERATED_SCAN_LIMIT = 500_000;
/** 看文件、删文件是同步的，一口气最多做这么久就让一让，别的请求要等它 */
const SLICE_MS = 8;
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

/** 按名字就看得出是数据库的 */
const DATABASE_NAMES = [
  /\.(db3?|s3db|sqlite[23]?|duckdb)(\.wal)?$/i,
  // 数据库刚写进去的内容先放在旁边这几个文件里，数据库自己叫什么、变没变都看不出来
  /-(wal|shm|journal)$/i,
];

/** 密钥之外，删了同样找不回来的：各种 .local 配置、环境变量文件和本地数据库 */
const LOCAL_ONLY = [
  /\.local(\.[^.]+)?$/i,
  /^local\.(properties|settings\.json|ya?ml|toml)$/i,
  /^\.(envrc|dev\.vars)(\..+)?$/i,
  ...DATABASE_NAMES,
];

export function isLocalOnly(relative: string): boolean {
  const name = path.posix.basename(relative);
  return isSensitivePath(relative) || LOCAL_ONLY.some((pattern) => pattern.test(name));
}

const COMPILED_SECRETS = /^secrets?\.(d\.)?[cm]?[jt]sx?(\.map)?$/i;

/**
 * 依赖和构建产物里，按名字看能重新生成的。源码里的 secrets.ts 编译出来就叫 secrets.js，不是密钥；
 * .env.js、config.local.js 这类，还有放在 .ssh 这种目录里的，照样算本地配置
 */
function regenerable(relative: string): boolean {
  const { dir, base } = path.posix.parse(relative);
  return (
    !isLocalOnly(relative) || (COMPILED_SECRETS.test(base) && !isSensitivePath(`${dir}/index.js`))
  );
}

/** 截图目录里可以随目录一起删的：图片、录屏，但名字或所在目录像密钥、本地配置的不算 */
const disposableScreenshot = (relative: string) =>
  screenshotArtifact(path.posix.basename(relative)) && !isLocalOnly(relative);

const REPOSITORY_NAMES = new Set([".git", ".hg", ".jj", ".svn"]);
/** 裸仓库没有 .git，自己就是这几样 */
const BARE_REPOSITORY = ["HEAD", "objects", "refs"];
/** macOS、Windows 上 .Git 和 .git 是同一个文件，Git 照样认 */
const isRepositoryName = (name: string) => REPOSITORY_NAMES.has(foldName(name));

/** 这个目录是另一个仓库：有自己的 .git，或者本身就是裸仓库 */
function isRepository(names: string[]): boolean {
  if (names.some(isRepositoryName)) return true;
  const folded = new Set(names.map(foldName));
  return BARE_REPOSITORY.every((name) => folded.has(foldName(name)));
}

/** SQLite、DuckDB 放在数据库旁边的几个文件 */
const DATABASE_COMPANIONS = ["-wal", "-shm", "-journal", ".wal"];

/** 去掉一层后缀：它要是数据库旁边的文件，数据库就叫这个名字 */
function companionOf(name: string): string | undefined {
  const suffix = DATABASE_COMPANIONS.find((item) => name.endsWith(item));
  const base = suffix && name.slice(0, -suffix.length);
  return base && !base.endsWith("/") ? base : undefined;
}

/**
 * 这个文件可能属于哪个数据库；不是旁边那几个文件时就是它自己。数据库自己也可以叫 Cache.wal，旁边就有 Cache.wal-wal，
 * 光看名字分不出谁是谁的，所以后缀一层层都去掉，归到一起
 */
function databaseName(name: string): string {
  let base = name;
  for (let next = companionOf(base); next !== undefined; next = companionOf(base)) base = next;
  return base;
}

/** 名字是 base 的数据库，它的几个文件，不管现在有没有 */
const databaseFiles = (base: string) => [
  base,
  ...DATABASE_COMPANIONS.map((suffix) => base + suffix),
];

/** 和这个文件可能是同一个数据库的，不管现在有没有 */
function relatedFiles(name: string): Set<string> {
  const related = new Set(databaseFiles(name));
  for (let base = companionOf(name); base !== undefined; base = companionOf(base))
    for (const file of databaseFiles(base)) related.add(file);
  return related;
}

/** 数据库和它旁边的文件算一份，只留下其中一个等于毁了它。旁边有这些文件的，不管叫什么都当成数据库 */
function byDatabase(names: Iterable<string>): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const name of names) {
    const base = databaseName(name);
    const group = groups.get(base);
    if (group) group.push(name);
    else groups.set(base, [name]);
  }
  return groups;
}

const gone = (error: NodeJS.ErrnoException) => error.code === "ENOENT";

/** 不跟随软链；没有这个文件时返回 undefined */
const lstatSync = (file: string) => userFs.lstatSync(file, { bigint: true, throwIfNoEntry: false });

/** 数据库文件开头的记号，和它从第几个字节开始 */
const DATABASE_MARKS = [
  ["SQLite format 3\0", 0],
  ["DUCK", 8],
] as const;
/** 数据库按页存，一页最少这么大。比这还小的放不下内容；末尾多出几个字节的照样能用，所以不看是不是整数倍 */
const DATABASE_PAGE = 512;
/** 认记号要读开头这么多字节 */
const HEAD_BYTES = 16;

const pageSized = (info: Stats | BigIntStats) => info.isFile() && info.size >= DATABASE_PAGE;
const isDatabaseHead = (head: Buffer) =>
  DATABASE_MARKS.some(([mark, at]) => head.indexOf(mark, 0, "latin1") === at);

/**
 * 按内容认 SQLite、DuckDB：可以叫任何名字，扩展名是 .js、.json 的也有，正常关掉以后旁边也没有别的文件了。
 * 说不清的也算：读不了的，还有打开的不是 info 说的那一个：所在的文件夹可能刚被挪走，过一会儿又挪回来
 */
function isDatabase(file: string, info: BigIntStats): boolean {
  if (!pageSized(info)) return false;
  let opened: number | undefined;
  try {
    opened = userFs.openSync(file, "r");
    if (!isSame(stampOf(info), userFs.fstatSync(opened, { bigint: true }))) return true;
    const head = Buffer.alloc(HEAD_BYTES);
    return userFs.readSync(opened, head, 0, HEAD_BYTES, 0) < HEAD_BYTES || isDatabaseHead(head);
  } catch {
    return true;
  } finally {
    if (opened !== undefined) userFs.closeSync(opened);
  }
}

/** ctime 过了这么久没动，才拿它当「后来没变过」的依据：有的磁盘时间只记到秒 */
const SETTLED_NS = 3_000_000_000n;
const settled = (ctime: bigint) => BigInt(Date.now()) * 1_000_000n - ctime > SETTLED_NS;

/** 哪个文件的哪一版。换成同名、同大小、同修改时间的另一个文件，inode 或 ctime 也会不一样 */
const versionOf = (info: BigIntStats) =>
  ["", info.size, info.mtimeNs, info.ctimeNs, info.ino].join("/");
/** 一个文件现在的样子 */
const stampOf = (info: BigIntStats) => `${info.mode}/${info.dev}${versionOf(info)}`;
/** 打开的就是当时看到的那一个。不比 mode 和 dev：Windows 上按路径看和打开以后看，给的不一定一样 */
const isSame = (stamp: string, opened: BigIntStats) => stamp.endsWith(versionOf(opened));

/** 加到后面。一个目录里可能有十几万个文件，写成 push(...more) 会把调用栈撑爆 */
export function append<T>(list: T[], more: Iterable<T>): void {
  for (const item of more) list.push(item);
}

/** 几个一起看。用回调，比 promises 的快一倍：文件多的时候差得出来 */
async function together<T>(items: readonly T[], visit: (item: T, done: () => void) => void) {
  let next = 0;
  const work = async () => {
    while (next < items.length) await new Promise<void>((done) => visit(items[next++]!, done));
  };
  await Promise.all(Array.from({ length: STAT_CONCURRENCY }, work));
}

/** 相对路径 → 打开看过、不是数据库时的样子 */
export type PlainFiles = Map<string, string>;

/**
 * 每个文件都打开看过、一个数据库都没有的目录：里面有哪些文件、各是什么样，合成一个指纹。依赖里动辄十几万个文件，
 * 挨个打开要好几秒，所以没动过的目录下次不用再打开。内容改过的话 ctime 一定会变，但有的磁盘时间记得粗，刚改过的
 * 文件再改一次可能还是同一个时间，所以要过一会儿才记（见 SETTLED_NS）
 */
const withoutDatabases = new Set<string>();
const REMEMBERED_DIRECTORIES = 200_000;

/**
 * names（相对路径）里哪些是数据库。看不了的说不清，也算。plain 里记下看过不是的。
 *
 * 先看每个文件的样子，再打开看内容，这中间文件夹可能被挪走、换成别的，过后又挪回来。所以打开以后再认一遍是不是同一个，
 * 不是就不能算看过，下次重新看，这次也当成数据库。
 *
 * reviewed 是给房主看的清单里每个文件的样子：看的得正是那一个，不是的、已经不在的记到 unsure 里
 */
async function databasesAmong(
  checkout: string,
  names: readonly string[],
  {
    plain,
    reviewed,
    unsure,
  }: { plain?: PlainFiles | undefined; reviewed?: ReviewedFiles; unsure?: string[] } = {},
): Promise<Set<string>> {
  type Seen = { relative: string; stamp: string; plain: boolean };
  const found = new Set<string>();
  const folders = new Map<string, Seen[]>();
  const fresh = new Set<Seen>();
  await together(names, (relative, done) =>
    userFs.lstat(path.join(checkout, relative), { bigint: true }, (error, info) => {
      if (error) {
        if (gone(error)) unsure?.push(relative);
        else found.add(relative);
      } else if (reviewed && reviewed.get(relative) !== stampOf(info)) unsure?.push(relative);
      else if (pageSized(info)) {
        const folder = path.posix.dirname(relative);
        const files = folders.get(folder) ?? [];
        const file = { relative, stamp: stampOf(info), plain: false };
        files.push(file);
        folders.set(folder, files);
        if (!settled(info.ctimeNs)) fresh.add(file);
      }
      done();
    }),
  );
  const unread: Seen[] = [];
  const digests = new Map<string, string>();
  for (const [folder, files] of folders) {
    const list = files.map(({ relative, stamp }) => `${relative}\0${stamp}`).sort();
    const digest = createHash("sha256")
      .update(JSON.stringify([checkout, list]))
      .digest("base64url");
    // 挪到最后面：装不下时先忘掉最久没用的
    if (withoutDatabases.delete(digest)) {
      withoutDatabases.add(digest);
      for (const file of files) file.plain = true;
    } else {
      digests.set(folder, digest);
      append(unread, files);
    }
  }
  await together(unread, (file, done) => {
    const { relative, stamp } = file;
    userFs.open(path.join(checkout, relative), "r", (error, opened) => {
      if (error) {
        if (gone(error)) unsure?.push(relative);
        else found.add(relative);
        return done();
      }
      const finish = () => userFs.close(opened, () => done());
      userFs.fstat(opened, { bigint: true }, (unknown, info) => {
        const head = Buffer.alloc(HEAD_BYTES);
        userFs.read(opened, head, 0, HEAD_BYTES, 0, (failed, size) => {
          const same = !unknown && isSame(stamp, info);
          if (!unknown && !same) unsure?.push(relative);
          if (!same || failed || size < HEAD_BYTES || isDatabaseHead(head)) found.add(relative);
          else file.plain = !fresh.has(file);
          finish();
        });
      });
    });
  });
  for (const [folder, digest] of digests) {
    if (!folders.get(folder)!.every((file) => file.plain)) continue;
    if (withoutDatabases.size >= REMEMBERED_DIRECTORIES)
      withoutDatabases.delete(withoutDatabases.keys().next().value!);
    withoutDatabases.add(digest);
  }
  if (plain)
    for (const files of folders.values())
      for (const { relative, stamp, plain: seen } of files) if (seen) plain.set(relative, stamp);
  return found;
}

/** 主工作区在哪。很少用得上，用到才去问 git */
export type Main = () => Promise<string>;

/** 打开 file 读出来。读的不是 info 说的那一个就返回 undefined：所在的文件夹可能刚被换掉，过一会儿又换回来 */
async function readExactly(file: string, info: BigIntStats): Promise<Buffer | undefined> {
  const opened = await userFsPromises.open(file, "r");
  try {
    if (!isSame(stampOf(info), await opened.stat({ bigint: true }))) return undefined;
    return await opened.readFile();
  } finally {
    await opened.close();
  }
}

/**
 * 依赖包自带的本地配置，主工作区同一个位置有一模一样的一份，删了也还有。那一份得实实在在放在主工作区里：
 * 中间隔着软链的，可能指回来就是要删的这一份。比的时候哪一层文件夹被换掉过也不算，哪怕已经换了回来：
 * 挪走再挪回来，它或者上一层的 ctime 一定会变。seen 是要删的这一份当时的样子。
 *
 * 数据库从来不算：内容可能还在日志里，日志可能跟着另一个名字走，也可能下一刻才写，主文件一样不等于里面的数据一样
 */
async function keptInMain(
  checkout: string,
  main: Main,
  relative: string,
  seen?: string,
): Promise<boolean> {
  if (!inDependencies(relative) || DATABASE_NAMES.some((pattern) => pattern.test(relative)))
    return false;
  try {
    const [removed, root] = await Promise.all([
      userFsPromises.realpath(checkout),
      userFsPromises.realpath(await main()),
    ]);
    const files = [path.join(removed, relative), path.join(root, relative)];
    if ((files[1]! + path.sep).startsWith(removed + path.sep)) return false;
    // 两边从各自的根目录起，一层层往里的文件夹
    const folders = [removed, root];
    const parts = path.posix.dirname(relative).split("/");
    parts.forEach((_, at) => {
      const inner = parts.slice(0, at + 1).join("/");
      folders.push(path.join(removed, inner), path.join(root, inner));
    });
    const look = async () => {
      const real = await Promise.all(files.map((file) => userFsPromises.realpath(file)));
      if (real.some((file, at) => file !== files[at])) return undefined;
      return Promise.all(
        [...files, ...folders].map((file) => userFsPromises.lstat(file, { bigint: true })),
      );
    };
    const before = await look();
    if (!before) return false;
    const [own, other] = before as [BigIntStats, BigIntStats];
    if (seen !== undefined && stampOf(own) !== seen) return false;
    if (!own.isFile() || !other.isFile() || own.size !== other.size) return false;
    if (own.size > SAME_FILE_LIMIT) return false;
    const [left, right] = await Promise.all([
      readExactly(files[0]!, own),
      readExactly(files[1]!, other),
    ]);
    if (!left || !right?.equals(left) || isDatabaseHead(left)) return false;
    // 旁边有日志的是数据库，不管叫什么。比完内容再看：比的时候可能正好有人打开了它
    const beside = files.flatMap((file) => [...relatedFiles(file)].filter((it) => it !== file));
    const found = await Promise.all(
      beside.map((file) =>
        userFsPromises.lstat(file).then(
          () => true,
          (error: NodeJS.ErrnoException) => !gone(error),
        ),
      ),
    );
    if (found.includes(true)) return false;
    const now = await look();
    return now !== undefined && now.every((info, at) => stampOf(info) === stampOf(before[at]!));
  } catch {
    return false;
  }
}

/** 依赖和构建产物里，删了找不回来的文件。同一个数据库的几个文件一起算；旁边有这几个文件的，不管叫什么都是数据库 */
async function precious(
  checkout: string,
  names: string[],
  main: Main,
  plain?: PlainFiles,
): Promise<string[]> {
  const found: string[] = [];
  const databases = await databasesAmong(checkout, names, { plain });
  let until = performance.now() + SLICE_MS;
  for (const group of byDatabase(names).values()) {
    if (performance.now() > until) {
      await setImmediate(undefined);
      until = performance.now() + SLICE_MS;
    }
    const file = group[0]!;
    if (
      group.length > 1 ||
      databases.has(file) ||
      !(regenerable(file) || (await keptInMain(checkout, main, file)))
    )
      append(found, group);
  }
  return found;
}

/**
 * 依赖和构建产物能重新生成，清理时不挡、也不列出来。但里面可能混着删了找不回来的：本地配置、密钥、数据库、
 * 别的 Git 仓库，藏在哪一层都要找出来。entries 是 git 给的忽略路径，返回其中要让房主看到的；不跟随软链。
 */
async function preciousInside(checkout: string, entries: string[], main: Main, plain?: PlainFiles) {
  const isDirectory = (entry: string) => entry.endsWith("/");
  const single = entries.filter((entry) => !isDirectory(entry));
  const found = await precious(checkout, single, main, plain);
  for (const entry of entries.filter(isDirectory)) {
    const top = entry.replace(/\/$/, "");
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
      const files: string[] = [];
      for (const { relative, children } of listed) {
        scanned += children.length;
        if (isRepository(children.map((child) => child.name))) {
          inside.push(`${relative}/`);
          continue;
        }
        for (const child of children)
          (child.isDirectory() ? pending : files).push(`${relative}/${child.name}`);
      }
      append(inside, await precious(checkout, files, main, plain));
    }
    append(found, pending.length ? [entry] : inside);
  }
  return found;
}

/** 依赖目录里要让房主看到的。文件多，只在真要删或已经合入时才看。plain 见 databasesAmong */
export function preciousDependencies(
  checkout: string,
  ignored: string[],
  main: Main,
  plain?: PlainFiles,
): Promise<string[]> {
  return preciousInside(
    checkout,
    ignored.filter((entry) => disposableIgnored(entry) && inDependencies(entry)),
    main,
    plain,
  );
}

/** `.git` 是文件时，它指着的真正的仓库在哪 */
async function linkedGitDir(directory: string): Promise<string | undefined> {
  try {
    const link = await userFsPromises.readFile(path.join(directory, ".git"), "utf8");
    if (!link.startsWith("gitdir: ")) return undefined;
    return await userFsPromises.realpath(path.resolve(directory, link.slice(8).trim()));
  } catch {
    return undefined;
  }
}

/**
 * 目录里别的 Git 仓库，路径带 `/`。外层跟踪着里面的文件时，git 只逐个列出其余的忽略文件；内外都干净时什么都不列。
 * 两种都看不出那是另一个仓库，里面的提交会跟着目录一起没了，所以自己走一遍。不跟随软链；
 * ignored 里整个被忽略的目录另外有地方看，不重复走。登记过的子模块不算，git 自己就不让删，另有说明。
 */
export async function nestedRepositories(checkout: string, ignored: string[]): Promise<string[]> {
  const bare = (entry: string) => entry.replace(/\/$/, "");
  const skipped = new Set(ignored.filter((entry) => entry.endsWith("/")).map(bare));
  const listed = new Set(ignored.map((entry) => path.posix.dirname(bare(entry))));
  const found: string[] = [];
  const pending = [""];
  while (pending.length) {
    const batch = await Promise.all(
      pending.splice(-STAT_CONCURRENCY).map(async (relative) => ({
        relative,
        children: await userFsPromises
          .readdir(path.join(checkout, relative), { withFileTypes: true })
          .catch((error: NodeJS.ErrnoException) => {
            if (!gone(error)) throw error;
            return [];
          }),
      })),
    );
    for (const { relative, children } of batch) {
      const names = children.map((child) => child.name);
      // 根目录的 .git 是任务目录自己的。整个提交在外层里的裸仓库（测试用的样例）丢不了，有忽略文件的才算
      if (
        relative &&
        (names.some(isRepositoryName) || (listed.has(relative) && isRepository(names)))
      ) {
        const own = await linkedGitDir(path.join(checkout, relative));
        const modules = own && (await linkedGitDir(checkout));
        if (!modules || !own.startsWith(path.join(modules, "modules") + path.sep))
          found.push(`${relative}/`);
        continue;
      }
      for (const child of children) {
        const name = relative ? `${relative}/${child.name}` : child.name;
        if (child.isDirectory() && !skipped.has(name) && (relative || child.name !== ".git"))
          pending.push(name);
      }
    }
  }
  return found;
}

/**
 * 截图目录里挡住清理的条目（相对仓库根，目录带 `/`）；空数组表示整个目录都能删。
 * 只在 git 已经判定 `output/` 整个被忽略时调用，所以里面不会有被跟踪的文件。
 */
async function screenshotBlockers(checkout: string, plain?: PlainFiles): Promise<string[]> {
  const blockers: string[] = [];
  const pictures: string[] = [];
  let scanned = 0;
  const walk = async (relative: string): Promise<boolean> => {
    const directory = path.join(checkout, relative);
    for (const entry of await userFsPromises.readdir(directory, { withFileTypes: true })) {
      if (++scanned > SCREENSHOT_SCAN_LIMIT) return false;
      const child = `${relative}${entry.name}`;
      if (entry.isDirectory()) {
        if (!(await walk(`${child}/`))) return false;
        continue;
      }
      (entry.isFile() && disposableScreenshot(child) ? pictures : blockers).push(child);
    }
    return true;
  };
  try {
    const info = await userFsPromises.lstat(path.join(checkout, SCREENSHOT_DIRECTORY));
    if (!info.isDirectory() || !(await walk(SCREENSHOT_DIRECTORY))) return [SCREENSHOT_DIRECTORY];
    append(blockers, await databasesAmong(checkout, pictures, { plain }));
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
  plain?: PlainFiles,
): Promise<string[]> {
  const blocking = blockingIgnored(ignored);
  return [
    ...blocking.filter((entry) => entry !== SCREENSHOT_DIRECTORY),
    // 根目录的截图目录单独看里面是什么：全是图片就不挡，混了别的文件就只列那些文件
    ...(blocking.includes(SCREENSHOT_DIRECTORY) ? await screenshotBlockers(checkout, plain) : []),
    ...(await preciousInside(
      checkout,
      ignored.filter((entry) => disposableIgnored(entry) && !inDependencies(entry)),
      main,
      plain,
    )),
  ];
}

/** 房主看过的文件：相对路径 → 当时的样子 */
export type ReviewedFiles = ReadonlyMap<string, string>;

export type LeftoverScan =
  | { ok: true; leftovers: WorktreeLeftovers; reviewed: ReviewedFiles }
  /**
   * repository：里面还有别的 Git 仓库，可能有没推送的提交；tooMany：文件太多，没法逐个核对；
   * changing：核对的时候文件被改过、换过或者挪走了，说不清里面是什么
   */
  | { ok: false; reason: "repository" | "tooMany" | "changing"; path: string };

/**
 * 逐个走一遍会随任务目录删掉的忽略文件（entries 是 git 给的相对路径，目录带 `/`），不跟随软链。
 * 凭据绑定每个文件的路径和样子，还有哪些要单独确认：房主看完清单后又冒出来、改过或换过的文件，不会被当成确认过的删掉。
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
  const local = new Set<string>();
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
        if (isRepositoryName(path.posix.basename(relative)))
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
        if (isLocalOnly(relative)) local.add(relative);
      }
    }
    files += item.files;
    bytes += item.bytes;
    items.push(item);
  }
  // 数据库多半不叫 .db：只看名字的话，房主不会知道里面有一份
  const unsure: string[] = [];
  const databases = await databasesAmong(checkout, [...reviewed.keys()], { reviewed, unsure });
  // 清单上少写一个数据库，房主就不知道自己同意删什么。看不准的时候不给清单，免得凭它就能删
  if (unsure.length) return { ok: false, reason: "changing", path: unsure.sort()[0]! };
  for (const file of databases) local.add(file);
  // 数据库和它旁边的文件是一份，有一个要确认就都列出来
  for (const group of byDatabase(reviewed.keys()).values())
    if (group.some((file) => local.has(file))) for (const file of group) local.add(file);
  const sensitive = [...local].sort();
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
        .update(JSON.stringify([directories.sort(), [...reviewed].sort(), sensitive]))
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

/**
 * 任务目录里的一个目录，和看到它时的身份。real 是软链都解开以后的位置；
 * at 是动它里面的文件时用的路径，能认准目录本身的话就不认名字（见 pinned）
 */
type Place = {
  relative: string;
  real: string;
  dev: bigint;
  ino: bigint;
  at: string;
  parent?: Place;
  /** 看过它不是别的仓库时的 ctime。里面多出、少掉东西，ctime 一定会变 */
  settled?: bigint;
};
/** 任务目录自己。link 是它的 .git 文件当时的样子：原地换成一个独立的仓库，目录还是同一个 */
export type Checkout = Place & { link: string | undefined; above: readonly string[] };
/** 核对里面的内容之前，每个目录是哪一个 */
export type Directories = ReadonlyMap<string, string>;
/** 依赖、构建产物和截图按名字认；其余只删房主看过、样子没变的 */
type Rule = "generated" | "screenshots" | "reviewed";
/** 中间可以停下来让一让的一段活；要等的（读主工作区那一份）交出去等 */
type Work<T = void> = Generator<Promise<boolean> | undefined, T, boolean | undefined>;
type Found = { name: string; relative: string; info: BigIntStats };

const confirmedKey = (relative: string) => databaseName(foldName(relative));
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;
const identityOf = ({ dev, ino }: { dev: bigint; ino: bigint }) => `${dev}/${ino}`;
/** macOS 上组合字符的两种写法是同一个目录：git 给的是一种，列目录看到的可能是另一种 */
const directoryKey = (relative: string) =>
  process.platform === "darwin" ? relative.normalize("NFC") : relative;
const join = (parent: Place, name: string) =>
  parent.relative ? `${parent.relative}/${name}` : name;

/**
 * macOS 能按设备号和 inode 打开目录：核对完到动手之间，它被改名、原处换成了别的，动的都还是它。
 * 别的系统和不支持的磁盘没有这种写法，用完整路径
 */
function pinned(dev: bigint, ino: bigint): string | undefined {
  if (process.platform !== "darwin") return undefined;
  const at = `/.vol/${dev}/${ino}`;
  try {
    const info = userFs.statSync(at, { bigint: true });
    return info.dev === dev && info.ino === ino ? at : undefined;
  } catch {
    return undefined;
  }
}

/** 只问在不在。每删一个文件要问十几次，路径直接拼、不取大整数，省一半时间 */
const has = (at: string, name: string) =>
  userFs.lstatSync(`${at}/${name}`, { throwIfNoEntry: false }) !== undefined;

function linkOf(at: string): string | undefined {
  const info = lstatSync(`${at}/.git`);
  return info && stampOf(info);
}

/** 记下任务目录现在是哪一个。要在做任何核对之前记：核对完它可能整个被换成别的 */
export function identify(checkout: string): Checkout {
  const real = userFs.realpathSync.native(checkout);
  const { dev, ino } = userFs.statSync(real, { bigint: true });
  const at = pinned(dev, ino) ?? real;
  const above: string[] = [];
  for (let up = path.dirname(real); !above.includes(up); up = path.dirname(up)) above.push(up);
  return { relative: "", real, dev, ino, at, link: linkOf(at), above };
}

/**
 * 记下 ignored（git 给的忽略路径）里外每个目录现在是哪一个。要在看里面有什么之前记：
 * 删的时候只进这些目录，看过以后才换上来的一律不碰
 */
export async function surveyDirectories(checkout: string, ignored: string[]): Promise<Directories> {
  const found = new Map<string, string>();
  const outside = new Set<string>();
  const inside = new Set<string>();
  for (const entry of ignored) {
    const top = entry.replace(/\/$/, "");
    if (entry.endsWith("/")) inside.add(top);
    for (let up = path.posix.dirname(top); up !== "."; up = path.posix.dirname(up)) outside.add(up);
  }
  /** 记下这一个，返回里面的目录 */
  const record = async (relative: string, deeper: boolean): Promise<string[]> => {
    const directory = path.join(checkout, relative);
    try {
      const info = await userFsPromises.lstat(directory, { bigint: true });
      if (!info.isDirectory()) return [];
      found.set(directoryKey(relative), identityOf(info));
      if (!deeper) return [];
      const children = await userFsPromises.readdir(directory, { withFileTypes: true });
      return children.flatMap((child) => (child.isDirectory() ? `${relative}/${child.name}` : []));
    } catch (error) {
      // 正在打包时目录会来来去去。没记下的，删的时候碰到就停
      if (!["ENOENT", "ENOTDIR"].includes(codeOf(error) ?? "")) throw error;
      return [];
    }
  };
  for (const [directories, deeper] of [
    [outside, false],
    [inside, true],
  ] as const) {
    const pending = [...directories];
    while (pending.length) {
      const batch = pending.splice(-STAT_CONCURRENCY);
      const children = await Promise.all(batch.map((relative) => record(relative, deeper)));
      // 外层和里层的可能都列了出来，不重复走
      for (const child of children.flat()) if (!inside.has(child)) pending.push(child);
    }
  }
  return found;
}

/**
 * 原来的位置上还是当初看到的那个目录时返回它现在的信息。已经没了返回 undefined，换成了别的目录，或者被挪到外面、
 * 再用软链指回来的（那是有人要留着它），抛 UnexpectedFile
 */
function current(place: Place): BigIntStats | undefined {
  let info: BigIntStats | undefined;
  try {
    info = lstatSync(place.real);
  } catch (error) {
    throw codeOf(error) === "ENOTDIR" ? new UnexpectedFile(place.relative) : error;
  }
  if (info && (info.dev !== place.dev || info.ino !== place.ino))
    throw new UnexpectedFile(place.relative);
  return info;
}

/** 同上，还要求整条路径上都没有软链。进目录的时候看；动每个文件之前是一层一层认的（见 assertOrdinary） */
function present(place: Place): boolean {
  if (!current(place)) return false;
  try {
    if (userFs.realpathSync.native(place.real) === place.real) return true;
  } catch (error) {
    if (codeOf(error) === "ENOENT") return false;
    if (codeOf(error) !== "ENOTDIR") throw error;
  }
  throw new UnexpectedFile(place.relative);
}

/**
 * 任务目录还是核对过的那一个，.git 也没换过，不是就抛 UnexpectedFile。装着它的文件夹也可能被挪走、再用软链指回来，
 * 所以上面每一层都得还是真的文件夹。删每个文件之前都要看，这样比 realpath 省
 */
export function assertInPlace(root: Checkout): void {
  for (const up of root.above)
    if (!userFs.lstatSync(up, { throwIfNoEntry: false })?.isDirectory())
      throw new UnexpectedFile("");
  if (!current(root) || linkOf(root.at) !== root.link) throw new UnexpectedFile("");
}

/**
 * 在任务目录里删东西。路径中间哪一层随时可能被换成软链或者别的目录（打包时常把 dist 整个换掉），也可能刚刚
 * 成了一个仓库，删掉的就是别人的文件。所以只进核对之前记下的那些目录，动每一个文件之前再认一遍它所在的目录和
 * 每一层上级，认完立刻同步动手。不切换进程的工作目录：那是整个 Server 共用的。
 *
 * 删了找不回来的（房主看过的）先放在一边，等能重新生成的都删完、确认它们一个都没变，再一起删。
 */
class Remover {
  /** 放在一边的：数据库的几个文件算一份 */
  private readonly aside = new Map<string, { parent: Place; base: string }>();
  /** 房主看过的文件属于哪些数据库（普通文件就是它自己），不分大小写 */
  private readonly confirmed: ReadonlySet<string>;
  /** 房主看过的每一份有哪几个文件，见 byDatabase */
  private readonly together: ReadonlyMap<string, readonly string[]>;

  constructor(
    private readonly checkout: string,
    private readonly root: Checkout,
    private readonly directories: Directories,
    private readonly reviewed: ReviewedFiles,
    private readonly plain: PlainFiles,
    private readonly main: Main,
  ) {
    this.confirmed = new Set(Array.from(reviewed.keys(), confirmedKey));
    this.together = byDatabase(reviewed.keys());
  }

  get waiting(): boolean {
    return this.aside.size > 0;
  }

  async run(work: Work<unknown>): Promise<void> {
    let answer: boolean | undefined;
    for (;;) {
      const until = performance.now() + SLICE_MS;
      let step: IteratorResult<Promise<boolean> | undefined, unknown>;
      do {
        step = work.next(answer);
        answer = undefined;
      } while (!step.done && !step.value && performance.now() < until);
      if (step.done) return;
      answer = await (step.value ?? setImmediate(undefined));
    }
  }

  *remove(entry: string, rule: Rule): Work {
    let parent: Place = this.root;
    const parts = entry.replace(/\/$/, "").split("/");
    const name = parts.pop()!;
    for (const part of parts) {
      const next = this.directory(parent, part);
      if (!next) return;
      parent = next;
    }
    if (entry.endsWith("/")) yield* this.removeDirectory(parent, name, rule);
    else yield* this.removeFile(parent, name, rule);
  }

  /** 放在一边的那些：先全部认一遍，有一个变了、少了就一个都不删；数据库正在写的话，几个文件都还在 */
  *removeAside(): Work {
    const groups = [...this.aside.values()];
    const unchanged = ({ parent, base }: { parent: Place; base: string }) => {
      const files = this.group(parent, base);
      const strange = files.find((file) => !this.wasReviewed(file));
      if (strange) throw new UnexpectedFile(strange.relative);
      const left = new Set(files.map((file) => file.relative));
      const lost = this.together.get(join(parent, base))?.find((file) => !left.has(file));
      if (left.size && lost) throw new UnexpectedFile(lost);
      return files;
    };
    for (const group of groups) {
      yield;
      unchanged(group);
    }
    for (const group of groups) {
      yield;
      for (const file of unchanged(group))
        if (!this.unlink(group.parent, file)) throw new UnexpectedFile(file.relative);
    }
    this.aside.clear();
  }

  /** 删不删得空：里面还有放在一边的，就先留着这个目录 */
  private *removeDirectory(parent: Place, name: string, rule: Rule): Work<boolean> {
    for (let attempt = 0; attempt < EMPTY_ATTEMPTS; attempt++) {
      const directory = this.directory(parent, name);
      if (!directory) return true;
      if (!(yield* this.empty(directory, rule))) return false;
      if (!present(parent)) return true;
      this.assertOrdinary(parent);
      try {
        // 只删得掉空目录：列完以后又冒出来的会留在里面，再来一遍就看得到
        userFs.rmdirSync(path.join(parent.at, name));
        return true;
      } catch (error) {
        const code = codeOf(error);
        if (code === "ENOENT") return true;
        if (code === "ENOTDIR") throw new UnexpectedFile(directory.relative);
        if (code !== "ENOTEMPTY" && code !== "EEXIST") throw this.readable(error, parent);
      }
    }
    throw new UnexpectedFile(`${join(parent, name)}/`);
  }

  private *empty(directory: Place, rule: Rule): Work<boolean> {
    if (!present(directory)) return true;
    const children = this.attempt(directory, () =>
      userFs.readdirSync(directory.at, { withFileTypes: true }),
    );
    if (isRepository(children.map((child) => child.name)))
      throw new UnexpectedFile(`${directory.relative}/`);
    let emptied = true;
    for (const child of children) {
      yield;
      const removed = child.isDirectory()
        ? yield* this.removeDirectory(directory, child.name, rule)
        : yield* this.removeFile(directory, child.name, rule);
      emptied &&= removed;
    }
    return emptied;
  }

  private *removeFile(parent: Place, name: string, rule: Rule): Work<boolean> {
    for (let attempt = 0; attempt < EMPTY_ATTEMPTS; attempt++) {
      const removed = yield* this.tryRemoveFile(parent, name, rule);
      if (removed !== undefined) return removed;
    }
    throw new UnexpectedFile(join(parent, name));
  }

  /** 删掉没有；留着没删是 false。刚认完就被换掉了（还在打包）是 undefined，得重新认 */
  private *tryRemoveFile(parent: Place, name: string, rule: Rule): Work<boolean | undefined> {
    const file = this.look(parent, name);
    if (!file) return true;
    if (file.info.isDirectory()) throw new UnexpectedFile(file.relative);
    const base = databaseName(name);
    // 能重新生成的按名字删，数据库不行。旁边还有同一个数据库的别的文件时也算：可能刚刚才打开，所以现看，不用列目录
    // 时的。内容打开看过以后没动过的，不用再打开
    const alone = () =>
      [...relatedFiles(name)].every((other) => other === name || !has(parent.at, other)) &&
      (this.plain.get(file.relative) === stampOf(file.info) ||
        !isDatabase(path.join(parent.at, name), file.info));
    // Finder 随时会重写它自己的那个，变过也照删
    const disposable =
      SCREENSHOT_NOISE.has(name) ||
      (((rule === "generated" && regenerable(file.relative)) ||
        (rule === "screenshots" && file.info.isFile() && disposableScreenshot(file.relative))) &&
        // 给房主看过的不行：它可能是个认不出内容的数据库，正常关掉以后旁边那几个文件会消失
        !this.confirmed.has(confirmedKey(file.relative)));
    if (disposable && alone()) return this.unlink(parent, file) || undefined;
    const key = join(parent, base);
    if (this.aside.has(key)) return false;
    const files = this.group(parent, base);
    const strange = files.find((item) => !this.wasReviewed(item));
    if (!strange) {
      this.aside.set(key, { parent, base });
      return false;
    }
    // 给房主看过的，变成什么样都得停：哪怕换上来的和主工作区那份一样
    const stamp = stampOf(file.info);
    if (
      rule !== "generated" ||
      this.confirmed.has(confirmedKey(file.relative)) ||
      regenerable(file.relative) ||
      files.length > 1 ||
      !(yield keptInMain(this.checkout, this.main, file.relative, stamp))
    )
      throw new UnexpectedFile(strange.relative);
    // 等的时候可能又变了，那就不是刚才比过的那一份
    const now = this.group(parent, base);
    if (now.length !== 1 || stampOf(now[0]!.info) !== stamp || !this.unlink(parent, file))
      throw new UnexpectedFile(file.relative);
    return true;
  }

  private wasReviewed({ relative, info }: Found): boolean {
    return this.reviewed.get(relative) === stampOf(info);
  }

  /**
   * 这个数据库现在的几个文件；普通文件就是它自己。base 见 databaseName，它自己可能不在，数据库叫的是 base.wal，
   * 或者只剩下 base.wal.wal，所以房主看过的那几个也要找
   */
  private group(parent: Place, base: string): Found[] {
    const found: Found[] = [];
    const known = this.together.get(join(parent, base)) ?? [];
    const names = new Set([...databaseFiles(base), ...known.map((it) => path.posix.basename(it))]);
    // 加进去的接着也会看到
    for (const name of names) {
      const file = this.look(parent, name);
      if (!file) continue;
      found.push(file);
      for (const other of databaseFiles(name)) names.add(other);
    }
    return found;
  }

  /**
   * 所在的目录和每一层上级，现在都还是核对过的那一个、在原来的位置，也没有变成别的仓库。
   * 每一层都要认：整个任务目录可能被挪走，原处换成独立的仓库，再把这个目录搬进去。原地 git init 的话目录还是
   * 同一个，只看身份看不出来。每个文件都要走一遍，路径又可能很深，所以上级里没多出东西的不重复找。
   */
  private assertOrdinary(parent: Place): void {
    for (let place = parent; place.parent; place = place.parent) {
      const ctime = current(place)?.ctimeNs;
      if (ctime !== undefined && place !== parent && place.settled === ctime) continue;
      if (
        ctime === undefined ||
        [...REPOSITORY_NAMES].some((name) => has(place.at, name)) ||
        BARE_REPOSITORY.every((name) => has(place.at, name))
      )
        throw new UnexpectedFile(`${place.relative}/`);
      if (settled(ctime)) place.settled = ctime;
    }
    // 装着任务目录的文件夹也可能被挪走、再用软链指回来，所以这里还要核对整条路径
    assertInPlace(this.root);
  }

  /**
   * 紧接着 look 调用：所在的目录刚认过。认的时候打开看的是一个文件，删的是这个名字，中间可能换成了别的，
   * 所以动手前最后再看一眼，不是认过的那一个就不删，返回 false
   */
  private unlink(parent: Place, { name, info }: Found): boolean {
    this.assertOrdinary(parent);
    const file = path.join(parent.at, name);
    const now = this.attempt(parent, () => lstatSync(file));
    if (!now) return true;
    if (stampOf(now) !== stampOf(info)) return false;
    try {
      // 删不掉就停下报错，不改权限再试：Windows 上的只读文件和目录联接（pnpm 用它代替软链），Node 自己就删得掉
      userFs.unlinkSync(file);
    } catch (error) {
      if (codeOf(error) !== "ENOENT") throw this.readable(error, parent);
    }
    return true;
  }

  /** 里面的一个目录。不是核对之前记下的那一个，或者换成了软链的话，里面就是别处的东西 */
  private directory(parent: Place, name: string): Place | undefined {
    const file = this.look(parent, name);
    if (!file) return undefined;
    const { relative, info } = file;
    if (!info.isDirectory() || this.directories.get(directoryKey(relative)) !== identityOf(info))
      throw new UnexpectedFile(relative);
    let real: string;
    try {
      real = userFs.realpathSync.native(path.join(parent.real, name));
    } catch (error) {
      if (codeOf(error) === "ENOENT") return undefined;
      throw error;
    }
    if (path.dirname(real) !== parent.real) throw new UnexpectedFile(relative);
    const { dev, ino } = info;
    const directory = { relative, real, dev, ino, at: pinned(dev, ino) ?? real, parent };
    this.assertOrdinary(directory);
    return directory;
  }

  private look(parent: Place, name: string): Found | undefined {
    if (!current(parent)) {
      if (parent === this.root) throw new UnexpectedFile("");
      return undefined;
    }
    const info = this.attempt(parent, () => lstatSync(path.join(parent.at, name)));
    return info && { name, relative: join(parent, name), info };
  }

  private attempt<T>(place: Place, action: () => T): T {
    try {
      return action();
    } catch (error) {
      throw this.readable(error, place);
    }
  }

  /** 报错里写平常的路径，不写按 inode 打开的那种 */
  private readable(error: unknown, { at, real }: Place): unknown {
    if (error instanceof Error) error.message = error.message.replaceAll(at, real);
    return error;
  }
}

/**
 * 逐个删掉忽略文件（ignored 是 git 给的路径，root 和 directories 是核对之前记下的，
 * plain 是核对时打开看过、不是数据库的）。git 不拦忽略文件，
 * 整个交给 `git worktree remove`，核对之后才冒出来的 .env 会被一起带走。所以自己删，删每一个之前当场再认一次，
 * 遇到不认识的就停下，抛 UnexpectedFile。不跟随软链，也不会删到任务目录外面（见 Remover）。
 */
export async function removeIgnored(
  checkout: string,
  root: Checkout,
  directories: Directories,
  ignored: string[],
  reviewed: ReviewedFiles,
  plain: PlainFiles,
  main: Main,
): Promise<void> {
  const remover = new Remover(checkout, root, directories, reviewed, plain, main);
  // 里层的先删：外层目录可能只是个容器，除了里面那些忽略文件不该再有别的
  const entries = [...ignored].sort((left, right) => right.length - left.length);
  const sweep = async () => {
    for (const entry of entries) {
      const rule = disposableIgnored(entry)
        ? "generated"
        : entry === SCREENSHOT_DIRECTORY
          ? "screenshots"
          : "reviewed";
      await remover.run(remover.remove(entry, rule));
    }
  };
  await sweep();
  if (!remover.waiting) return;
  await remover.run(remover.removeAside());
  // 再来一遍，收掉它们待过的目录。这时还剩下看过的文件，就是刚刚又放回来的，留给随后的核对去发现
  await sweep();
}
