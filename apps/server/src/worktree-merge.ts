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

/** 一个提交在每个文件里改的每一处的指纹，见 digestOf */
type Hunks = ReadonlyMap<string, readonly string[]>;

/** 最多看多少个提交。只比目录树、不读文件内容，几千个也就零点几秒，还按提交号缓存 */
const HISTORY_LIMIT = 5_000;
const BATCH = 100;
/** 重新合一遍比较慢，每批少放几个 */
const MERGE_BATCH = 25;
/** 逐行比很多文件时，每这么久让出一次，别的请求不用等它比完 */
const SLICE_MS = 10;
/** 最多记多少条分支撤掉过什么 */
const REVERSALS_LIMIT = 500;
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

/** 每个文件逐行怎么改的，不带前后没变的行。同样不受用户配置影响 */
const PATCH = [
  "-c",
  "core.quotePath=true",
  "diff-tree",
  "-r",
  "--root",
  "--patch",
  "--unified=0",
  "--inter-hunk-context=0",
  "--diff-algorithm=myers",
  "--no-indent-heuristic",
  "--no-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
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
/** 改的一处：去掉和加上的是哪几行 */
const digestOf = (hunk: string) => createHash("sha256").update(hunk, "latin1").digest("base64url");
const distinct = (list: string[]) => new Set(list).size === list.length;
/** 每一步都有，重复的要有那么多次 */
function includesAll(steps: string[] = [], needed: readonly string[] = []): boolean {
  const left = [...steps];
  return needed.every((one) => left.includes(one) && left.splice(left.indexOf(one), 1));
}
/** 没有这个文件 */
const absent = (version: string) => /^0+ 0+$/.test(version);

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
 * remade 是合并提交里和每个父提交都不一样的文件，别的提交可能没碰过它。
 * forked 是分叉点上的样子，只有目标分支后来改过的文件才有。
 */
function courses(
  chain: Revision[],
  graph: CommitGraph,
  made: (revision: Revision, path: string) => boolean,
  landed: (revision: Revision) => boolean,
  changes: ReadonlyMap<string, Change[]>,
  net: ReadonlyMap<string, Change>,
  remade: Iterable<string>,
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
  for (const path of [...net.keys(), ...remade]) want(path);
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
  private readonly edited = new Map<string, Hunks>();
  private readonly reversals = new Map<string, ReadonlyMap<string, string[][]>>();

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
    const landed = await work.landing.of(tip, work.work);
    const mergeMethod = await this.method(scope, work, landed);
    // 现在就一样的，之后再怎么改也没关系。别的还要看后来有没有把撤掉的又摘了回来
    if (!mergeMethod || (landed.exact !== "now" && (await this.redone(scope, work, landed.since))))
      return { merged: false };
    return { merged: true, mergeMethod };
  }

  /** 凭内容证明合入的，是哪一种；证明不了时没有 */
  private async method(
    scope: Awaited<ReturnType<MergeHistory["scope"]>>,
    landed: Awaited<ReturnType<MergeHistory["landing"]>>,
    { exact, aside }: Awaited<ReturnType<Landing["of"]>>,
  ): Promise<MergeCheck["mergeMethod"]> {
    if (!exact && !aside) return undefined;
    const { landing, lines, changes, work } = landed;
    const { own } = scope;
    const plain = own.filter((item) => item.parents.length < 2);
    const patches =
      plain.some((item) => changes.get(item.hash)?.length) &&
      !(await landing.unmatched(plain, changes)).length;
    if (patches && (work.net.size || plain.length === own.length)) return "patches";
    // 混到一起的内容对不出来，全改回去的最后什么都没剩下：这两种都要每个提交都对得上才算
    if (!exact || !work.net.size) return undefined;
    // 走到最后是按整个文件的样子看的：合进来的线上，一个提交撤掉一处、又改了另一处，或者接着分叉点以前的往下改，
    // 样子都对不出少了什么。所以分支合并过自己别的线时，不能还有哪个提交在目标分支上找不到
    const branched = plain.some(({ hash }) => lines.place(hash)?.line !== lines.main);
    if (exact === "steps" && branched && !(await this.accounted(scope, landed, plain)))
      return undefined;
    return "squash";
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
   * 分支的每个提交在目标分支上都找得到。同一个改动做了两遍、中间没撤过的，有一个就够：合到一起也只算一次。
   * 从目标分支摘来、后来才合并目标分支的，原来那个也算，只要没被撤掉过
   */
  private async accounted(
    { repository, chain, fork }: Awaited<ReturnType<MergeHistory["scope"]>>,
    { landing, lines, changes }: Awaited<ReturnType<MergeHistory["landing"]>>,
    plain: Revision[],
  ): Promise<boolean> {
    const missing = new Set(await landing.unmatched(plain, changes, { from: lines }));
    if (!missing.size) return true;
    const keyOf = (hash: string) => changeKey(changes.get(hash) ?? []);
    const present = new Set(plain.flatMap(({ hash }) => (missing.has(hash) ? [] : [keyOf(hash)])));
    const restored = (lists: Iterable<Iterable<Change>>) => {
      const result = new Set<string>();
      for (const list of lists) for (const { path, after } of list) result.add(`${path}\0${after}`);
      return result;
    };
    const undone = (list: Change[], back: ReadonlySet<string>) =>
      list.some(({ path, before }) => back.has(`${path}\0${before}`));
    const own = restored(chain.map(({ hash }) => changes.get(hash) ?? []));
    for (const hash of missing) {
      const list = changes.get(hash)!;
      if (undone(list, own)) return false;
      if (present.has(keyOf(hash))) continue;
      const earlier = await this.revisions(repository.repo, fork!, hash);
      if (earlier.length > HISTORY_LIMIT) return false;
      const edits = [...(await this.targetEdits(repository, earlier)).values()];
      const back = restored(
        edits.map((edit) => Array.from(edit.changes, ([path, change]) => ({ path, ...change }))),
      );
      if (undone(list, back) || !edits.some(({ key }) => key === keyOf(hash))) return false;
    }
    return true;
  }

  /**
   * 分支合进去以后，目标分支是不是又摘了一遍分支后来撤掉的改动：看着是合过，分支的最后一步却没了。同一个文件里还有
   * 别的改动时，整个文件的样子对不上，所以逐处比去掉和加上的是哪几行，不管在第几行、前后是什么。
   */
  private async redone(
    scope: Awaited<ReturnType<MergeHistory["scope"]>>,
    { changes, manual }: Awaited<ReturnType<MergeHistory["landing"]>>,
    since: Revision[],
  ): Promise<boolean> {
    const { repository, chain } = scope;
    const later = await this.targetEdits(repository, since);
    const touching = (paths: { has(path: string): boolean }) =>
      since.filter(({ hash }) => [...later.get(hash)!.changes.keys()].some((it) => paths.has(it)));
    // 合并时手工改过的，那边的改动可能整个没要，提交里看不出来
    const byHand = new Set([...(manual?.values() ?? [])].flatMap((paths) => [...paths]));
    // 只改过一次、合并时也没动过的，没有撤掉过什么
    const times = new Map<string, number>();
    for (const { hash } of chain)
      for (const { path } of changes.get(hash) ?? []) times.set(path, (times.get(path) ?? 0) + 1);
    const again = new Set(
      [...times].flatMap(([path, count]) =>
        count > 1 || !manual || byHand.has(path) ? [path] : [],
      ),
    );
    if (!touching(again).length) return false;
    const undone = await this.undone(scope, again, manual && byHand);
    const suspects = await this.hunks(repository, touching(undone));
    return [...suspects.values()].some((files) =>
      [...files].some(([path, list]) =>
        undone.get(path)?.some((edit) => edit.every((hunk) => list.includes(hunk))),
      ),
    );
  }

  /**
   * 分支在 paths 里的哪些改动，后来又整个或者部分撤掉了：别的提交把它加的行去掉了，或者把它去掉的行加了回来。
   * byHand 里的可能是合并时没要，看不出来，都算；没有 byHand 就是不知道哪些手工改过。按分支缓存
   */
  private async undone(
    {
      repository: { repo, commonDir },
      tip,
      fork,
      chain,
    }: Awaited<ReturnType<MergeHistory["scope"]>>,
    paths: ReadonlySet<string>,
    byHand: ReadonlySet<string> | undefined,
  ): Promise<ReadonlyMap<string, string[][]>> {
    const id = `${commonDir}\0${fork}\0${tip}`;
    const known = this.reversals.get(id);
    if (known) return known;
    const edits = new Map<string, string[][]>();
    await this.patches(repo, chain, (_, path, hunks) => {
      if (paths.has(path)) edits.set(path, [...(edits.get(path) ?? []), hunks]);
    });
    const result = new Map<string, string[][]>();
    let until = performance.now() + SLICE_MS;
    for (const [path, list] of edits) {
      if (performance.now() > until) {
        await setImmediate(undefined);
        until = performance.now() + SLICE_MS;
      }
      const lines = new Map<string, Set<string[]>>();
      for (const edit of list)
        for (const line of edit.flatMap((hunk) => hunk.split("\n")))
          lines.set(line, (lines.get(line) ?? new Set()).add(edit));
      const reversed = (edit: string[], line: string) => {
        const others = lines.get((line.startsWith("-") ? "+" : "-") + line.slice(1));
        return others !== undefined && (others.size > 1 || !others.has(edit));
      };
      const back = list.filter(
        (edit) =>
          !byHand ||
          byHand.has(path) ||
          edit.some((hunk) => hunk.split("\n").some((line) => reversed(edit, line))),
      );
      if (back.length)
        result.set(
          path,
          back.map((edit) => edit.map(digestOf)),
        );
    }
    if (this.reversals.size >= REVERSALS_LIMIT)
      this.reversals.delete(this.reversals.keys().next().value!);
    this.reversals.set(id, result);
    return result;
  }

  /** 这些提交在每个文件里改的每一处，各是一个指纹。按提交号缓存 */
  private async hunks(
    { repo, commonDir }: Repository,
    revisions: Revision[],
  ): Promise<ReadonlyMap<string, Hunks>> {
    const result = new Map<string, Hunks>();
    const missing: Revision[] = [];
    for (const revision of revisions) {
      const known = this.edited.get(`${commonDir}\0${revision.hash}`);
      if (known) result.set(revision.hash, known);
      else missing.push(revision);
    }
    const added = new Map(missing.map(({ hash }) => [hash, new Map<string, string[]>()]));
    await this.patches(repo, missing, (hash, path, hunks) =>
      added.get(hash)!.set(path, hunks.map(digestOf)),
    );
    for (const [hash, files] of added) {
      result.set(hash, files);
      if (this.edited.size >= CACHE_LIMIT) this.edited.delete(this.edited.keys().next().value!);
      this.edited.set(`${commonDir}\0${hash}`, files);
    }
    return result;
  }

  /** 逐个提交、逐个文件看改了哪几处：每一处去掉了哪几行、加上了哪几行。只改了权限的、二进制的没有 */
  private async patches(
    repo: string,
    revisions: Revision[],
    visit: (hash: string, path: string, hunks: string[]) => void,
  ): Promise<void> {
    for (let start = 0; start < revisions.length; start += MERGE_BATCH) {
      const output = await this.git(
        repo,
        [...PATCH, "--stdin"],
        revisions
          .slice(start, start + MERGE_BATCH)
          .map(({ hash, parents }) => `${[hash, ...parents.slice(0, 1)].join(" ")}\n`)
          .join(""),
        "latin1",
      );
      let commit = "";
      let file = "";
      let hunks: string[] = [];
      let hunk: string[] | undefined;
      const endHunk = () => {
        if (hunk?.length) hunks.push(hunk.join("\n"));
        hunk = undefined;
      };
      const endFile = () => {
        endHunk();
        if (hunks.length) visit(commit, file, hunks);
        hunks = [];
      };
      for (const line of output.split("\n")) {
        if (hunk && /^[-+]/.test(line)) hunk.push(line);
        else if (line.startsWith("@@ ")) {
          endHunk();
          hunk = [];
        } else if (line.startsWith("diff --git ")) {
          endFile();
          // 没有改名，前后是同一个名字：「a/名字 b/名字」，各占一半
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
    const wanted = courses(chain, lines, made, landed, changes, net, remade, forked);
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
    // 一次合三条以上的分支，Git 不会重新合给你看，也不报错。只好当成它碰过的文件都改过
    const octopus = unknown.filter(({ parents }) => parents.length > 2);
    for (const [hash, changes] of await this.changes(repo, octopus))
      learn(hash, new Set(changes.map((change) => change.path)));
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
