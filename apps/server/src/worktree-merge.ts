import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { WorktreeStatus } from "@superhive/protocol";
import { readableName, unquoteName } from "./git-names.js";
import { userFsPromises } from "./user-fs.js";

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

/** 连着改的一处：去掉和加上的每一行（带 - 或 +），和它紧挨着的前后各一行。在文件开头、结尾的没有 */
type Hunk = { text: string; before?: string; after?: string };
/** 分支在一个文件里撤掉过什么 */
type Taken = {
  /** 改过的哪几处，后来整个或者部分撤掉了 */
  hunks: readonly Hunk[];
  /** 加过的哪几行，最后的文件里已经一行也没有了。不带首尾的空白 */
  lines: ReadonlySet<string>;
  /** 改过又撤掉的权限；加了又删、删了又加回来的也算，没有这个文件是 000000 */
  modes: ReadonlySet<string>;
  /** 看不到逐行怎么改的（二进制的）才有：改过的各个内容，和最后的 */
  unseen?: { old: ReadonlySet<string>; final: ReadonlySet<string> };
};
/** 一个文件怎么改的。看不到逐行怎么改的（二进制的）时 binary 为 true */
type Shown = { hunks: Hunk[]; binary: boolean };
/** 分支撤掉过什么。taken 里改名前后算同一个文件；of 是每个名字（改名前的也有）对应其中哪几个 */
type Undone = {
  taken: ReadonlyMap<string, Taken>;
  of: ReadonlyMap<string, readonly string[]>;
};

/** 最多看多少个提交。只比目录树、不读文件内容，几千个也就零点几秒，还按提交号缓存 */
const HISTORY_LIMIT = 5_000;
const BATCH = 100;
/** 重新合一遍比较慢，每批少放几个 */
const MERGE_BATCH = 25;
/** 逐行比很多文件时，每这么久让出一次，别的请求不用等它比完 */
const SLICE_MS = 10;
/** 最多记多少条分支撤掉过什么 */
const REVERSALS_LIMIT = 200;
/** 按提交号最多缓存几条：平均每条一两 KB */
const CACHE_LIMIT = 10_000;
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

/** 每个文件逐行怎么改的，前后没变的各带一行。改名的只算真正改了的行，记在新名字上。同样不受用户配置影响 */
const PATCH = [
  "-c",
  "core.quotePath=true",
  "diff-tree",
  "-r",
  "--root",
  "--patch",
  "--unified=1",
  "--inter-hunk-context=0",
  "--diff-algorithm=myers",
  "--no-indent-heuristic",
  "--find-renames",
  "-l0",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--ignore-submodules=none",
];

