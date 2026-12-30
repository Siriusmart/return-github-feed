import type { BigIntStats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { WorktreeStatus } from "@superhive/protocol";
import { readableName, unquoteName } from "./git-names.js";
import { userFs, userFsPromises } from "./user-fs.js";

type TryGit = typeof import("./worktrees.js").worktreeGit;
type RunGit = (
  cwd: string,
  args: string[],
  input?: string,
  encoding?: "utf8" | "latin1",
) => Promise<string>;
type Repository = { repo: string; commonDir: string };

export type MergeCheck = { merged: boolean; mergeMethod?: WorktreeStatus["mergeMethod"] };

type Revision = { hash: string; parents: string[] };
/**
 * 一个文件改前、改后的「模式 + 对象号」。对象号由内容算出，相同就是逐字节相同；没有这个文件时全是 0。
 * path 是原始字节（每个字符一个字节）：按 UTF-8 解的话，解不出来的几种文件名会变成同一个
 */
type Change = { path: string; before: string; after: string };
/** 一个提交相对第一个父提交改了什么：整组改动的指纹，和每个文件从什么样改到什么样 */
type Edit = { key: string; changes: ReadonlyMap<string, Omit<Change, "path">> };

/** 最多看多少个提交。只比目录树、不读文件内容，几千个也就零点几秒，还按提交号缓存 */
const HISTORY_LIMIT = 5_000;
const BATCH = 100;
/** 重新合一遍比较慢，每批少放几个 */
const MERGE_BATCH = 25;
/** 按提交号最多缓存几条：平均每条一两 KB */
const CACHE_LIMIT = 10_000;
/** 同时算几个合并 */
const MERGE_CONCURRENCY = 8;
/** 空目录树的对象号，SHA-1 和 SHA-256 仓库各一个。Git 自己认得，不用真的存在 */
const EMPTY_TREES: Record<number, string> = {
  40: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  64: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};
/** 用底层命令加明确的参数，不受用户的 diff 配置影响；改名按删一个加一个算 */
const EXACT_DIFF = [
  "diff-tree",
  "-r",
  "-z",
  "--root",
  "--raw",
  "--no-abbrev",
  "--no-renames",
  "--ignore-submodules=none",
];

/** 解析 `git diff-tree --raw -z`：提交号单独一段，后面跟着「:模式 模式 对象 对象 状态」和文件名各一段 */
function parseChanges(output: string): Map<string, Change[]> {
  const result = new Map<string, Change[]>();
  let current: Change[] | undefined;
  const parts = output.split("\0");
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (part.startsWith(":")) {
      if (!current) result.set("", (current = []));
      const [from = "", to = "", before = "", after = ""] = part.slice(1).split(" ");
      current.push({
        path: parts[++index] ?? "",
        before: `${from} ${before}`,
        after: `${to} ${after}`,
      });
    } else if (part) result.set(part.trim(), (current = []));
  }
  return result;
}

/** 整组改动的指纹：每个文件的名字、改前和改后都算进去。没改文件为 "" */
function changeKey(changes: Change[]): string {
  if (!changes.length) return "";
  const hash = createHash("sha256");
  for (const { path, before, after } of changes)
    hash.update(`${before}\0${after}\0${path}\0`, "latin1");
  return hash.digest("hex");
}

const isMerge = ({ parents }: Revision) => parents.length > 1;
/** 从一大段输出里切出来的，另存一份，不然那一大段一直留着 */
const copied = (text: string) => Buffer.from(text, "latin1").toString("latin1");

