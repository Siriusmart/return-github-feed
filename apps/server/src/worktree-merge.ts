import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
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
/** 一个提交相对第一个父提交改了什么：整组改动的指纹，和每个文件改完的样子 */
type Edit = { key: string; after: ReadonlyMap<string, string> };

/** 最多看多少个提交。只比目录树、不读文件内容，几千个也就零点几秒，还按提交号缓存 */
const HISTORY_LIMIT = 5_000;
const BATCH = 100;
/** 重新合一遍比较慢，每批少放几个 */
const MERGE_BATCH = 25;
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

  /** 这些提交（都不在这段历史里）全是它祖先的那些提交 */
  descendants(bases: string[]): Set<string> {
    const found = bases.map((base) => {
      const later = new Set<string>();
      for (const { hash, parents } of this.revisions)
        if (parents.some((parent) => parent === base || later.has(parent))) later.add(hash);
      return later;
    });
    return new Set([...(found[0] ?? [])].filter((hash) => found.every((later) => later.has(hash))));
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

/** 整条分支从分叉到最后的净改动：每个文件改之前（说不清是哪个版本时没有）和改之后的样子 */
type Net = ReadonlyMap<string, { before?: string; after: string }>;

/** 一个文件在分支上走过的路 */
type Course = {
  before?: string;
  /** 最后的样子。说不清时没有，那就证明不了它合入过 */
  after?: string;
  /** 除了最后的样子，还有过哪些，包括分叉时的 */
  old: ReadonlySet<string>;
  /** 到过最后的样子又改走、后来才改回来的，改了又全撤回的也算：光看样子分不清是哪一次 */
  departs: boolean;
  /** 有哪个样子出现过不止一次 */
  repeats: boolean;
  /** 沿第一个父提交走，一步步是怎么从分叉时改到最后的 */
  route: readonly string[];
  /** 分支上所有提交改它的每一步，不在 route 上的也算 */
  steps: ReadonlySet<string>;
};
type Wanted = ReadonlyMap<string, Course>;

type Compare = {
  /** 从一个提交到另一个，哪些文件不一样 */
  between(from: string, to: string): Promise<Map<string, Change>>;
  bases(left: string, right: string): Promise<string[]>;
  /** 合并提交里人手工改过的文件；认不出来时为 undefined */
  manual(merge: Revision): Promise<ReadonlySet<string> | undefined>;
};

/** 从哪个样子改到哪个样子 */
const step = (before: string | undefined, after: string) => `${before}>${after}`;

/**
 * 分支碰过的每个文件都要看，净改动里没有的也算：改了又撤回的，目标分支可能只有前一半。
 * remade 是合并提交里和每个父提交都不一样的文件，别的提交可能没碰过它。
 */
function courses(
  own: Revision[],
  changes: ReadonlyMap<string, Change[]>,
  net: Net,
  remade: Iterable<string>,
  tip: string,
): Wanted {
  const paths = new Set([...net.keys(), ...remade]);
  const revisions = new Map(own.map((revision) => [revision.hash, revision]));
  for (const { hash, parents } of own)
    if (parents.length < 2) for (const { path } of changes.get(hash) ?? []) paths.add(path);
  // 沿第一个父提交往回走，最近一次碰它的提交改成什么样，现在就是什么样
  const finals = new Map<string, string>();
  const routes = new Map<string, string[]>();
  for (let at = revisions.get(tip); at; at = revisions.get(at.parents[0] ?? ""))
    for (const { path, before, after } of changes.get(at.hash) ?? []) {
      if (!finals.has(path)) finals.set(path, after);
      routes.set(path, [step(before, after), ...(routes.get(path) ?? [])]);
    }
  type Growing = Course & Record<"old" | "steps" | "made", Set<string>>;
  const wanted = new Map<string, Growing>();
  for (const path of paths) {
    const known = net.get(path);
    const before = known?.before;
    const after = known?.after ?? finals.get(path);
    wanted.set(path, {
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
      old: new Set(before === undefined ? [] : [before]),
      made: new Set(before === undefined ? [] : [before]),
      departs: false,
      repeats: false,
      route: routes.get(path) ?? [],
      steps: new Set(),
    });
  }
  for (const { hash, parents } of own)
    for (const { path, before, after } of changes.get(hash) ?? []) {
      const course = wanted.get(path);
      if (!course) continue;
      course.old.add(before).add(after);
      course.steps.add(step(before, after));
      course.departs ||= before === course.after;
      // 合并只是把别处的样子带过来
      if (parents.length > 1) continue;
      course.repeats ||= course.made.has(after);
      course.made.add(after);
    }
  for (const course of wanted.values()) {
    if (course.after !== undefined) course.old.delete(course.after);
    course.repeats ||= course.departs;
  }
  return wanted;
}

/** 一份内容有没有真的在目标分支（主线）上出现过 */
class Landing {
  private readonly descended: ReadonlySet<string>;
  private readonly known = new Map<string, Promise<Map<string, Change>>>();
  private readonly lasts = new Map<Line, Map<string, { position: number; after: string }>>();

  constructor(
    private readonly graph: CommitGraph,
    private readonly edits: ReadonlyMap<string, Edit>,
    bases: string[],
    private readonly compare: Compare,
  ) {
    this.descended = graph.descendants(bases);
  }

  /**
   * 主线上有没有过一个版本，分支碰过的每个文件都和分支最后的样子一致。之后主线再怎么改是它自己的事。
   *
   * departs 的文件例外：最后的样子分支早先也有过，主线上那个可能只是前一次的，后来才摘来的提交又把它改走了。
   * 所以要看主线有没有照着分支的 route 一步步走到最后：走到了，之后的改动才不管；没走到，或者走到以后又把分支
   * 走过的哪一步重来了一遍，再有变化就不算。
   *
   * exact 是在主线上；aside 是在别的线上、再合进主线时和主线自己的改动混到了一起，不再一模一样。
   * paths 是最后的样子出现过、也没见退回去的文件，给房主看缺什么时用。
   * 只看分叉点进了主线以后：在那之前就是这个样子的，是分支后来改回去的，主线并没有跟着改。
   */
  async of(
    tip: string,
    wanted: Wanted,
  ): Promise<{ exact: boolean; aside: boolean; paths: ReadonlySet<string> }> {
    const { commits } = this.graph.main;
    const start = commits.findIndex(({ hash }) => this.descended.has(hash));
    if (start < 0 || !wanted.size) return { exact: false, aside: false, paths: new Set() };
    const known = [...wanted].filter(([, course]) => course.after !== undefined);
    const same = async (commit: string) => {
      const differs = await this.between(tip, commit);
      return new Set(known.flatMap(([path]) => (differs.has(path) ? [] : [path])));
    };
    const entering = new Map<string, Line[]>();
    for (const line of this.graph.lines) {
      const entry = this.entry(line)?.hash;
      if (entry) entering.set(entry, [...(entering.get(entry) ?? []), line]);
    }

    const now = await same(commits[start]!.hash);
    const paths = new Set(now);
    let exact = false;
    // departs 的文件现在是什么样，照着 route 走到了第几步。从起点改之前算起，起点自己可能就是第一步
    const versions = new Map<string, string>();
    const progress = new Map<string, number>();
    const parent = commits[start]!.parents[0];
    if (parent && known.some(([, course]) => course.departs)) {
      const before = await this.between(tip, parent);
      for (const [path, { departs, after }] of known)
        if (departs) versions.set(path, before.get(path)?.after ?? after!);
    }
    const arrived = (path: string, { route }: Course) => progress.get(path) === route.length;
    const back = (path: string) => {
      progress.delete(path);
      paths.delete(path);
      exact = false;
    };
    for (const { hash } of commits.slice(start)) {
      const changed = this.edits.get(hash)!.after;
      // 分支的前几步可能是在别的线上重来的，合进来时和主线自己的改动混到了一起。没动到主线上这个文件的不算
      for (const line of entering.get(hash) ?? [])
        for (const commit of line.commits)
          for (const [path, after] of this.edits.get(commit.hash)!.after) {
            const course = wanted.get(path);
            if (course?.departs && course.old.has(after) && changed.has(path)) back(path);
          }
      for (const [path, after] of changed) {
        const course = wanted.get(path);
        if (!course) continue;
        if (course.departs) {
          const taken = step(versions.get(path), after);
          versions.set(path, after);
          if (arrived(path, course) && course.steps.has(taken)) back(path);
          if (!arrived(path, course)) {
            exact = false;
            if (course.old.has(after)) paths.delete(path);
            const next = progress.get(path) ?? 0;
            if (course.route[next] === taken) progress.set(path, next + 1);
          }
        }
        if (after === course.after) now.add(path);
        else now.delete(path);
      }
      for (const path of now) paths.add(path);
      exact ||= now.size === wanted.size;
    }
    if (exact) return { exact, aside: false, paths };

    let aside = false;
    const plainly = ![...wanted.values()].some((course) => course.repeats);
    const unchanged = (path: string, _: string, version: string) =>
      wanted.get(path)?.before === version;
    for (const line of this.graph.lines) {
      if (!this.descended.has(this.entry(line)?.hash ?? "")) continue;
      const touched = line.commits.some((commit) =>
        [...this.edits.get(commit.hash)!.after].some(
          ([path, after]) => wanted.get(path)?.after === after,
        ),
      );
      if (!touched) continue;
      const once = [...(await same(line.tip))].filter((path) => !wanted.get(path)!.repeats);
      const kept = await this.carried(line, new Set(once), unchanged);
      for (const path of kept) paths.add(path);
      aside ||= plainly && kept.size === wanted.size;
    }
    return { exact, aside, paths };
  }

  /**
   * 哪些提交在目标分支上找不到一模一样的（同样的文件，改前改后逐字节相同），或者找得到、内容却没进主线。
   * 从后往前一个对一个地找。同一个文件改过几次的，前一个对上的得是后一个的祖先；两个在同一条线上时，内容由后一个
   * 接着带进主线，不然前一个也得自己进主线。lost：已经知道没进去的，直接算找不到，也不占别人的。
   */
  async unmatched(
    own: Revision[],
    changes: ReadonlyMap<string, Change[]>,
    lost: { has(hash: string): boolean } = new Set<string>(),
  ): Promise<string[]> {
    const wanted = own.flatMap(({ hash }) => {
      const list = changes.get(hash) ?? [];
      return list.length
        ? [{ hash, key: changeKey(list), paths: list.map((change) => change.path) }]
        : [];
    });
    const available = new Map<string, string[]>(wanted.map(({ key }) => [key, []]));
    for (const [hash, { key }] of this.edits) available.get(key)?.push(hash);
    const later = new Map<string, string>();
    const missing: string[] = [];
    for (const { hash, key, paths } of wanted.reverse()) {
      const candidates = lost.has(hash) ? [] : available.get(key)!;
      let match: string | undefined;
      for (let index = candidates.length - 1; index >= 0 && !match; index--) {
        const candidate = candidates[index]!;
        const line = this.graph.place(candidate)?.line;
        const alone = paths.filter((path) => {
          const next = later.get(path);
          return !next || this.graph.place(next)?.line !== line;
        });
        if (
          paths.every((path) => {
            const next = later.get(path);
            return !next || this.graph.isAncestor(candidate, next);
          }) &&
          (await this.arrived(candidate, alone))
        )
          [match] = candidates.splice(index, 1);
      }
      if (match) for (const path of paths) later.set(path, match);
      else missing.push(hash);
    }
    return missing.reverse();
  }

  /** 这个提交改的这几个文件，改完的样子都由它所在的那条线带进了主线 */
  private async arrived(hash: string, paths: string[]): Promise<boolean> {
    const place = this.graph.place(hash);
    if (!place) return false;
    if (!place.line.into || !paths.length) return true;
    if (!paths.every((path) => this.held(place.line, hash, path) && this.brought(place.line, path)))
      return false;
    const later = (_: string, base: string) => base !== hash && !this.graph.isAncestor(hash, base);
    return (await this.carried(place.line, new Set(paths), later)).size === paths.length;
  }

  /** 这条线合进来时，每一次都改动了这个文件。没改动的话，它在那边改过又改了回去，或者主线上本来就有 */
  private brought(line: Line, path: string): boolean {
    for (let into = line.into; into; into = into.line.into)
      if (!this.edits.get(into.merge.hash)!.after.has(path)) return false;
    return true;
  }

  /** 这条线最后是经主线上的哪个合并进来的 */
  private entry(line: Line): Revision | undefined {
    let merge: Revision | undefined;
    for (let into = line.into; into; into = into.line.into) merge = into.merge;
    return merge;
  }

  /**
   * 一条线合并时的样子，有哪些文件一路留到了主线。每次合并，结果要么和进来的这一边一样，要么是两边都改过、
   * 自动合出来的（人没动过）。自动合只带上这一边从共同祖先以来的改动，所以要由 since 确认要找的改动都在那以后：
   * 更早就进来的部分，可能已经被撤掉了。合进来以后，那条线自己也不能再改走。
   */
  private async carried(
    line: Line,
    paths: ReadonlySet<string>,
    since: (path: string, base: string, version: string) => boolean,
  ): Promise<ReadonlySet<string>> {
    let kept = paths;
    for (let from = line; from.into && kept.size; from = from.into.line) {
      const { merge, line: to } = from.into;
      const differs = await this.between(from.tip, merge.hash);
      const next = new Set([...kept].filter((path) => !differs.has(path)));
      const { after } = this.edits.get(merge.hash)!;
      const both = [...kept].filter((path) => differs.has(path) && after.has(path));
      if (both.length && merge.parents.length === 2) {
        const [base, ...others] = await this.compare.bases(merge.parents[0]!, merge.parents[1]!);
        const manual = base && !others.length ? await this.compare.manual(merge) : undefined;
        const side = base && manual ? await this.between(base, from.tip) : undefined;
        for (const path of both) {
          const version = side?.get(path)?.before;
          if (version && !manual!.has(path) && since(path, base!, version)) next.add(path);
        }
      }
      kept = to.into ? new Set([...next].filter((path) => this.held(to, merge.hash, path))) : next;
    }
    return kept;
  }

  /** 这条线到最后，这个文件还是这个提交时的样子 */
  private held(line: Line, hash: string, path: string): boolean {
    let last = this.lasts.get(line);
    if (!last) {
      this.lasts.set(line, (last = new Map()));
      for (const [position, commit] of line.commits.entries())
        for (const [file, after] of this.edits.get(commit.hash)!.after)
          last.set(file, { position, after });
    }
    const final = last.get(path);
    return (
      !final ||
      final.position <= this.graph.place(hash)!.position ||
      final.after === this.edits.get(hash)!.after.get(path)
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
 * - 目标分支上有过一个版本，分支碰过的每个文件（改了又撤回的也算）都和分支最后的样子逐字节相同。
 *   分支改走又改回来的，还得说得清那是最后一次（见 Landing.of）；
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

  constructor(
    private readonly git: RunGit,
    private readonly tryGit: TryGit,
  ) {}

  async check(repository: Repository, tip: string, target: string): Promise<MergeCheck> {
    const scope = await this.scope(repository, tip, target);
    const { bases, own, history } = scope;
    if (bases.includes(tip)) return { merged: true, mergeMethod: "ancestor" };
    if (!own.length || own.length > HISTORY_LIMIT || history.length > HISTORY_LIMIT)
      return { merged: false };
    const { net, changes, wanted } = await this.wanted(scope, tip);
    const landing = await this.landing(scope, target);
    const { exact, aside } = await landing.of(tip, wanted);
    if (!exact && !aside) return { merged: false };
    const plain = own.filter((item) => item.parents.length < 2);
    const patches =
      plain.some((item) => changes.get(item.hash)?.length) &&
      !(await landing.unmatched(plain, changes)).length;
    if (patches && (net.size || plain.length === own.length))
      return { merged: true, mergeMethod: "patches" };
    // 混到一起的内容对不出来，全改回去的最后什么都没剩下：这两种都要每个提交都对得上才算
    return exact && net.size ? { merged: true, mergeMethod: "squash" } : { merged: false };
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
    const { own, history } = scope;
    if (own.length > HISTORY_LIMIT || history.length > HISTORY_LIMIT) return undefined;
    const { changes, wanted } = await this.wanted(scope, tip);
    const landing = await this.landing(scope, target);
    const { paths } = await landing.of(tip, wanted);
    // 最后的样子没在目标分支上出现过、或者又退回去了的文件，记在最后碰它的那个提交上。提交都对得上时也可能这样：
    // 几处改动是在分支自己的合并里凑到一起的，或者改走又改回来、目标分支只有前一次
    const missing = new Map<string, Set<string>>();
    const recent = [...own].reverse();
    for (const path of wanted.keys()) {
      if (paths.has(path)) continue;
      const last = recent.find(({ hash }) =>
        changes.get(hash)?.some((change) => change.path === path),
      );
      // 哪个提交都没改过它，却和分叉时不一样：说不清，按没核对完算
      if (!last) return undefined;
      missing.set(last.hash, (missing.get(last.hash) ?? new Set()).add(path));
    }
    const plain = own.filter((item) => item.parents.length < 2);
    for (const hash of await landing.unmatched(plain, changes, missing))
      missing.set(hash, new Set(changes.get(hash)!.map((change) => change.path)));
    const commits = readable(missing);
    if (!commits) return undefined;
    const unproven = !commits.size && !(await this.check(repository, tip, target)).merged;
    return { commits, unproven };
  }

  /** 分支碰过的每个文件走过哪些样子 */
  private async wanted(
    { repository: { repo }, bases, own }: Awaited<ReturnType<MergeHistory["scope"]>>,
    tip: string,
  ) {
    const [net, changes, remade] = await Promise.all([
      this.net(repo, bases, tip),
      this.changes(repo, own),
      this.remade(
        repo,
        own.filter(({ parents }) => parents.length > 1),
      ),
    ]);
    return { net, changes, wanted: courses(own, changes, net, remade, tip) };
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

  private async scope(repository: Repository, tip: string, target: string) {
    const { repo } = repository;
    const [bases, own, history] = await Promise.all([
      this.bases(repo, tip, target),
      this.revisions(repo, tip, target),
      this.revisions(repo, target, tip),
    ]);
    return { repository, bases, own, history };
  }

  /** 两边最近的共同祖先，可能有好几个，也可能没有 */
  private async bases(repo: string, left: string, right: string): Promise<string[]> {
    const { code, stdout, stderr } = await this.tryGit(repo, ["merge-base", "--all", left, right]);
    if (code !== 0 && (code !== 1 || stderr)) throw new Error(stderr || "git merge-base");
    return stdout.split("\n").filter(Boolean);
  }

  /** 整条分支从分叉到最后改了什么。有好几个分叉点时，和哪个不一样都算，也说不清改之前是哪个版本 */
  private async net(repo: string, bases: string[], tip: string): Promise<Net> {
    const wanted = new Map<string, { before?: string; after: string }>();
    for (const base of bases)
      for (const [path, { before, after }] of await this.between(repo, base, tip))
        wanted.set(path, bases.length > 1 ? { after } : { before, after });
    return wanted;
  }

  private async landing(
    { repository, bases, history }: Awaited<ReturnType<MergeHistory["scope"]>>,
    target: string,
  ): Promise<Landing> {
    const { repo } = repository;
    const graph = new CommitGraph(history, target);
    return new Landing(graph, await this.targetEdits(repository, history), bases, {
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
            after: new Map(changes.map((change) => [change.path, change.after])),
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