/** 每个提交里哪些新文件是改名、复制来的，原来叫什么。文件再多也找 */
const MOVES = [
  "diff-tree",
  "-r",
  "-z",
  "--root",
  "--raw",
  "--no-abbrev",
  "--find-renames",
  "--find-copies",
  "-l0",
  "--diff-filter=RC",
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

  /** 这条线最后是经主线上的哪个合并进来的 */
  entry(line: Line): Revision | undefined {
    let merge: Revision | undefined;
    for (let into = line.into; into; into = into.line.into) merge = into.merge;
    return merge;
  }

  /** 主线上的每个合并各带进来哪些提交，父提交在前 */
  entering(): Map<string, Revision[]> {
    const result = new Map<string, Revision[]>();
    for (const revision of this.revisions) {
      const line = this.places.get(revision.hash)?.line;
      const merge = line && this.entry(line)?.hash;
      if (!merge) continue;
      const list = result.get(merge);
      if (list) list.push(revision);
      else result.set(merge, [revision]);
    }
    return result;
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

/** 一个文件走的一步 */
type Way = {
  /** 没有的话，是合并前后没变，但合进来的那边改过又撤了，或者合并时没要 */
  step?: string;
  /**
   * 这一步是合并进来的，光看合并前后不知道那边的每一步是不是都带来了（来回改过、和这边的改动混到了一起），
   * 所以那边的每一步也得一起进来。目标分支上已经有的提交不用再找
   */
  beside?: readonly string[];
  /** 合进来的那边，是从合并前的样子一个提交一个提交改到合并后的。照着这几步走也行，和没分出去过一样 */
  flat?: readonly string[];
};
/** 分支上有人动手改的一步。landed：这个提交目标分支上也有，已经原样进去了 */
type Made = { step: string; landed: boolean };
/** 一个文件在一条线上走过的路，沿第一个父提交走 */
type Trail = {
  /** 每一步，包括人动手改的哪些步，走之前和走完各是什么样。一直没变过的不知道是什么样 */
  legs: Array<{ way: Way; steps: Made[]; from: string | undefined; state: string | undefined }>;
  /** 从自己改的第一步起，走过的各个样子 */
  states: string[];
  /** 从自己改的第一步起，每一步都是普通提交接着上一步改的，没和别处的改动混在一起。合进来的线也得这样，还要正好接得上 */
  strict: boolean;
  /** 这条线或者合进它的线上，有哪个样子出现过不止一次 */
  repeats: boolean;
};

/** 一个文件在分支上走过的路 */
type Course = {
  /** 分叉时的样子 */
  before: string;
  /** 最后的样子 */
  after: string;
  /** 除了最后的样子，还有过哪些，包括分叉时的 */
  old: ReadonlySet<string>;
  /** 有哪个样子出现过不止一次 */
  repeats: boolean;
  /**
   * 从分叉点那时的样子，一步步怎么改到最后。空的是分叉点上已经是最后的样子。分支中途合并过目标分支、两边又都改过它时
   * 说不清，没有，那就证明不了它走完了
   */
  route?: Way[];
  /** 分支在走到分叉点那时的样子之前，自己改过它的每一步（分叉点是中途合并过来的） */
  dropped: string[];
  /** 分支上所有提交改它的每一步，不在 route 上的也算 */
  steps: ReadonlySet<string>;
};
type Wanted = ReadonlyMap<string, Course>;
/** 分支碰过的文件各自走过的路，和整条分支从分叉到最后的净改动 */
type Work = {
  wanted: Wanted;
  net: ReadonlyMap<string, Change>;
  /** 主线上哪个提交改了这么一组，就是整条分支一次合进去了。也可能只是合了分支的一部分时没有 */
  squash?: string;
};

type Compare = {
  /** 从一个提交到另一个，哪些文件不一样 */
  between(from: string, to: string): Promise<Map<string, Change>>;
  bases(left: string, right: string): Promise<string[]>;
  /** 合并提交里人手工改过的文件；认不出来时为 undefined */
  manual(merge: Revision): Promise<ReadonlySet<string> | undefined>;
};

/** 从哪个样子改到哪个样子 */
const step = ({ before, after }: Omit<Change, "path">) => `${before}>${after}`;
const isMerge = ({ parents }: Revision) => parents.length > 1;
const MERGED = "merge ";
/** 哪个提交改的一步。合并时改的另外记，和普通提交改的对不到一起 */
const besideStep = (revision: Revision, change: Omit<Change, "path">) =>
  `${isMerge(revision) ? MERGED : ""}${step(change)}`;
/** 只有标点和空白的行到处都是，看不出是哪来的 */
const telling = (line: string) => /[0-9A-Za-z\x80-\xff]/.test(line);
/** 一处改动里去掉和加上的每一行 */
const linesOf = ({ text }: Hunk) => text.split("\n");
/** 几处改动合起来净多出来的行。只是挪了位置、改了缩进的不算 */
function gained(hunks: readonly Hunk[]): string[] {
  const net = new Map<string, number>();
  for (const line of hunks.flatMap(linesOf)) {
    const text = line.slice(1).trim();
    net.set(text, (net.get(text) ?? 0) + (line.startsWith("+") ? 1 : -1));
  }
  return [...net].flatMap(([line, count]) => (count > 0 && telling(line) ? [line] : []));
}
const distinct = (list: string[]) => new Set(list).size === list.length;
/** 每一步都有，重复的要有那么多次 */
function includesAll(steps: string[] = [], needed: readonly string[] = []): boolean {
  const left = [...steps];
  return needed.every((one) => left.includes(one) && left.splice(left.indexOf(one), 1));
}
/** 从一大段输出里切出来的，另存一份，不然那一大段一直留着 */
const copied = (text: string) => Buffer.from(text, "latin1").toString("latin1");
/** 「模式 + 对象号」里的两半 */
const modeOf = (version: string) => version.slice(0, version.indexOf(" "));
const idOf = (version: string) => version.slice(version.indexOf(" ") + 1);
/**
 * 目标分支上的一次改动，有没有把撤掉过的又带回来。same：就是那个文件，或者看得出是从它改名、复制来的；
 * 不然只是可能
 */
function returns(
  { hunks, lines, modes, unseen }: Taken,
  { before, after }: Omit<Change, "path">,
  shown: Shown,
  same: boolean,
): boolean {
  const id = idOf(after);
  if (same && modeOf(before) !== modeOf(after) && modes.has(modeOf(after))) return true;
  // 内容又动过，说不清是不是撤掉过的。整个删掉的不算
  if (unseen && !absent(after)) {
    if (unseen.old.has(id)) return true;
    if (same ? idOf(before) !== id && !unseen.final.has(id) : shown.binary && !absent(before))
      return true;
  }
  if (gained(shown.hunks).some((line) => lines.has(line))) return true;
  return shown.hunks.some((edit) =>
    hunks.some((hunk) => (hunk.text === edit.text && telling(edit.text)) || within(edit, hunk)),
  );
}
/** part 是 hunk 的全部或者一部分：去掉和加上的每一行那里都有，前后挨着的也对得上。光是一行 return 到处都是，不能算 */
function within(part: Hunk, hunk: Hunk): boolean {
  const lines = linesOf(part);
  if (!lines.every((line) => hunk.text.includes(line)) || !includesAll(linesOf(hunk), lines))
    return false;
  const inside = new Set(linesOf(hunk).map((line) => line.slice(1)));
  const near = (side: "before" | "after") =>
    part[side] === hunk[side] || (part[side] !== undefined && inside.has(part[side]));
  const [before, after] = [near("before"), near("after")];
  return (
    (before && after) ||
    (before && telling(part.before ?? "")) ||
    (after && telling(part.after ?? ""))
  );
}
/** 没有这个文件 */
const absent = (version: string) => /^0+ 0+$/.test(version);
/** 分支最后没有这个文件 */
const gone = (course: { after: string } | undefined) => !course?.after || absent(course.after);

/**
 * wanted 里的每个文件在一条线上怎么走的，合进来的线也一条条走到底。made 说这个提交对这个文件的改动是不是人动手改的，
 * 自动合出来的不是，只是把别处的改动带过来。目标分支上也有的提交照样算一步：它已经进去了，不用再找，
 * 但少了它就看不出后面那步是在撤掉它。
 * known 是主线从头到尾没变过的文件一直是什么样，不知道的没有。
 */
function trails(
  graph: CommitGraph,
  changes: ReadonlyMap<string, Change[]>,
  wanted: { has(path: string): boolean },
  made: (revision: Revision, path: string) => boolean,
  landed: (revision: Revision) => boolean,
  known: (path: string) => string | undefined,
): ReadonlyMap<string, Trail> {
  const sides = new Map<string, Line[]>();
  for (const line of graph.lines)
    if (line.into)
      sides.set(line.into.merge.hash, [...(sides.get(line.into.merge.hash) ?? []), line]);

  const follow = (line: Line): Map<string, Trail> => {
    const result = new Map<string, Trail>();
    for (const { hash } of line.commits)
      for (const { path, before } of changes.get(hash) ?? [])
        if (wanted.has(path) && !result.has(path)) result.set(path, begin(before));
    for (const revision of line.commits) {
      const edits = new Map<string, Change>();
      for (const change of changes.get(revision.hash) ?? [])
        if (wanted.has(change.path)) edits.set(change.path, change);
      const joined = new Map<string, Trail[]>();
      for (const side of sides.get(revision.hash) ?? [])
        for (const [path, trail] of follow(side))
          joined.set(path, [...(joined.get(path) ?? []), trail]);
      for (const path of new Set([...edits.keys(), ...joined.keys()])) {
        const trail = result.get(path) ?? begin(line === graph.main ? known(path) : undefined);
        result.set(path, trail);
        extend(trail, revision, path, edits.get(path), joined.get(path) ?? []);
      }
    }
    for (const trail of result.values()) trail.repeats ||= !distinct(trail.states);
    return result;
  };
  const begin = (before?: string): Trail => ({
    legs: [],
    states: before === undefined ? [] : [before],
    strict: true,
    repeats: false,
  });
  /** 接着走一步：这个提交自己改了什么，合进来的那些线上又是怎么走的 */
  const extend = (
    trail: Trail,
    revision: Revision,
    path: string,
    change: Change | undefined,
    others: Trail[],
  ) => {
    const from = trail.states.at(-1);
    const state = change?.after ?? from;
    const beside = others.flatMap(({ legs }) => legs.flatMap(({ steps }) => steps));
    const own = change !== undefined && made(revision, path);
    const only = others.length === 1 && others[0]!.strict ? others[0]! : undefined;
    const reaches = state !== undefined && only?.states.at(-1) === state;
    // 那边一个提交接一个提交，从合并前的样子走到合并后的
    const follows = reaches && only!.states[0] === from;
    const names = beside.map(({ step }) => step);
    const past = () => trail.legs.flatMap(({ steps }) => steps.map(({ step }) => step));
    const straight = only !== undefined && distinct(only.states);
    // 那边只是把这边走过的几步又摘了一遍，合进来什么也没多。来回走过的不算：可能是接着这边又走了一趟
    if (!change && reaches && straight && names.length && includesAll(past(), names)) return;
    const needed = beside.flatMap(({ step, landed }) => (landed ? [] : [step]));
    // 头尾都接得上，那边又没有哪个样子走过两次，中间就一步没少
    const whole =
      !needed.length ||
      (straight && (change ? follows : reaches && trail.states.includes(only.states[0]!)));
    const way: Way = {
      ...(change ? { step: step(change) } : {}),
      ...(whole ? {} : { beside: needed }),
      ...((change || !whole) && follows && beside.length > 1 ? { flat: names } : {}),
    };
    const steps = own
      ? [...beside, { step: besideStep(revision, change), landed: landed(revision) }]
      : beside;
    const started = trail.legs.some((leg) => leg.steps.length);
    // 合并前后没变的也记下来：那边改过什么，合进别的线时还要看
    if (change || steps.length) trail.legs.push({ way, steps, from, state });
    trail.repeats ||= others.some(({ repeats }) => repeats);
    // 自己还没改过，只是跟着目标分支走
    if (change && !started && !steps.length) trail.states = [];
    // 合进来的那边正好接着走：把经过的样子都带过来，后面再走回去才看得出
    else if (isMerge(revision) && !own && change && follows)
      trail.states.push(...only!.states.slice(1, -1));
    // 自己改过以后又混进了别处的改动、合并时手工改的、或者那边改过却没留下，光看样子分不出有没有撤掉
    else if (isMerge(revision) && (change || beside.length)) trail.strict = false;
    if (change) trail.states.push(change.after);
  };
  return follow(graph.main);
}

/**
 * 分支碰过的每个文件都要看，净改动里没有的也算：改了又撤回的，目标分支可能只有前一半。
 * chain 是分支上有、分叉点上没有的提交（父提交在前），graph 是它们排成的线，made 和 landed 见 trails。
 * decided 是合并提交里和每个父提交都不一样的、或者手工改过的文件，别的提交可能没碰过它。
 * forked 是分叉点上的样子，只有目标分支后来改过的文件才有。
 */
function courses(
  chain: Revision[],
  graph: CommitGraph,
  made: (revision: Revision, path: string) => boolean,
  landed: (revision: Revision) => boolean,
  changes: ReadonlyMap<string, Change[]>,
  net: ReadonlyMap<string, Change>,
  decided: Iterable<string>,
  forked: ReadonlyMap<string, string>,
): Wanted {
  const last = new Map<string, string>();
  for (const { hash } of graph.main.commits)
    for (const { path, after } of changes.get(hash) ?? []) last.set(path, after);

  type Growing = Course & Record<"old" | "steps" | "made", Set<string>>;
  const wanted = new Map<string, Growing>();
  const want = (path: string) => {
    if (wanted.has(path)) return;
    // 净改动里没有的，最后和分叉时一样。哪边都没有改它的提交，就用不上它是什么样子
    const same = forked.get(path) ?? last.get(path) ?? "";
    const { before, after } = net.get(path) ?? { before: same, after: same };
    const sets = { old: new Set<string>(), steps: new Set<string>(), made: new Set<string>() };
    wanted.set(path, { before, after, repeats: false, dropped: [], ...sets });
  };
  for (const path of [...net.keys(), ...decided]) want(path);
  for (const revision of chain)
    if (!isMerge(revision)) for (const { path } of changes.get(revision.hash) ?? []) want(path);

  for (const revision of chain)
    for (const change of changes.get(revision.hash) ?? []) {
      const course = wanted.get(change.path);
      if (!course) continue;
      course.old.add(change.before).add(change.after);
      course.steps.add(step(change));
      // 合并只是把别处的样子带过来
      if (isMerge(revision)) continue;
      course.repeats ||= course.made.has(change.after);
      course.made.add(change.after);
    }

  // 沿第一个父提交一直没变过，净改动里也没有的话，就一直是分叉点上的样子
  const known = (path: string) => (net.has(path) ? undefined : wanted.get(path)!.before);
  const walked = trails(graph, changes, wanted, made, landed, known);
  for (const [path, course] of wanted) {
    course.old.add(course.before).delete(course.after);
    const { legs, repeats } = walked.get(path) ?? { legs: [], repeats: false };
    course.repeats ||= repeats;
    const states = [legs.length ? legs[0]!.from : known(path), ...legs.map(({ state }) => state)];
    // 分叉点上的样子分支可能经过不止一次，按最早那次算
    const at = states.indexOf(course.before);
    if (at < 0) continue;
    course.route = legs.slice(at).flatMap(({ way }) => (way.step || way.beside ? [way] : []));
    course.dropped = legs
      .slice(0, at)
      .flatMap(({ steps }) => steps.flatMap(({ step, landed }) => (landed ? [] : [step])));
  }
  return wanted;
}

/** 一份内容有没有真的在目标分支（主线）上出现过 */
class Landing {
  private readonly known = new Map<string, Promise<Map<string, Change>>>();
  private readonly lasts = new Map<Line, Map<string, { position: number; after: string }>>();

  constructor(
    private readonly graph: CommitGraph,
    private readonly edits: ReadonlyMap<string, Edit>,
    private readonly compare: Compare,
  ) {}

  /**
   * 主线从分叉点走到现在，分支碰过的每个文件有没有一起变成过分支最后的样子。
   *
   * 现在正好都是，就什么都没丢。以前是、后来又变了的，可能只是碰巧一样过：主线先独立做了一遍、又撤掉，再摘来
   * 分支前几个提交，那时的样子也对得上。所以还要有证据说明分支真的进来了：每个文件都照着分支的 route 一步步走到了
   * 最后，或者有一个提交正好是整条分支的净改动。有了证据，主线之后再怎么改是它自己的事；但又把分支走过的哪一步
   * 重来了一遍，或者一次合进来以后又退回分支经过的样子，前面的证据就不算了。
   *
   * exact 是在主线上，说明凭什么：now 现在就一样，squash 有一个提交正好是整条分支，steps 一步步走到了最后；
   * since 是有了证据以后主线上的提交。
   * aside 是在别的线上、再合进主线时和主线自己的改动混到了一起，不再一模一样。
   * paths 是最后的样子出现过、也没见退回去的文件，给房主看缺什么时用。
   */
  async of(
    tip: string,
    { wanted, net, squash }: Work,
  ): Promise<{
    exact?: "now" | "squash" | "steps";
    since: Revision[];
    aside: boolean;
    paths: ReadonlySet<string>;
  }> {
    const { commits } = this.graph.main;
    const entering = this.graph.entering();
    const now = new Set([...wanted.keys()].filter((path) => !net.has(path)));
    const paths = new Set(now);
    const versions = new Map([...wanted].map(([path, { before }]) => [path, before]));
    const progress = new Map<string, number>();
    /** 正在走的这一步，照着合进来的那边走到第几个提交了 */
    const within = new Map<string, number>();
    const arrived = (path: string) => (progress.get(path) ?? 0) === wanted.get(path)!.route?.length;
    let proven = false;
    /** 是主线上第几个提交证明的 */
    let evidence = -1;
    let squashed = false;
    /** 现在的证据就是整条分支一次合进去的那个提交，后来没再从头走过 */
    let whole = false;
    /** 主线上最后一次重来分支的哪一步，是第几个提交 */
    let repeated = -1;
    const back = (path: string, position: number) => {
      repeated = position;
      paths.delete(path);
      if (!arrived(path)) return;
      progress.set(path, 0);
      proven = whole = false;
    };
    for (const [position, { hash }] of commits.entries()) {
      const { key, changes } = this.edits.get(hash)!;
      // 分支的哪一步可能是在别的线上重来的，合进来时和主线自己的改动混到了一起。没动到主线上这个文件的不算
      const brought = new Map<string, string[]>();
      for (const revision of entering.get(hash) ?? [])
        for (const [path, change] of this.edits.get(revision.hash)!.changes) {
          if (!wanted.get(path)?.steps.has(step(change))) continue;
          if (changes.has(path)) back(path, position);
          brought.set(path, [...(brought.get(path) ?? []), besideStep(revision, change)]);
        }
      const advance = (path: string, taken?: string) => {
        const next = progress.get(path) ?? 0;
        const wants = wanted.get(path)!.route?.[next];
        if (!wants) return;
        const inside = within.get(path) ?? 0;
        if (wants.step === taken && includesAll(brought.get(path), wants.beside))
          within.delete(path);
        else if (!taken || wants.flat?.[inside] !== taken) return;
        else if (inside + 1 < wants.flat.length) return void within.set(path, inside + 1);
        else within.delete(path);
        progress.set(path, next + 1);
      };
      for (const path of brought.keys()) if (!changes.has(path)) advance(path);
      for (const [path, { after }] of changes) {
        const course = wanted.get(path);
        if (!course) continue;
        const taken = step({ before: versions.get(path)!, after });
        versions.set(path, after);
        const old = course.old.has(after);
        // 分支新加的文件又删掉，不算退回去：之后不管再摘来哪个提交，都看得出是分支的哪一步
        const undone = squashed && old && !(absent(after) && after === course.before);
        if (undone || course.steps.has(taken)) back(path, position);
        if (!arrived(path)) {
          if (old) paths.delete(path);
          advance(path, taken);
        }
        if (after === course.after) now.add(path);
        else now.delete(path);
      }
      if (squash === key) {
        squashed = whole = true;
        for (const [path, { route }] of wanted) progress.set(path, route!.length);
      }
      for (const path of now) paths.add(path);
      if (proven || now.size !== wanted.size || ![...wanted.keys()].every(arrived)) continue;
      proven = true;
      evidence = position;
    }
    const since = commits.slice(evidence + 1);
    if (wanted.size && now.size === wanted.size)
      return { exact: "now", since, aside: false, paths };
    if (wanted.size && proven)
      return { exact: whole ? "squash" : "steps", since, aside: false, paths };

    /** 主线上最后是第几个提交把它合进来的 */
    let entered = -1;
    const plainly = ![...wanted.values()].some((course) => course.repeats);
    const unchanged = (path: string, _: string, version: string) =>
      wanted.get(path)?.before === version;
    for (const line of this.graph.lines) {
      const entry = this.graph.entry(line);
      const touched = line.commits.some((commit) =>
        [...this.edits.get(commit.hash)!.changes].some(
          ([path, { after }]) => wanted.get(path)?.after === after,
        ),
      );
      if (!entry || !touched) continue;
      const differs = await this.between(tip, line.tip);
      const once = [...wanted].flatMap(([path, { repeats }]) =>
        repeats || differs.has(path) ? [] : [path],
      );
      const kept = await this.carried(line, new Set(once), unchanged);
      for (const path of kept) paths.add(path);
      const { position } = this.graph.place(entry.hash)!;
      if (plainly && kept.size === wanted.size && repeated <= position)
        entered = Math.max(entered, position);
    }
    return { since: commits.slice(entered + 1), aside: entered >= 0, paths };
  }

  /**
   * 哪些提交在目标分支上找不到一模一样的（同样的文件，改前改后逐字节相同），或者找得到、内容却没进主线。
   * 从后往前一个对一个地找。同一个文件改过几次的，前一个对上的得是后一个的祖先；两个在同一条线上时，内容由后一个
   * 接着带进主线，不然前一个也得自己进主线。lost：已经知道没进去的，直接算找不到，也不占别人的。
   * from：内容进没进来另有证据，只看提交在不在，这是分支自己的那些线。在别的线上来回改过、合进来时什么也没变的，
   * 合进另一条线以后接着又改了的，两边那次合并的改动一模一样的（哪怕解过冲突），也算找得到
   */
  async unmatched(
    own: Revision[],
    changes: ReadonlyMap<string, Change[]>,
    { lost, from }: { lost?: { has(hash: string): boolean }; from?: CommitGraph } = {},
  ): Promise<string[]> {
    const wanted = own.flatMap(({ hash }) => {
      const list = changes.get(hash) ?? [];
      return list.length
        ? [{ hash, key: changeKey(list), paths: list.map((change) => change.path) }]
        : [];
    });
    const available = new Map<string, string[]>(wanted.map(({ key }) => [key, []]));
    for (const [hash, { key }] of this.edits) available.get(key)?.push(hash);
    /** 每个文件后来还有哪几个提交改过、各对上了哪个，由旧到新 */
    const later = new Map<string, Array<{ own: string; match: string }>>();
    const missing: string[] = [];
    for (const { hash, key, paths } of wanted.reverse()) {
      // 并排的两条线上各改各的，谁也不是谁的下一步
      const next = new Map<string, string>();
      for (const path of paths) {
        const after = later.get(path)?.find(({ own }) => !from || from.isAncestor(hash, own));
        if (after) next.set(path, after.match);
      }
      const candidates = lost?.has(hash) ? [] : available.get(key)!;
      let match: string | undefined;
      for (let index = candidates.length - 1; index >= 0 && !match; index--) {
        const candidate = candidates[index]!;
        const line = this.graph.place(candidate)?.line;
        const alone = paths.filter((path) => {
          const known = next.get(path);
          return !known || this.graph.place(known)?.line !== line;
        });
        if (
          [...next.values()].every((known) => this.graph.isAncestor(candidate, known)) &&
          ((from && this.mergedAlike(from.place(hash), this.graph.place(candidate), changes)) ||
            (await this.arrived(candidate, alone, from && next)))
        )
          [match] = candidates.splice(index, 1);
      }
      if (!match) missing.push(hash);
      else
        for (const path of paths)
          later.set(path, [{ own: hash, match }, ...(later.get(path) ?? [])]);
    }
    return missing.reverse();
  }

  /** 目标分支上的 candidate 对应分支上的 hash，它改的内容（list）进了主线 */
  async landed(
    candidate: string,
    hash: string,
    list: Change[],
    from: CommitGraph,
    changes: ReadonlyMap<string, Change[]>,
  ): Promise<boolean> {
    return (
      this.mergedAlike(from.place(hash), this.graph.place(candidate), changes) ||
      this.arrived(
        candidate,
        list.map(({ path }) => path),
      )
    );
  }

  /** 两条线各自一路合进主线，每一次合并前后改了什么都一模一样。本来就在主线上的不算 */
  private mergedAlike(
    own: { line: Line } | undefined,
    found: { line: Line } | undefined,
    changes: ReadonlyMap<string, Change[]>,
  ): boolean {
    let [left, right] = [own?.line.into, found?.line.into];
    if (!left || !right) return false;
    for (; left && right; left = left.line.into, right = right.line.into)
      if (changeKey(changes.get(left.merge.hash) ?? []) !== this.edits.get(right.merge.hash)!.key)
        return false;
    return !left && !right;
  }

  /**
   * 这个提交改的这几个文件，改完的样子都由它所在的那条线带进了主线。
   * next：每个文件接着是哪个提交改的，带到那条线上就行，再往后由它带
   */
  private async arrived(
    hash: string,
    paths: string[],
    next?: ReadonlyMap<string, string>,
  ): Promise<boolean> {
    const place = this.graph.place(hash);
    if (!place) return false;
    if (!place.line.into || !paths.length) return true;
    const stayed = (path: string) =>
      this.held(place.line, hash, path) && (next !== undefined || this.brought(place.line, path));
    if (!paths.every(stayed)) return false;
    const later = (_: string, base: string) => base !== hash && !this.graph.isAncestor(hash, base);
    const until = (path: string) => this.graph.place(next?.get(path) ?? "")?.line;
    return (await this.carried(place.line, new Set(paths), later, until)).size === paths.length;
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
   * 更早就进来的部分，可能已经被撤掉了。合进来以后，那条线自己也不能再改走。until 说一个文件带到哪条线就够了。
   */
  private async carried(
    line: Line,
    paths: ReadonlySet<string>,
    since: (path: string, base: string, version: string) => boolean,
    until?: (path: string) => Line | undefined,
  ): Promise<ReadonlySet<string>> {
    let kept = paths;
    const reached = new Set<string>();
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
          if (version && !manual!.has(path) && since(path, base!, version)) next.add(path);
        }
      }
      for (const path of next) if (until?.(path) === to && next.delete(path)) reached.add(path);
      kept = to.into ? new Set([...next].filter((path) => this.held(to, merge.hash, path))) : next;
    }
    return new Set([...kept, ...reached]);
  }

  /** 这条线到最后，这个文件还是这个提交时的样子 */
  private held(line: Line, hash: string, path: string): boolean {
    let last = this.lasts.get(line);
    if (!last) {
      this.lasts.set(line, (last = new Map()));
      for (const [position, commit] of line.commits.entries())
        for (const [file, { after }] of this.edits.get(commit.hash)!.changes)
          last.set(file, { position, after });
    }
    const final = last.get(path);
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

/** 分支合并时手工改过哪些文件都认得出来，见 MergeHistory.landing */
type Known = Awaited<ReturnType<MergeHistory["landing"]>> & {
  manual: ReadonlyMap<string, ReadonlySet<string>>;
};

/**
 * 判断一条分支的改动是不是已经在目标分支上。判成已合入的会被自动删掉，所以只认能证明的：
 * - 是目标分支的祖先；
 * - 分支碰过的每个文件（改了又撤回的也算），目标分支现在都和分支最后的样子逐字节相同；
 *   或者以前有过这么一个版本，而且说得清那时分支确实进来了，不是碰巧一样（见 Landing.of）；
 * - 或者那个版本在别的分支上，一路原样、或自动合并进了目标分支（见 carried），分支的每个提交也都对得上。
 *
 * 看的是目标分支真正有过的内容，不看提交说明、补丁长得像不像：提交能对上，不等于内容留下来了。
 * 代价是目标分支先改过同一个文件的认不出来，那种交给房主看过再丢弃。
 */
export class MergeHistory {
  /** 按提交号缓存：提交的内容不会变 */
  private readonly edits = new Map<string, Edit>();
  /** 正在算的：同时检查的几条任务线不重复算同一个提交 */
  private readonly inflight = new Map<string, Promise<Edit>>();
  /** 合并提交里人手工改过的文件，按提交号缓存 */
  private readonly manual = new Map<string, ReadonlySet<string>>();
  /** 每个提交里哪些新文件是从别的文件改名、复制来的，按提交号缓存 */
  private readonly moved = new Map<string, ReadonlyArray<readonly [string, string]>>();
  /** 每条分支撤掉过什么 */
  private readonly reversals = new Map<string, Undone>();
  /** 每条分支合进去以后，目标分支已经核对到哪个提交，那时有没有把撤掉的又摘回来 */
  private readonly verified = new Map<string, { hash: string; redone: boolean }>();

  constructor(
    private readonly git: RunGit,
    private readonly tryGit: TryGit,
  ) {}

  async check(repository: Repository, tip: string, target: string): Promise<MergeCheck> {
    const scope = await this.scope(repository, tip, target);
    const { own } = scope;
    if (!own.length) return { merged: true, mergeMethod: "ancestor" };
    if (scope.tooMany || !scope.fork) return { merged: false };
    const work = await this.landing(scope);
    // 合并时有没有人手工改过、把哪边的改动整个不要了，提交里看不出来。认不出来就证明不了
    const { manual } = work;
    if (!manual) return { merged: false };
    const known: Known = { ...work, manual };
    const landed = await work.landing.of(tip, work.work);
    const mergeMethod = await this.method(scope, known, landed);
    // 现在就一样的，之后再怎么改也没关系。别的还要看后来有没有把撤掉的又摘了回来
    const undone =
      mergeMethod !== undefined &&
      landed.exact !== "now" &&
      (await this.redone(scope, known, landed.since));
    return mergeMethod && !undone ? { merged: true, mergeMethod } : { merged: false };
  }

  /** 凭内容证明合入的，是哪一种；证明不了时没有 */
  private async method(
    scope: Awaited<ReturnType<MergeHistory["scope"]>>,
    landed: Known,
    { exact, aside }: Awaited<ReturnType<Landing["of"]>>,
  ): Promise<MergeCheck["mergeMethod"]> {
    if (!exact && !aside) return undefined;
    const { landing, lines, changes, work } = landed;
    const { own } = scope;
    const plain = own.filter((item) => !isMerge(item));
    const merges = await this.mergesFound(scope, landed);
    const patches =
      merges &&
      plain.some((item) => changes.get(item.hash)?.length) &&
      !(await landing.unmatched(plain, changes)).length;
    if (patches && (work.net.size || plain.length === own.length)) return "patches";
    // 混到一起的内容对不出来，全改回去的最后什么都没剩下：这两种都要每个提交都对得上才算
    if (!exact || !work.net.size) return undefined;
    if (exact !== "steps") return "squash";
    // 一步步走到最后是按整个文件的样子看的，看不出少了哪个提交
    return merges && !(await landing.unmatched(plain, changes, { from: lines })).length
      ? "squash"
      : undefined;
  }

  /**
   * 分支自己的合并里人手工改过的（解冲突、顺手改的、整个不要的），目标分支上都有一模一样的合并：
   * 和每个父提交比，改了什么都相同。提交里看不出这部分，所以单独对
   */
  private async mergesFound(
    { repository, own, history }: Awaited<ReturnType<MergeHistory["scope"]>>,
    { landing, lines, changes, manual }: Known,
  ): Promise<boolean> {
    const edited = own.filter((item) => isMerge(item) && manual.get(item.hash)?.size);
    if (!edited.length) return true;
    const edits = await this.targetEdits(repository, history);
    const others = async ({ hash, parents }: Revision) =>
      Promise.all(
        parents
          .slice(1)
          .map(async (parent) =>
            changeKey([...(await this.between(repository.repo, parent, hash)).values()]),
          ),
      );
    const left = history.filter(isMerge);
    for (const merge of edited) {
      const list = changes.get(merge.hash) ?? [];
      const key = changeKey(list);
      let sides: string[] | undefined;
      let match = -1;
      for (const [index, candidate] of left.entries()) {
        if (edits.get(candidate.hash)!.key !== key) continue;
        sides ??= await others(merge);
        if (
          (await others(candidate)).join() === sides.join() &&
          (await landing.landed(candidate.hash, merge.hash, list, lines, changes))
        ) {
          match = index;
          break;
        }
      }
      if (match < 0) return false;
      left.splice(match, 1);
    }
    return true;
  }

  /**
   * 分支上有哪些提交的改动没进过目标分支，以及是哪些文件。空提交不算。
   * 提交太多、或者有写不出来的文件名时返回 undefined：核对不全，不能说剩下的都有。
   * unproven：没有哪个提交缺，却还是没判成已合入：这些改动从来没有一起出现过，或者出现以后又变了
   */
  async missing(
    repository: Repository,
    tip: string,
    target: string,
  ): Promise<{ commits: Map<string, string[]>; unproven: boolean } | undefined> {
    const scope = await this.scope(repository, tip, target);
    if (scope.tooMany) return undefined;
    const { own } = scope;
    if (!own.length) return { commits: new Map(), unproven: false };
    const { landing, changes, work } = await this.landing(scope);
    const { paths } = await landing.of(tip, work);
    // 最后的样子没在目标分支上出现过、或者又退回去了的文件，记在最后碰它的那个提交上。提交都对得上时也可能这样：
    // 几处改动是在分支自己的合并里凑到一起的，或者改走又改回来、目标分支只有前一次
    const missing = new Map<string, Set<string>>();
    const recent = [...own].reverse();
    for (const path of work.wanted.keys()) {
      if (paths.has(path)) continue;
      const last = recent.find(({ hash }) =>
        changes.get(hash)?.some((change) => change.path === path),
      );
      // 分支自己没碰过它：是从别的分支带来的，那边的提交目标分支上有。没有别的缺时由 unproven 说明
      if (last) missing.set(last.hash, (missing.get(last.hash) ?? new Set()).add(path));
    }
    const plain = own.filter((item) => item.parents.length < 2);
    for (const hash of await landing.unmatched(plain, changes, { lost: missing }))
      missing.set(hash, new Set(changes.get(hash)!.map((change) => change.path)));
    const commits = readable(missing);
    if (!commits) return undefined;
    const unproven = !commits.size && !(await this.check(repository, tip, target)).merged;
    return { commits, unproven };
  }

  /**
   * 分支合进去以后（since），目标分支是不是又摘了一遍分支后来撤掉的改动：看着是合过，分支的最后一步却没了。
   *
   * 同一个文件里还有别的改动时，整个文件的样子对不上，所以逐行看：目标分支改的一处，是撤掉过的那处的全部或者一部分；
   * 或者加了一行，分支加过、最后的文件里已经没有了。权限、有没有这个文件另外比。看不到逐行改动的，内容又动过就算。
   * 目标分支给它改了名、另存了一份的，接着看新的，旧名字又有了别的东西也一样；原来的不在了、又看不出改成了哪个的，
   * 后来新加的文件都看
   */
  private async redone(
    scope: Awaited<ReturnType<MergeHistory["scope"]>>,
    landed: Known,
    since: Revision[],
  ): Promise<boolean> {
    if (!since.length) return false;
    const { repository, tip, fork } = scope;
    const { taken, of } = await this.undone(scope, landed);
    if (!taken.size) return false;
    const id = [repository.commonDir, fork, tip, since[0]!.hash].join("\0");
    const known = this.verified.get(id);
    const at = known ? since.findIndex(({ hash }) => hash === known.hash) : -1;
    if (known?.redone && at >= 0) return true;

    const later = await this.targetEdits(repository, since);
    /** 每个文件是（或者来自）撤掉过东西的哪几个 */
    const owners = new Map([...of].map(([path, names]) => [path, new Set(names)]));
    const own = (path: string, names: Iterable<string>) => {
      const known = owners.get(path) ?? new Set();
      for (const name of names) known.add(name);
      if (known.size) owners.set(path, known);
    };
    /** 它们有过的内容：原样另存一份的，Git 不说是从哪来的 */
    const contents = new Map<string, Set<string>>();
    const hold = (version: string, names: ReadonlySet<string>) => {
      if (absent(version)) return;
      const known = contents.get(idOf(version)) ?? new Set();
      for (const name of names) known.add(name);
      contents.set(idOf(version), known);
    };
    for (const [path, names] of owners) hold(landed.work.wanted.get(path)?.after ?? "", names);

    /** 不在了的，和后来新加的 */
    const lost = new Set<string>();
    const added = new Set(
      since.flatMap(({ hash }) =>
        [...later.get(hash)!.changes].flatMap(([path, { before }]) =>
          absent(before) ? [path] : [],
        ),
      ),
    );
    const moves = await this.moves(
      repository,
      since.filter(({ hash }) => {
        const changes = [...later.get(hash)!.changes];
        return (
          changes.some(([, { before }]) => absent(before)) &&
          changes.some(([path, { before }]) => !absent(before) && (of.has(path) || added.has(path)))
        );
      }),
    );
    added.clear();
    /** 每个提交里要看哪些文件，各自可能摘回了哪些文件里撤掉过的，是不是就是那个文件 */
    const suspects = new Map<string, ReadonlyMap<string, ReadonlyMap<string, boolean>>>();
    for (const [position, { hash }] of since.entries()) {
      const { changes } = later.get(hash)!;
      for (const [from, to] of moves.get(hash) ?? []) own(to, owners.get(from) ?? []);
      for (const [path, { before, after }] of changes) {
        if (absent(before)) {
          added.add(path);
          own(path, contents.get(idOf(after)) ?? []);
        }
        const names = owners.get(path);
        if (!names) continue;
        hold(before, names);
        hold(after, names);
        if (absent(after)) for (const name of names) lost.add(name);
      }
      if (position <= at) continue;
      const files = [...changes.keys()].flatMap((path) => {
        const from = new Map<string, boolean>();
        if (added.has(path)) for (const name of lost) from.set(name, false);
        for (const name of owners.get(path) ?? []) from.set(name, true);
        return from.size ? [[path, from] as const] : [];
      });
      if (files.length) suspects.set(hash, new Map(files));
    }

    let redone = false;
    const revisions = since.filter(({ hash }) => suspects.has(hash));
    for (let start = 0; start < revisions.length && !redone; start += MERGE_BATCH) {
      const batch = revisions.slice(start, start + MERGE_BATCH);
      const shown = new Map(batch.map(({ hash }) => [hash, new Map<string, Shown>()]));
      await this.patches(
        repository.repo,
        batch,
        (hash, path, each) => void shown.get(hash)!.set(path, each),
      );
      // 有的只是没了，没有逐行的改动
      redone = batch.some(({ hash }) =>
        [...suspects.get(hash)!].some(([path, from]) => {
          const change = later.get(hash)!.changes.get(path)!;
          const each = shown.get(hash)!.get(path) ?? { hunks: [], binary: false };
          return [...from].some(([name, same]) => returns(taken.get(name)!, change, each, same));
        }),
      );
    }
    if (this.verified.size >= REVERSALS_LIMIT)
      this.verified.delete(this.verified.keys().next().value!);
    this.verified.set(id, { hash: since.at(-1)!.hash, redone });
    return redone;
  }

  /**
   * 分支在每个文件里撤掉过什么。合并时手工改过的文件，那边的改动可能整个没要，提交里看不出来，所以改过的每一处都算。
   * 按分支缓存
   */
  private async undone(
    { repository, tip, fork, chain }: Awaited<ReturnType<MergeHistory["scope"]>>,
    { changes, manual, work: { wanted } }: Known,
  ): Promise<Undone> {
    const { repo, commonDir } = repository;
    const id = `${commonDir}\0${fork}\0${tip}`;
    const known = this.reversals.get(id);
    if (known) return known;
    // 自动合出来的只是把别处的改动带过来
    const made = (revision: Revision, path: string) =>
      wanted.has(path) && (!isMerge(revision) || (manual.get(revision.hash)?.has(path) ?? false));
    const byHand = new Set([...manual.values()].flatMap((paths) => [...paths]));
    const names = await this.renames(repository, chain, changes, wanted);
    const nameOf = (path: string) => (names.get(path)?.length === 1 ? names.get(path)![0]! : path);
    /** 每个文件用过的名字，和改过的各个样子 */
    type File = { paths: Set<string>; versions: string[]; edits: Map<string, Shown> };
    const files = new Map<string, File>();
    for (const revision of chain)
      for (const { path, after } of changes.get(revision.hash) ?? []) {
        // 改了名的，旧名字没了不算删过
        const renamed = names.has(path) && gone(wanted.get(path));
        if (!made(revision, path) || (absent(after) && renamed)) continue;
        const name = nameOf(path);
        const file: File = files.get(name) ?? { paths: new Set(), versions: [], edits: new Map() };
        files.set(name, file);
        file.paths.add(path);
        file.versions.push(after);
      }
    // 只改过一次、合并时也没动过的，没有撤掉过什么
    const byHandAt = ({ paths }: File) => [...paths].some((path) => byHand.has(path));
    for (const [name, file] of files)
      if (file.versions.length < 2 && !byHandAt(file)) files.delete(name);
    const revisions = new Map(chain.map((revision) => [revision.hash, revision]));
    if (files.size)
      await this.patches(repo, chain, (hash, path, { hunks, binary }) => {
        const file = made(revisions.get(hash)!, path) ? files.get(nameOf(path)) : undefined;
        const before = file?.edits.get(hash);
        file?.edits.set(hash, {
          hunks: [...(before?.hunks ?? []), ...hunks],
          binary: binary || (before?.binary ?? false),
        });
      });
    const last = (name: string): string[] =>
      (names.get(name) ?? [name]).map((path) => wanted.get(path)?.after ?? "");
    const finals = await this.contents(repo, [...files.keys()].flatMap(last));
    const taken = new Map<string, Taken>();
    const of = new Map<string, string[]>();
    let until = performance.now() + SLICE_MS;
    for (const [name, file] of files) {
      if (performance.now() > until) {
        await setImmediate(undefined);
        until = performance.now() + SLICE_MS;
      }
      const every = byHandAt(file);
      const edits = [...file.edits.values()].map(({ hunks }) => hunks);
      const seen = new Map<string, Set<Hunk[]>>();
      for (const edit of edits)
        for (const line of edit.flatMap(linesOf))
          seen.set(line, (seen.get(line) ?? new Set()).add(edit));
      // 别的提交把它加的行去掉了，或者把它去掉的行加了回来
      const reversed = (edit: Hunk[], line: string) => {
        const others = seen.get((line.startsWith("-") ? "+" : "-") + line.slice(1));
        return others !== undefined && (others.size > 1 || !others.has(edit));
      };
      const hunks = edits.flatMap((edit) =>
        edit.filter((hunk) => every || linesOf(hunk).some((line) => reversed(edit, line))),
      );
      const versions = last(name);
      // 不知道最后是什么样的，加过的都当成没有了
      const final = new Set(
        versions.flatMap(
          (version) =>
            finals
              .get(version)
              ?.split("\n")
              .map((line) => line.trim()) ?? [],
        ),
      );
      const lines = edits.flatMap(gained).filter((line) => !final.has(line));
      const old = (part: (version: string) => string) => {
        const now = new Set(versions.map(part));
        return new Set(file.versions.map(part).filter((each) => !now.has(each)));
      };
      const modes = old(modeOf);
      const ids = old(idOf);
      const unseen =
        [...file.edits.values()].some(({ binary }) => binary) && (ids.size > 0 || every);
      if (!hunks.length && !lines.length && !modes.size && !unseen) continue;
      taken.set(name, {
        hunks: hunks.map(({ text, before, after }) => ({
          text: copied(text),
          ...(before === undefined ? {} : { before: copied(before) }),
          ...(after === undefined ? {} : { after: copied(after) }),
        })),
        lines: new Set(lines.map(copied)),
        modes,
        ...(unseen ? { unseen: { old: ids, final: new Set(versions.map(idOf)) } } : {}),
      });
      for (const path of new Set([...file.paths, ...(names.get(name) ?? [name])]))
        of.set(path, [...(of.get(path) ?? []), name]);
    }
    const result = { taken, of };
    if (this.reversals.size >= REVERSALS_LIMIT)
      this.reversals.delete(this.reversals.keys().next().value!);
    this.reversals.set(id, result);
    return result;
  }

  /**
   * 分支上的文件最后叫什么：改了名的是新名字，另存了一份的两个都是。删掉了、又认不出是改名的，可能是拆开了、改得太多，
   * 删它的那个提交新加的都算。一直没改过名的、真删掉的没有
   */
  private async renames(
    repository: Repository,
    chain: Revision[],
    changes: ReadonlyMap<string, Change[]>,
    wanted: Wanted,
  ): Promise<ReadonlyMap<string, readonly string[]>> {
    const plain = chain.filter((revision) => !isMerge(revision));
    const adding = plain.filter(({ hash }) =>
      changes.get(hash)?.some(({ before }) => absent(before)),
    );
    if (!adding.length) return new Map();
    const next = new Map<string, Set<string>>();
    const link = (from: string, to: string) => {
      if (from !== to) next.set(from, (next.get(from) ?? new Set()).add(to));
    };
    const moves = await this.moves(
      repository,
      adding.filter(({ hash }) => changes.get(hash)!.some(({ before }) => !absent(before))),
    );
    /** 每份内容是哪几个文件有过的：原样另存一份的，Git 不说是从哪来的 */
    const contents = new Map<string, Set<string>>();
    for (const { hash } of plain) {
      const list = changes.get(hash) ?? [];
      const moved = moves.get(hash) ?? [];
      for (const [from, to] of moved) link(from, to);
      const added = list.filter(({ before }) => absent(before));
      for (const { path, before, after } of list) {
        if (absent(before)) for (const from of contents.get(idOf(after)) ?? []) link(from, path);
        else if (absent(after) && !moved.some(([from]) => from === path))
          for (const to of added) link(path, to.path);
        for (const version of [before, after])
          if (!absent(version))
            contents.set(idOf(version), (contents.get(idOf(version)) ?? new Set()).add(path));
      }
    }
    const result = new Map<string, readonly string[]>();
    for (const path of next.keys()) {
      const passed = new Set([path]);
      // 加进去的接着也会走到
      for (const one of passed) for (const to of next.get(one) ?? []) passed.add(to);
      const ends = [...passed].filter((one) => !gone(wanted.get(one)));
      if (ends.length && (ends.length > 1 || ends[0] !== path)) result.set(path, ends);
    }
    return result;
  }

  /** 这些提交里，哪些新文件是从别的文件改名、复制来的：[原来的, 新的]。按提交号缓存 */
  private async moves(
    { repo, commonDir }: Repository,
    revisions: Revision[],
  ): Promise<ReadonlyMap<string, ReadonlyArray<readonly [string, string]>>> {
    const result = new Map<string, ReadonlyArray<readonly [string, string]>>();
    const unknown = revisions.filter(({ hash }) => {
      const known = this.moved.get(`${commonDir}\0${hash}`);
      if (known) result.set(hash, known);
      return !known;
    });
    for (let start = 0; start < unknown.length; start += MERGE_BATCH) {
      const batch = unknown.slice(start, start + MERGE_BATCH);
      const output = await this.git(
        repo,
        [...MOVES, "--stdin"],
        batch.map(({ hash, parents }) => `${[hash, ...parents.slice(0, 1)].join(" ")}\n`).join(""),
        "latin1",
      );
      const found = new Map<string, Array<readonly [string, string]>>();
      let current: Array<readonly [string, string]> = [];
      const parts = output.split("\0");
      for (let index = 0; index < parts.length; index++) {
        const part = parts[index]!;
        if (part.startsWith(":")) current.push([parts[++index]!, parts[++index]!]);
        else if (part) found.set(part.trim(), (current = []));
      }
      for (const { hash } of batch) {
        const moves = found.get(hash) ?? [];
        result.set(hash, moves);
        if (this.moved.size >= CACHE_LIMIT) this.moved.delete(this.moved.keys().next().value!);
        this.moved.set(`${commonDir}\0${hash}`, moves);
      }
    }
    return result;
  }

  /** 这几个样子（模式 + 对象号）的文件内容，一个字节一个字符。只有普通文件和软链接的 */
  private async contents(repo: string, versions: string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const wanted = [...new Set(versions)].filter((it) => /^1[02]0\d+ /.test(it));
    for (let start = 0; start < wanted.length; start += MERGE_BATCH) {
      const batch = wanted.slice(start, start + MERGE_BATCH);
      const input = batch.map((version) => `${version.split(" ")[1]}\n`).join("");
      const output = await this.git(repo, ["cat-file", "--batch"], input, "latin1");
      let at = 0;
      for (const version of batch) {
        const end = output.indexOf("\n", at);
        const size = Number(output.slice(at, end).split(" ")[2]);
        if (!Number.isInteger(size)) throw new Error("git cat-file --batch");
        result.set(version, output.slice(end + 1, end + 1 + size));
        at = end + 1 + size + 1;
      }
    }
    return result;
  }

  /**
   * 逐个提交、逐个文件看改了哪几处：每一处去掉了哪几行、加上了哪几行。二进制的、只改了权限的，一处也没有。
   * 不认 .gitattributes：普通文本也能设成不显示逐行改动。旧版 Git 没有这个参数，照它的来
   */
  private async patches(
    repo: string,
    revisions: Revision[],
    visit: (hash: string, path: string, shown: Shown) => void,
  ): Promise<void> {
    for (let start = 0; start < revisions.length; start += MERGE_BATCH) {
      const batch = revisions.slice(start, start + MERGE_BATCH);
      const input = batch
        .map(({ hash, parents }) => `${[hash, ...parents.slice(0, 1)].join(" ")}\n`)
        .join("");
      const args = [...PATCH, "--stdin"];
      const plainly = [`--attr-source=${EMPTY_TREES[batch[0]!.hash.length]}`, ...args];
      const { code, stdout } = await this.tryGit(repo, plainly, input, "latin1");
      const output = code === 0 ? stdout : await this.git(repo, args, input, "latin1");
      let commit = "";
      let file = "";
      let hunks: Hunk[] = [];
      let binary = false;
      /** 前后没变的一行；还没走到逐行改动的地方时没有 */
      let before: string | undefined;
      let edit: string[] | undefined;
      const endHunk = (after?: string) => {
        if (edit?.length)
          hunks.push({
            text: edit.join("\n"),
            ...(before === undefined ? {} : { before }),
            ...(after === undefined ? {} : { after }),
          });
        edit = undefined;
        before = after;
      };
      const endFile = () => {
        endHunk();
        if (file) visit(commit, file, { hunks, binary });
        hunks = [];
        binary = false;
        file = "";
      };
      for (const line of output.split("\n")) {
        if (edit && /^[-+]/.test(line)) edit.push(line);
        else if (edit && line.startsWith(" ")) {
          endHunk(line.slice(1));
          edit = [];
        } else if (line.startsWith("@@ ")) {
          endHunk();
          edit = [];
        } else if (line.startsWith("rename to "))
          file = unquoteName(line.slice("rename to ".length));
        else if (line.startsWith("Binary files ")) binary = true;
        else if (line.startsWith("diff --git ")) {
          endFile();
          // 没改名的，前后是同一个名字：「a/名字 b/名字」，各占一半
          const both = line.slice("diff --git ".length);
          file = unquoteName(both.slice(0, (both.length - 1) / 2)).slice("a/".length);
        } else if (/^[0-9a-f]{40,}$/.test(line)) {
          endFile();
          commit = line;
        }
      }
      endFile();
    }
  }

  /** 这些合并提交里，有哪些文件和每个父提交都不一样 */
  private async remade(repo: string, merges: Revision[]): Promise<Set<string>> {
    const paths = new Set<string>();
    for (let start = 0; start < merges.length; start += BATCH) {
      const output = await this.git(
        repo,
        [...EXACT_DIFF, "-c", "--stdin"],
        merges
          .slice(start, start + BATCH)
          .map(({ hash }) => `${hash}\n`)
          .join(""),
        "latin1",
      );
      const parts = output.split("\0");
      // 有几个父提交就有几个冒号开头，后面跟着文件名
      for (let index = 0; index < parts.length; index++)
        if (parts[index]!.startsWith("::")) paths.add(parts[++index] ?? "");
    }
    return paths;
  }

  /** without 里没有的合并提交中，自己带着改动的，以及改了哪些文件。认不出来时返回 undefined */
  async mergeEdits(
    repository: Repository,
    tip: string,
    without: string[],
  ): Promise<Map<string, string[]> | undefined> {
    const revisions = await this.revisions(repository.repo, tip, ...without);
    if (revisions.length > HISTORY_LIMIT) return undefined;
    const edits = await this.manualEdits(
      repository,
      revisions.filter(({ parents }) => parents.length > 1),
    );
    return edits && readable([...edits].filter(([, paths]) => paths.size > 0));
  }

  /**
   * 要核对的提交。fork 是目标分支自己那条线（沿第一个父提交）上最后一个分支也有的提交，不用最近的共同祖先：
   * 分支可能是从别的分支上分出来的、或者合并过别的分支，那个祖先在旁边的线上，目标分支合它的时候不一定留下了它的内容。
   */
  private async scope(repository: Repository, tip: string, target: string) {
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
    return { repository, tip, own, history, graph, fork, chain, tooMany };
  }

  /** 两边最近的共同祖先，可能有好几个，也可能没有 */
  private async bases(repo: string, left: string, right: string): Promise<string[]> {
    const { code, stdout, stderr } = await this.tryGit(repo, ["merge-base", "--all", left, right]);
    if (code !== 0 && (code !== 1 || stderr)) throw new Error(stderr || "git merge-base");
    return stdout.split("\n").filter(Boolean);
  }

  /** 目标分支上各提交改了什么，和分支自己做了什么 */
  private async landing({
    repository,
    tip,
    own,
    history,
    graph,
    fork,
    chain,
  }: Awaited<ReturnType<MergeHistory["scope"]>>) {
    const { repo } = repository;
    const merges = chain.filter(({ parents }) => parents.length > 1);
    const [edits, changes, remade, manual, net] = await Promise.all([
      this.targetEdits(repository, history),
      this.changes(repo, chain),
      this.remade(repo, merges),
      this.manualEdits(repository, merges),
      fork ? this.between(repo, fork, tip) : new Map<string, Change>(),
    ]);
    const landing = new Landing(graph, edits, {
      between: (from, to) => this.between(repo, from, to),
      bases: (left, right) => this.bases(repo, left, right),
      manual: async (merge) => (await this.manualEdits(repository, [merge]))?.get(merge.hash),
    });

    const forked = new Map<string, string>();
    for (const { hash } of graph.main.commits)
      for (const [path, { before }] of edits.get(hash)!.changes)
        if (!forked.has(path)) forked.set(path, before);
    const lines = new CommitGraph(chain, tip);
    const unlanded = new Set(own.map(({ hash }) => hash));
    // 认不出合并时有没有人改过的，当成改过
    const made = (revision: Revision, path: string) =>
      !isMerge(revision) || (manual?.get(revision.hash)?.has(path) ?? true);
    const landed = ({ hash }: Revision) => !unlanded.has(hash);
    // 合并时整个不要的，哪个提交里都看不出改过它，也是分支定下来的
    const decided = [...remade, ...[...(manual?.values() ?? [])].flatMap((paths) => [...paths])];
    const wanted = courses(chain, lines, made, landed, changes, net, decided, forked);
    await this.settleDropped(repository, lines, fork, wanted);
    const key = changeKey([...net.values()]);
    const whole =
      key &&
      graph.main.commits.some(({ hash }) => edits.get(hash)!.key === key) &&
      [...wanted.values()].every(({ route }) => route) &&
      !chain.some(({ hash }) => changeKey(changes.get(hash) ?? []) === key) &&
      !(await this.settledEarly(repo, chain, lines, changes, wanted));
    const work: Work = { wanted, net, ...(whole ? { squash: key } : {}) };
    return { landing, lines, changes, manual, work };
  }

  /**
   * 分支先自己改过、后来又合并了目标分支，这时文件和目标分支上一样：那几步要么是从目标分支摘来的，要么撤掉了。
   * 撤掉的也得进来过才算：目标分支后来可能只摘了撤掉之前的那一步。
   */
  private async settleDropped(
    repository: Repository,
    lines: CommitGraph,
    fork: string | undefined,
    wanted: Wanted,
  ): Promise<void> {
    const dropped = [...wanted].filter(([, course]) => course.dropped.length);
    const start = lines.main.commits[0]?.parents[0];
    if (!dropped.length || !fork) return;
    const earlier = await this.revisions(repository.repo, fork, ...(start ? [start] : []));
    // 太多就不找了，都当成撤掉的
    const edits = earlier.length > HISTORY_LIMIT ? [] : await this.targetEdits(repository, earlier);
    const had = new Set<string>();
    for (const [, { changes }] of edits)
      for (const [path, change] of changes) had.add(`${path}\0${step(change)}`);
    for (const [path, { route, dropped: steps }] of dropped) {
      const beside = steps.filter((one) => !had.has(`${path}\0${one.replace(MERGED, "")}`));
      if (beside.length) route!.unshift({ beside });
    }
  }

  /**
   * 分支走到一半时，碰过的文件就已经都是最后的样子，后来又有别的提交改走、改回来。目标分支一次合进去的可能只是前一半。
   * 数每个提交上还有几个文件不是最后的样子：在第一个父提交的基础上，按它自己的改动加减
   */
  private async settledEarly(
    repo: string,
    chain: Revision[],
    graph: CommitGraph,
    changes: ReadonlyMap<string, Change[]>,
    wanted: Wanted,
  ): Promise<boolean> {
    const tip = graph.main.tip;
    const left = new Map<string, number>();
    const edited: string[] = [];
    const settled: string[] = [];
    for (const revision of chain) {
      const { hash, parents } = revision;
      const list = (changes.get(hash) ?? []).filter(({ path }) => wanted.has(path));
      // 合并多半只是把别处的样子带过来，把已经是最后样子的改走才算
      const away = ({ path, before }: Change) => before === wanted.get(path)!.after;
      if (isMerge(revision) ? list.some(away) : list.length) edited.push(hash);
      const [from] = parents;
      if (from === undefined) continue;
      if (!left.has(from)) {
        // 不在 chain 里，也可能是根提交
        const differs = await this.between(repo, from, tip);
        left.set(from, [...differs.keys()].filter((path) => wanted.has(path)).length);
      }
      let count = left.get(from)!;
      for (const { path, before, after } of list) {
        const final = wanted.get(path)!.after;
        count += Number(before === final) - Number(after === final);
      }
      left.set(hash, count);
      if (!count) settled.push(hash);
    }
    return settled.some((hash) =>
      edited.some((other) => other !== hash && !graph.isAncestor(other, hash)),
    );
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
    { repo, commonDir }: Repository,
    merges: Revision[],
  ): Promise<Map<string, ReadonlySet<string>> | undefined> {
    const result = new Map<string, ReadonlySet<string>>();
    const learn = (hash: string, paths: ReadonlySet<string>) => {
      result.set(hash, paths);
      if (this.manual.size >= CACHE_LIMIT) this.manual.delete(this.manual.keys().next().value!);
      this.manual.set(`${commonDir}\0${hash}`, paths);
    };
    const unknown = merges.filter(({ hash }) => {
      const paths = this.manual.get(`${commonDir}\0${hash}`);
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

  /** 目标分支上各提交改了什么（顺序和 revisions 一样）。目标分支前进以后只算新增的；别的检查正在算的就等它的结果 */
  private async targetEdits(
    { repo, commonDir }: Repository,
    revisions: Revision[],
  ): Promise<Map<string, Edit>> {
    const id = (hash: string) => `${commonDir}\0${hash}`;
    const result = new Map<string, Promise<Edit> | Edit>();
    const missing: Revision[] = [];
    for (const revision of revisions) {
      const known = this.recall(id(revision.hash)) ?? this.inflight.get(id(revision.hash));
      if (known) result.set(revision.hash, known);
      else missing.push(revision);
    }
    let previous: Promise<unknown> = Promise.resolve();
    for (let start = 0; start < missing.length; start += BATCH) {
      const batch = missing.slice(start, start + BATCH);
      const job = previous.then(() => this.changes(repo, batch));
      previous = job;
      for (const { hash } of batch) {
        const pending = job.then((computed) => {
          const changes = computed.get(hash) ?? [];
          const edit: Edit = {
            key: changeKey(changes),
            changes: new Map(changes.map(({ path, before, after }) => [path, { before, after }])),
          };
          this.remember(id(hash), edit);
          return edit;
        });
        this.inflight.set(id(hash), pending);
        void pending
          .finally(() => {
            if (this.inflight.get(id(hash)) === pending) this.inflight.delete(id(hash));
          })
          .catch(() => undefined);
        result.set(hash, pending);
      }
    }
    const edits = new Map<string, Edit>();
    for (const { hash } of revisions) edits.set(hash, await result.get(hash)!);
    return edits;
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
    this.edits.delete(id);
    if (this.edits.size >= CACHE_LIMIT) this.edits.delete(this.edits.keys().next().value!);
    this.edits.set(id, edit);
  }
}