/** 有没有在本机给这个仓库单独指定过怎么合并 */
async function ownMergeRules(commonDir: string): Promise<boolean> {
  try {
    const rules = await userFsPromises.readFile(path.join(commonDir, "info/attributes"), "utf8");
    return /\bmerge\b/.test(rules);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** 整份清单都能写出来才算数，漏一个就会让房主少看一个文件 */
function readable(
  entries: Iterable<readonly [string, Iterable<string>]>,
): Map<string, string[]> | undefined {
  const result = new Map<string, string[]>();
  for (const [hash, paths] of entries) {
    const names = Array.from(paths, readableName);
    if (names.includes(undefined)) return undefined;
    result.set(hash, names as string[]);
  }
  return result;
}

/** 一条线上的提交（由旧到新，沿第一个父提交走），以及它整条是在哪个合并、合进了哪条线。主线没有 into */
type Line = { commits: Revision[]; tip: string; into?: { merge: Revision; line: Line } };

/**
 * 一段提交历史（父提交在前），拆成一条条线：head 沿第一个父提交走成的是主线，其余的线各自从一次合并进来。
 * rev-list 排出来的先后不等于继承关系，并行分支上的提交也会排成一前一后，所以谁是谁的祖先另外算。
 */
class CommitGraph {
  readonly main: Line;
  readonly lines: Line[] = [];
  private readonly index = new Map<string, number>();
  private readonly places = new Map<string, { line: Line; position: number }>();
  private readonly words: number;
  private ancestors: Uint32Array | undefined;

  constructor(
    private readonly revisions: Revision[],
    head: string,
  ) {
    this.words = Math.ceil(revisions.length / 32);
    revisions.forEach(({ hash }, position) => this.index.set(hash, position));
    this.main = this.walk(head);
  }

  /** 线上的合并由旧到新，各自带进来的提交再分别走。一个提交只算在最先带它进来的那条线上 */
  private walk(tip: string, into?: Line["into"]): Line {
    const commits: Revision[] = [];
    const line: Line = { commits, tip, ...(into ? { into } : {}) };
    this.lines.push(line);
    for (let hash: string | undefined = tip; hash !== undefined && !this.places.has(hash);) {
      const position = this.index.get(hash);
      if (position === undefined) break;
      const revision: Revision = this.revisions[position]!;
      this.places.set(hash, { line, position: 0 });
      commits.push(revision);
      hash = revision.parents[0];
    }
    commits.reverse().forEach(({ hash }, position) => {
      this.places.get(hash)!.position = position;
    });
    for (const merge of commits)
      for (const parent of merge.parents.slice(1))
        if (this.index.has(parent) && !this.places.has(parent)) this.walk(parent, { merge, line });
    return line;
  }

  /** 在哪条线的第几个 */
  place(hash: string): { line: Line; position: number } | undefined {
    return this.places.get(hash);
  }

  isAncestor(earlier: string, later: string): boolean {
    const ancestors = (this.ancestors ??= this.computeAncestors());
    const [from, to] = [this.index.get(earlier), this.index.get(later)];
    if (from === undefined || to === undefined) return false;
    return (ancestors[to * this.words + (from >>> 5)]! & (1 << (from & 31))) !== 0;
  }

  private computeAncestors(): Uint32Array {
    const { words } = this;
    const result = new Uint32Array(this.revisions.length * words);
    this.revisions.forEach(({ parents }, position) => {
      for (const parent of parents) {
        const from = this.index.get(parent);
        if (from === undefined) continue;
        for (let word = 0; word < words; word++)
          result[position * words + word]! |= result[from * words + word]!;
        result[position * words + (from >>> 5)]! |= 1 << (from & 31);
      }
    });
    return result;
  }
}

type Compare = {
  /** 从一个提交到另一个，哪些文件不一样 */
  between(from: string, to: string): Promise<Map<string, Change>>;
  bases(left: string, right: string): Promise<string[]>;
  /** 合并提交里人手工改过的文件；认不出来时为 undefined */
  manual(merge: Revision): Promise<ReadonlySet<string> | undefined>;
};

/** 分支上的提交，在目标分支上有没有一模一样的。只用来给房主看，不能拿来证明合入了 */
class Landing {
  private readonly known = new Map<string, Promise<Map<string, Change>>>();
  private readonly lasts = new Map<Line, Map<string, { position: number; after: string }>>();

  constructor(
    private readonly graph: CommitGraph,
    private readonly edits: ReadonlyMap<string, Edit>,
    private readonly compare: Compare,
  ) {}

  /**
   * 哪些提交在目标分支上找不到一模一样的（同样的文件，改前改后逐字节相同），或者找得到、内容却没进主线。
   * 从后往前一个对一个地找。同一个文件改过几次的，前一个对上的得是后一个的祖先；两个在同一条线上时，内容由后一个
   * 接着带进主线，不然前一个也得自己进主线。lost：已经知道没进去的，直接算找不到，也不占别人的
   */
  async unmatched(
    own: Revision[],
    changes: ReadonlyMap<string, Change[]>,
    lost?: { has(hash: string): boolean },
  ): Promise<string[]> {
    const wanted = own.flatMap(({ hash }) => {
      const list = changes.get(hash) ?? [];
      return list.length
        ? [{ hash, key: changeKey(list), paths: list.map((change) => change.path) }]
        : [];
    });
    const available = new Map<string, string[]>(wanted.map(({ key }) => [key, []]));
    for (const [hash, { key }] of this.edits) available.get(key)?.push(hash);
    /** 每个文件后来最近的一次改动对上了哪个 */
    const later = new Map<string, string>();
    const missing: string[] = [];
    for (const { hash, key, paths } of wanted.reverse()) {
      const candidates = lost?.has(hash) ? [] : available.get(key)!;
      let match: string | undefined;
      for (let index = candidates.length - 1; index >= 0 && !match; index--) {
        const candidate = candidates[index]!;
        const line = this.graph.place(candidate)?.line;
        const next = paths.flatMap((path) => later.get(path) ?? []);
        const alone = paths.filter((path) => {
          const known = later.get(path);
          return !known || this.graph.place(known)?.line !== line;
        });
        if (
          next.every((known) => this.graph.isAncestor(candidate, known)) &&
          (await this.arrived(candidate, alone))
        )
          [match] = candidates.splice(index, 1);
      }
      if (match) for (const path of paths) later.set(path, match);
      else missing.push(hash);
    }
    return missing.reverse();
  }

  /** 别的线上有过这个样子，合进主线时和主线自己的改动混到了一起，所以主线上没有。before 是分支分出去时的样子 */
  async mixedIn(path: string, version: string, before: string): Promise<boolean> {
    const since = (_: string, from: string) => from === before;
    for (const line of this.graph.lines)
      if (line.into && this.last(line, path)?.after === version)
        if ((await this.carried(line, new Set([path]), since)).size) return true;
    return false;
  }

  /** 这个提交改的这几个文件，改完的样子都由它所在的那条线带进了主线 */
  private async arrived(hash: string, paths: string[]): Promise<boolean> {
    const place = this.graph.place(hash);
    if (!place) return false;
    if (!place.line.into || !paths.length) return true;
    const stayed = (path: string) =>
      this.held(place.line, hash, path) && this.brought(place.line, path);
    if (!paths.every(stayed)) return false;
    const later = (base: string) => base !== hash && !this.graph.isAncestor(hash, base);
    return (await this.carried(place.line, new Set(paths), later)).size === paths.length;
  }

  /** 这条线合进来时，每一次都改动了这个文件。没改动的话，它在那边改过又改了回去，或者主线上本来就有 */
  private brought(line: Line, path: string): boolean {
    for (let into = line.into; into; into = into.line.into)
      if (!this.edits.get(into.merge.hash)!.changes.has(path)) return false;
    return true;
  }

  /**
   * 一条线合并时的样子，有哪些文件一路留到了主线。每次合并，结果要么和进来的这一边一样，要么是两边都改过、
   * 自动合出来的（人没动过）。自动合只带上这一边从共同祖先以来的改动，所以要由 since 确认要找的改动都在那以后：
   * 更早就进来的部分，可能已经被撤掉了。合进来以后，那条线自己也不能再改走
   */
  private async carried(
    line: Line,
    paths: ReadonlySet<string>,
    since: (base: string, version: string) => boolean,
  ): Promise<ReadonlySet<string>> {
    let kept = paths;
    for (let from = line; from.into && kept.size; from = from.into.line) {
      const { merge, line: to } = from.into;
      const differs = await this.between(from.tip, merge.hash);
      const next = new Set([...kept].filter((path) => !differs.has(path)));
      const { changes } = this.edits.get(merge.hash)!;
      const both = [...kept].filter((path) => differs.has(path) && changes.has(path));
      if (both.length && merge.parents.length === 2) {
        const [base, ...others] = await this.compare.bases(merge.parents[0]!, merge.parents[1]!);
        const manual = base && !others.length ? await this.compare.manual(merge) : undefined;
        const side = base && manual ? await this.between(base, from.tip) : undefined;
        for (const path of both) {
          const version = side?.get(path)?.before;
          if (version && !manual!.has(path) && since(base!, version)) next.add(path);
        }
      }
      kept = to.into ? new Set([...next].filter((path) => this.held(to, merge.hash, path))) : next;
    }
    return kept;
  }

  /** 这条线上最后一次改这个文件，是第几个提交，改成了什么样 */
  private last(line: Line, path: string): { position: number; after: string } | undefined {
    let last = this.lasts.get(line);
    if (!last) {
      this.lasts.set(line, (last = new Map()));
      for (const [position, commit] of line.commits.entries())
        for (const [file, { after }] of this.edits.get(commit.hash)!.changes)
          last.set(file, { position, after });
    }
    return last.get(path);
  }

  /** 这条线到最后，这个文件还是这个提交时的样子 */
  private held(line: Line, hash: string, path: string): boolean {
    const final = this.last(line, path);
    return (
      !final ||
      final.position <= this.graph.place(hash)!.position ||
      final.after === this.edits.get(hash)!.changes.get(path)?.after
    );
  }

  private between(from: string, to: string): Promise<Map<string, Change>> {
    const key = `${from}\0${to}`;
    let known = this.known.get(key);
    if (!known) this.known.set(key, (known = this.compare.between(from, to)));
    return known;
  }
}

/** 一次合并定下来的文件 */
type Decided = {
  /** 合并的结果不是一眼看得出照着哪边来的：两边都改过的、和该有的样子不一样的。用哪个样子是分支定的 */
  paths: ReadonlySet<string>;
  /** 其中只把两边的改动合起来得不到的，或者说不清的 */
  edited: boolean;
};

/** 历史核对结束前，连进行中的计算也只能给本次查询用。浅克隆截断处的同一个提交，父提交和改动都会不同。 */
type Query = Repository & {
  edits: Map<string, Edit>;
  manual: Map<string, ReadonlySet<string>>;
  decided: Map<string, Decided>;
};

/** 只在核实过整次查询后写入，挪到末尾，先淘汰最久没用的。 */
function cache<T>(known: Map<string, T>, key: string, value: T) {
  known.delete(key);
  if (known.size >= CACHE_LIMIT) known.delete(known.keys().next().value!);
  known.set(key, value);
}

/** 见 MergeHistory.missing */
type Missing = { commits: Map<string, string[]>; unproven: boolean };

const identity = ({ dev, ino }: BigIntStats) => `${dev}/${ino}`;
const boundaryStamp = (info: BigIntStats) =>
  `${identity(info)}/${info.ctimeNs}/${info.mtimeNs}/${info.size}`;

/** 浅克隆的边界可能是软链。只看最终文件会漏掉经过工作树、再从里面跳出去的入口。
 * 逐段展开，保留每个目录的身份和每条链接的版本。目录本身正常增删文件不让确认过期。 */
function boundaryPath(
  commonDir: string,
  visit?: (info: BigIntStats, entry: string) => void,
): string | undefined {
  const file = path.join(commonDir, "shallow");
  const options = { bigint: true } as const;
  try {
    const first = userFs.lstatSync(file, { ...options, throwIfNoEntry: false });
    if (!first) return undefined;
    if (first.isFile()) return boundaryStamp(first);
    if (!first.isSymbolicLink()) return "unknown";
    let parent = commonDir;
    const pending = ["shallow"];
    const steps: string[] = [];
    let links = 0;
    while (pending.length) {
      const part = pending.pop()!;
      if (!part || part === ".") continue;
      if (part === "..") {
        parent = path.dirname(parent);
        continue;
      }
      const current = path.join(parent, part);
      const info = userFs.lstatSync(current, options);
      visit?.(info, current);
      if (info.isSymbolicLink()) {
        if (++links > 40) return "unknown";
        const raw = userFs.readlinkSync(current);
        if (raw.includes("\uFFFD")) return "unknown";
        const link = path.sep === "/" ? raw : raw.replaceAll("/", path.sep);
        const { root } = path.parse(link);
        if (root) {
          if (!path.isAbsolute(link)) return "unknown";
          parent = root;
        }
        steps.push(boundaryStamp(info));
        pending.push(...link.slice(root.length).split(path.sep).reverse());
      } else if (info.isDirectory()) {
        const id = identity(info);
        steps.push(id);
        parent = current;
      } else {
        if (pending.length || !info.isFile()) return "unknown";
        const stamp = boundaryStamp(info);
        if (stamp !== boundaryStamp(userFs.statSync(file, options))) return "unknown";
        return [...steps, stamp].join(":");
      }
    }
  } catch {
    // 断链、循环、读取失败时不能确定删了会不会破坏历史。仍可列出目录。
  }
  return "unknown";
}

/** 同一 inode 也可以有多个硬链接。不同父目录或同目录下两个独立的名字，删一个不影响另一个。
 * 两种拼写只列出其中一种时（如大小写不敏感的磁盘），不能认作独立的入口。 */
function sameEntry(file: string, entry: string, info: BigIntStats): boolean {
  if (info.nlink === 1n) return true;
  const parent = path.dirname(file);
  const id = (dir: string) => identity(userFs.statSync(dir, { bigint: true }));
  if (id(parent) !== id(path.dirname(entry))) return false;
  // 普通文件可先取回磁盘拼写。软链不能穿过去比较终点。
  const basename = (name: string) =>
    path.basename(info.isFile() ? userFs.realpathSync.native(name) : name);
  const name = basename(file);
  const other = basename(entry);
  if (name === other) return true;
  const names = userFs.readdirSync(parent);
  return !names.includes(name) || !names.includes(other);
}

/** Git 每层至多移除一项。按真实目录项计数，不能靠字符串大小写转换识别它：
 * 同一项在 Git 和磁盘上的拼写可能不同，也可能确实有两个不同名字指向同一文件。 */
function hasSibling(parent: string, child: string, ignoreLocks: boolean): boolean {
  const entries = userFs.readdirSync(parent);
  const count = ignoreLocks
    ? entries.filter((name) => !name.endsWith(".lock")).length
    : entries.length;
  return count > 1 || (count === 1 && !userFs.lstatSync(child, { throwIfNoEntry: false }));
}

/** update-ref 删除松散引用和日志后还会逐层清空目录。shallow 可以直接借用引用文件，
 * 也可能经其中一个目录再用 .. 折返。只要同级还有别的文件，Git 就不能移除该目录和上层。
 * prepare 产生的临时锁马上会消失，不能算。打包过的引用可能只剩日志，两边分开核实。 */
export function shallowUsesBranch(commonDir: string, ref: string): boolean {
  const visited = new Set<string>();
  const files: Array<{ id: string; entry: string }> = [];
  const boundary = boundaryPath(commonDir, (info, entry) => {
    if (info.isDirectory()) visited.add(identity(info));
    else files.push({ id: identity(info), entry });
  });
  if (boundary === "unknown") return true;
  if (!files.length) return false;
  const options = { bigint: true, throwIfNoEntry: false } as const;
  try {
    for (const base of [commonDir, path.join(commonDir, "logs")]) {
      // Git 只清理分支名中的空父目录，refs/heads 自身会留下。
      // reftable 仓库的 refs/heads 还可能只是占位文件。
      const root = path.join(base, "refs/heads");
      if (!userFs.statSync(root, options)?.isDirectory()) continue;
      let child = path.join(base, ref);
      const file = userFs.lstatSync(child, options);
      if (
        file &&
        files.some(({ id, entry }) => id === identity(file) && sameEntry(child, entry, file))
      )
        return true;
      while (true) {
        const parent = path.dirname(child);
        if (parent === root) break;
        if (parent === base || parent === child) return true;
        const dir = userFs.statSync(parent, options);
        if (dir) {
          if (hasSibling(parent, child, true)) break;
          if (visited.has(identity(dir))) return true;
        }
        child = parent;
      }
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * 判断一条分支的改动是不是已经在目标分支上。判成已合入的会被自动删掉，所以只认两种：
 * - 是目标分支的祖先；
 * - 分支碰过的每个文件（改了又撤回的、合并时没要的也算），目标分支现在都和分支最后的样子逐字节相同。
 *   说不清分支自己改了什么的不算：历史不全，或者两边有几个共同祖先。
 *
 * 以前一样过、后来又变了的不算，哪怕每个提交都找得到：从历史里证明不了它当时真的整个合进来了，也说不清后来是不是又
 * 把分支撤掉的东西带了回来。代价是目标分支先改过、或者后来又改了同一个文件的认不出来，那种交给房主看过再丢弃。
 */
export class MergeHistory {
  /** 按提交号缓存：提交的内容不会变 */
  private readonly edits = new Map<string, Edit>();
  /** 合并提交里人手工改过的文件，按提交号缓存 */
  private readonly manual = new Map<string, ReadonlySet<string>>();
  /** 每个合并定下来的文件，按提交号缓存 */
  private readonly decided = new Map<string, Decided>();

  constructor(
    private readonly git: RunGit,
    private readonly tryGit: TryGit,
  ) {}

  /** 浅克隆看不到更早的改动，断开处的提交也算不对。加深克隆不一定改变分支，列表还要认这份边界文件 */
  shallowBoundary({ commonDir }: Repository): string | undefined {
    return boundaryPath(commonDir);
  }

  /** 核对整次读取，中途截短再补全时，shallow 已经消失，但所在目录变过。
   * 跨请求只绑定边界，主分支正常前进时不会单因所在目录变过就要求重新确认。 */
  snapshot(repository: Repository) {
    const info = userFs.statSync(repository.commonDir, { bigint: true });
    const directories = new Set<string>();
    const boundary = boundaryPath(repository.commonDir, (entry) => {
      if (entry.isDirectory()) directories.add(identity(entry));
    });
    // 最后一个关联工作树被移除时，Git 会顺手删空的 worktrees 目录。
    // 若浅边界经 worktrees/.. 折返，其他登记的增减也要让列表缓存失效。
    const registry = path.join(repository.commonDir, "worktrees");
    const parent = directories.size
      ? userFs.statSync(registry, { bigint: true, throwIfNoEntry: false })
      : undefined;
    const viaRegistry = parent && directories.has(identity(parent));
    const listKey = viaRegistry ? `${boundary}:${boundaryStamp(parent)}` : boundary;
    const version = `${info.dev}/${info.ino}/${info.ctimeNs}/${info.mtimeNs}/${listKey ?? ""}`;
    const guard = (directory: string, gitDir?: string) => {
      if (boundary === "unknown") return undefined;
      if (!directories.size) return () => true;
      if (!gitDir) return undefined;
      const id = (entry: string) => identity(userFs.statSync(entry, { bigint: true }));
      if (directories.has(id(directory)) || directories.has(id(gitDir))) return undefined;
      if (!viaRegistry) return () => true;
      // 不能只看预览时有几项。删除前的同批清理可能刚刚移除了别的工作树。
      return () => hasSibling(registry, gitDir, false);
    };
    return { boundary, listKey, version, linked: directories.size > 0, guard };
  }

  fullHistoryVersion(repository: Repository): string | undefined {
    const { boundary, version } = this.snapshot(repository);
    return boundary ? undefined : version;
  }

  /** 读取期间历史深度没变，才把本次计算的新结果同步发布给其他查询。失败或中断时整批丢弃。 */
  private async whole<T, U>(
    repository: Repository,
    work: (query: Query) => Promise<T>,
    otherwise: () => Promise<U> | U,
  ): Promise<T | U> {
    const before = this.fullHistoryVersion(repository);
    if (!before) return otherwise();
    const query: Query = {
      ...repository,
      edits: new Map(),
      manual: new Map(),
      decided: new Map(),
    };
    const result = await work(query);
    if (before !== this.fullHistoryVersion(repository)) return otherwise();
    for (const [id, edit] of query.edits) this.remember(id, edit);
    for (const [id, paths] of query.manual) cache(this.manual, id, paths);
    for (const [id, decision] of query.decided) cache(this.decided, id, decision);
    return result;
  }

  check(repository: Repository, tip: string, target: string): Promise<MergeCheck> {
    return this.whole(
      repository,
      (query) => this.judge(query, tip, target),
      // 看得见的这一段里就是祖先的，补全了也还是
      async () =>
        (await this.revisions(repository.repo, tip, target)).length
          ? { merged: false }
          : { merged: true, mergeMethod: "ancestor" },
    );
  }

  private async judge(repository: Query, tip: string, target: string): Promise<MergeCheck> {
    const { repo } = repository;
    const scope = await this.scope(repository, tip, target);
    const { own, history, graph } = scope;
    if (!own.length) return { merged: true, mergeMethod: "ancestor" };
    if (scope.tooMany || !scope.fork) return { merged: false };
    const { net, differs } = scope.ends;
    const lost = (paths: Iterable<string>) => [...paths].some((path) => differs.has(path));
    // 没合入的多半在这里就看得出来，不用再一个个提交去看
    if (lost(net.keys())) return { merged: false };
    const { changes, touched, merges } = await this.work(scope);
    if (!touched.size || lost(touched)) return { merged: false };
    const plain = own.filter((item) => !isMerge(item));
    const landing = this.landing(repository, graph, await this.targetEdits(repository, history));
    const changed = plain.some(({ hash }) => changes.get(hash)?.length);
    const edited = own.some(({ hash }) => merges.get(hash)?.edited);
    const patches = changed && !(await landing.unmatched(plain, changes)).length;
    if (patches && !edited) return { merged: true, mergeMethod: "patches" };
    // 每个提交都对得上的，到上面为止。剩下的只看最后的样子，得先说得清分支自己改了什么：
    // - 共同祖先不止一个的（两边来回合并过，或者都合过别的线），和哪个比都会漏，撤回过的看不出来；
    // - 最后和共同祖先、或者和 fork 一样的，全撤回了，或者本来就是空的，和目标分支一样也说明不了什么
    const [base, ...others] = await this.bases(repo, tip, target);
    if (!net.size || !base || others.length) return { merged: false };
    // 只有自动合并、没有单独提交的分支，本来就可能和它合进来的那一条完全相同。
    if (
      (plain.length || edited) &&
      base !== scope.fork &&
      !(await this.between(repo, base, tip)).size
    )
      return { merged: false };
    return { merged: true, mergeMethod: patches ? "patches" : "squash" };
  }

  /**
   * 分支上有哪些提交的改动没进过目标分支，以及是哪些文件。空提交不算。
   * 历史不全、提交太多、或者有写不出来的文件名时返回 undefined：核对不全，不能说剩下的都有。
   * unproven：没有哪个提交缺，却还是没判成已合入：这些改动从来没有一起出现过，出现以后又变了，
   * 或者说不清哪些是分支自己改的
   */
  missing(repository: Repository, tip: string, target: string): Promise<Missing | undefined> {
    return this.whole(
      repository,
      (query) => this.search(query, tip, target),
      () => undefined,
    );
  }

  private async search(
    repository: Query,
    tip: string,
    target: string,
  ): Promise<Missing | undefined> {
    const scope = await this.scope(repository, tip, target);
    if (scope.tooMany) return undefined;
    const { own, history, graph } = scope;
    if (!own.length) return { commits: new Map(), unproven: false };
    const { net, differs } = scope.ends;
    const [{ changes, touched, merges }, edits] = await Promise.all([
      this.work(scope),
      this.targetEdits(repository, history),
    ]);
    // 最后的样子没在目标分支上出现过、或者又退回去了的文件，记在最后定下它的那个提交上。提交都对得上时也可能这样：
    // 几处改动是在分支自己的合并里凑到一起的，或者改走又改回来、目标分支只有前一次
    const missing = new Map<string, Set<string>>();
    const recent = [...own].reverse();
    const landing = this.landing(repository, graph, edits);
    /** 主线上有过分支最后的样子（before），后来变成的（after）也不是分支以前的样子 */
    const had = ({ path, before, after }: Change) => {
      const own = scope.chain.flatMap(
        ({ hash }) => changes.get(hash)?.filter((change) => change.path === path) ?? [],
      );
      if (own.some((change) => change.before === after || change.after === after)) return false;
      if (
        graph.main.commits.some(({ hash }) => edits.get(hash)!.changes.get(path)?.after === before)
      )
        return true;
      // 来回改过的说不清进去的是哪一次
      const once = own.filter((change) => change.after === before).length < 2;
      return once && landing.mixedIn(path, before, net.get(path)?.before ?? before);
    };
    for (const path of touched) {
      const now = differs.get(path);
      if (!now || (await had(now))) continue;
      const last = recent.find(
        ({ hash }) =>
          merges.get(hash)?.paths.has(path) ||
          changes.get(hash)?.some((change) => change.path === path),
      );
      // 分支自己没碰过它：是从别的分支带来的，那边的提交目标分支上有。没有别的缺时由 unproven 说明
      if (last) missing.set(last.hash, (missing.get(last.hash) ?? new Set()).add(path));
    }
    const plain = own.filter((item) => !isMerge(item));
    for (const hash of await landing.unmatched(plain, changes, missing))
      missing.set(hash, new Set(changes.get(hash)!.map((change) => change.path)));
    const commits = readable(missing);
    if (!commits) return undefined;
    const unproven = !commits.size && !(await this.judge(repository, tip, target)).merged;
    return { commits, unproven };
  }

  /** 每个提交各改了什么，和分支一共碰过哪些文件 */
  private async work({ repository, chain, ends }: Awaited<ReturnType<MergeHistory["scope"]>>) {
    const changes = await this.changes(repository.repo, chain);
    const merges = await this.decisions(repository, chain.filter(isMerge), changes);
    // 净改动里没有的也算：改了又撤回的，目标分支可能只有前一半
    const touched = new Set(ends.net.keys());
    for (const revision of chain)
      for (const path of isMerge(revision)
        ? merges.get(revision.hash)!.paths
        : (changes.get(revision.hash) ?? []).map((change) => change.path))
        touched.add(path);
    return { changes, touched, merges };
  }

  /**
   * 每个合并定下来的文件，只比两边和共同祖先的目录树，不重新合：重新合的时候，改了和删了撞上、二进制撞上的，
   * Git 不列出来。两边都改过的一律算上，哪怕改得一样：那边后来可能又把它撤掉了。
   * 只有合进来的那边改过、结果也照着它的不算，那是别处的改动，比如中途合并主分支带来的
   */
  private async decisions(
    { repo, commonDir, decided: pending }: Query,
    merges: Revision[],
    changes: ReadonlyMap<string, Change[]>,
  ): Promise<ReadonlyMap<string, Decided>> {
    const result = new Map<string, Decided>();
    const decide = async ({ hash, parents }: Revision): Promise<Decided> => {
      const own = parents[0]!;
      const made = new Map((changes.get(hash) ?? []).map(({ path, after }) => [path, after]));
      const paths = new Set<string>();
      // 一次合三条以上的，合到一半是什么样不知道，哪边都改过、改得一不一样都说不清，合进来的每条线碰过的都算
      let edited = parents.length > 2;
      if (edited) for (const path of made.keys()) paths.add(path);
      for (const parent of parents.slice(1)) {
        const bases = await this.bases(repo, own, parent);
        // 没有共同祖先的，两边都是从无到有
        for (const base of bases.length ? bases : [EMPTY_TREES[hash.length]!]) {
          const [mine, theirs] = await Promise.all([
            this.between(repo, base, own),
            this.between(repo, base, parent),
          ]);
          if (parents.length > 2) {
            for (const path of theirs.keys()) paths.add(path);
            continue;
          }
          for (const [path, { before, after }] of theirs) {
            const both = mine.get(path);
            const now = made.get(path) ?? both?.after ?? before;
            if (both || now !== after) paths.add(path);
            if (now !== after || (both && both.after !== after)) edited = true;
          }
          for (const path of made.keys())
            if (!theirs.has(path)) {
              paths.add(path);
              edited = true;
            }
        }
      }
      return { paths: new Set(Array.from(paths, copied)), edited };
    };
    for (let start = 0; start < merges.length; start += MERGE_CONCURRENCY)
      await Promise.all(
        merges.slice(start, start + MERGE_CONCURRENCY).map(async (merge) => {
          const id = `${commonDir}\0${merge.hash}`;
          let decision = pending.get(id) ?? this.decided.get(id);
          if (!decision) {
            decision = await decide(merge);
            pending.set(id, decision);
          }
          result.set(merge.hash, decision);
        }),
      );
    return result;
  }

  /** without 里没有的合并提交中，自己带着改动的，以及改了哪些文件。认不出来时返回 undefined */
  mergeEdits(
    repository: Repository,
    tip: string,
    without: string[],
  ): Promise<Map<string, string[]> | undefined> {
    const work = async (query: Query) => {
      const revisions = await this.revisions(repository.repo, tip, ...without);
      if (revisions.length > HISTORY_LIMIT) return undefined;
      const edits = await this.manualEdits(query, revisions.filter(isMerge));
      return edits && readable([...edits].filter(([, paths]) => paths.size > 0));
    };
    return this.whole(repository, work, () => undefined);
  }

  /**
   * 要核对的提交。fork 是目标分支自己那条线（沿第一个父提交）上最后一个分支也有的提交，不用最近的共同祖先：
   * 分支可能是从别的分支上分出来的、或者合并过别的分支，那个祖先在旁边的线上，目标分支合它的时候不一定留下了它的内容。
   */
  private async scope(repository: Query, tip: string, target: string) {
    const { repo } = repository;
    const [own, history] = await Promise.all([
      this.revisions(repo, tip, target),
      this.revisions(repo, target, tip),
    ]);
    const graph = new CommitGraph(history, target);
    const [first] = graph.main.commits;
    const fork = first ? first.parents[0] : target;
    const chain = own.length && fork ? await this.revisions(repo, tip, fork) : own;
    const tooMany = [own, history, chain].some((list) => list.length > HISTORY_LIMIT);
    /** net 是分支从分叉到最后的净改动，differs 是目标分支现在和分支最后不一样的文件 */
    const [net, differs] =
      own.length && !tooMany
        ? await Promise.all([
            fork ? this.between(repo, fork, tip) : new Map<string, Change>(),
            this.between(repo, tip, target),
          ])
        : [new Map<string, Change>(), new Map<string, Change>()];
    return { repository, own, history, graph, fork, chain, tooMany, ends: { net, differs } };
  }

  /** 两边最近的共同祖先，可能有好几个，也可能没有 */
  private async bases(repo: string, left: string, right: string): Promise<string[]> {
    const { code, stdout, stderr } = await this.tryGit(repo, ["merge-base", "--all", left, right]);
    if (code !== 0 && (code !== 1 || stderr)) throw new Error(stderr || "git merge-base");
    return stdout.split("\n").filter(Boolean);
  }

  private landing(repository: Query, graph: CommitGraph, edits: ReadonlyMap<string, Edit>) {
    const { repo } = repository;
    return new Landing(graph, edits, {
      between: (from, to) => this.between(repo, from, to),
      bases: (left, right) => this.bases(repo, left, right),
      manual: async (merge) => (await this.manualEdits(repository, [merge]))?.get(merge.hash),
    });
  }

  /** 从 from 到 to 有哪些文件不一样 */
  private async between(repo: string, from: string, to: string): Promise<Map<string, Change>> {
    const output = await this.git(repo, [...EXACT_DIFF, from, to], undefined, "latin1");
    return new Map((parseChanges(output).get("") ?? []).map((change) => [change.path, change]));
  }

  /**
   * 合并提交自己带的改动：重新自动合一遍，和提交里的不一样的文件就是。解过冲突、合并时顺手改过的都算；
   * 没有就是空的，它的内容全在别的提交里。旧版 Git 不认这些参数时返回 undefined。
   *
   * 重新合的时候不认 .gitattributes 和 merge.default：能指定自己的合并程序，它丢掉了哪一边的改动，
   * 再合一遍照样丢，看不出来。系统级的 gitattributes 由 worktreeGit 关掉。
   */
  private async manualEdits(
    { repo, commonDir, manual: pending }: Query,
    merges: Revision[],
  ): Promise<Map<string, ReadonlySet<string>> | undefined> {
    const result = new Map<string, ReadonlySet<string>>();
    const learn = (hash: string, paths: ReadonlySet<string>) => {
      result.set(hash, paths);
      pending.set(`${commonDir}\0${hash}`, paths);
    };
    const unknown = merges.filter(({ hash }) => {
      const id = `${commonDir}\0${hash}`;
      const paths = pending.get(id) ?? this.manual.get(id);
      if (paths) result.set(hash, paths);
      return !paths;
    });
    // 一次合三条以上的分支，Git 不会重新合给你看，也不报错。只好当成它碰过的、合进来的每条线碰过的文件都改过
    const octopus = unknown.filter(({ parents }) => parents.length > 2);
    const changes = await this.changes(repo, octopus);
    for (const { hash, parents } of octopus) {
      const paths = new Set(changes.get(hash)?.map((change) => change.path));
      for (const parent of parents.slice(1)) {
        const [base, ...others] = await this.bases(repo, parents[0]!, parent);
        const from = base && !others.length ? base : hash;
        for (const path of (await this.between(repo, from, parent)).keys()) paths.add(path);
      }
      learn(hash, paths);
    }
    const pairs = unknown.filter(({ parents }) => parents.length === 2);
    // 这个文件里写的，Git 没有办法不认
    if (pairs.length && (await ownMergeRules(commonDir))) return undefined;
    for (let start = 0; start < pairs.length; start += MERGE_BATCH) {
      const batch = pairs.slice(start, start + MERGE_BATCH);
      const { code, stdout } = await this.tryGit(
        repo,
        [
          `--attr-source=${EMPTY_TREES[batch[0]!.hash.length]}`,
          "-c",
          "core.attributesFile=",
          // 给一个不存在的名字，Git 就用自己的逐行合并。写成 text 不行，那也可能是用户定义过的
          "-c",
          `merge.default=${randomUUID()}`,
          // 加引号的文件名才分得清：不加的话一行一个，特殊字节会混在一起
          "-c",
          "core.quotePath=true",
          "log",
          "--no-walk=unsorted",
          "--stdin",
          "--remerge-diff",
          "--no-renames",
          "--ignore-submodules=none",
          "--format=%x01%H",
          "--name-only",
          "--no-show-signature",
          "--no-ext-diff",
        ],
        batch.map(({ hash }) => `${hash}\n`).join(""),
        "latin1",
      );
      if (code !== 0) return undefined;
      const found = new Map<string, Set<string>>();
      let current: Set<string> | undefined;
      for (const line of stdout.split("\n")) {
        // 文件名里的控制字符会被 git 转义，所以 \x01 开头的行一定是提交行
        if (line.startsWith("\x01")) found.set(line.slice(1), (current = new Set()));
        else if (line && current) current.add(unquoteName(line));
      }
      if (batch.some(({ hash }) => !found.has(hash))) return undefined;
      for (const [hash, paths] of found) learn(hash, paths);
    }
    return result;
  }

  /** from 上有、without 上没有的提交，父提交在前。多取一个，让调用方看得出超没超上限 */
  private async revisions(repo: string, from: string, ...without: string[]): Promise<Revision[]> {
    const output = await this.git(repo, [
      "rev-list",
      "--topo-order",
      "--parents",
      `--max-count=${HISTORY_LIMIT + 1}`,
      from,
      ...without.map((commit) => `^${commit}`),
      "--",
    ]);
    return output
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [hash = "", ...parents] = line.split(" ");
        return { hash, parents };
      })
      .reverse();
  }

  /** 每个提交相对第一个父提交的改动 */
  private async changes(repo: string, revisions: Revision[]): Promise<Map<string, Change[]>> {
    const result = new Map<string, Change[]>();
    for (let start = 0; start < revisions.length; start += BATCH) {
      const output = await this.git(
        repo,
        [...EXACT_DIFF, "--stdin", "--always"],
        revisions
          .slice(start, start + BATCH)
          // 合并提交不写明父提交就不会输出改动
          .map(({ hash, parents }) => `${[hash, ...parents.slice(0, 1)].join(" ")}\n`)
          .join(""),
        "latin1",
      );
      for (const [hash, changes] of parseChanges(output)) result.set(hash, changes);
    }
    return result;
  }

  /** 命中的和新算的最后按 revisions 的顺序返回，逐笔核对要按这个顺序倒查。 */
  private async targetEdits(
    { repo, commonDir, edits }: Query,
    revisions: Revision[],
  ): Promise<Map<string, Edit>> {
    const id = (hash: string) => `${commonDir}\0${hash}`;
    const result = new Map<string, Edit>();
    const missing = revisions.filter(({ hash }) => {
      const known = edits.get(id(hash)) ?? this.recall(id(hash));
      if (known) result.set(hash, known);
      return !known;
    });
    for (let start = 0; start < missing.length; start += BATCH) {
      const batch = missing.slice(start, start + BATCH);
      const computed = await this.changes(repo, batch);
      for (const { hash } of batch) {
        const changes = computed.get(hash) ?? [];
        const edit: Edit = {
          key: changeKey(changes),
          changes: new Map(changes.map(({ path, before, after }) => [path, { before, after }])),
        };
        edits.set(id(hash), edit);
        result.set(hash, edit);
      }
    }
    return new Map(revisions.map(({ hash }) => [hash, result.get(hash)!]));
  }

  /** 有就挪到最后，淘汰时先丢最久没用过的 */
  private recall(id: string): Edit | undefined {
    const value = this.edits.get(id);
    if (value) {
      this.edits.delete(id);
      this.edits.set(id, value);
    }
    return value;
  }

  private remember(id: string, edit: Edit): void {
    cache(this.edits, id, edit);
  }
}
